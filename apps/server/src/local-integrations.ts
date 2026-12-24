/**
 * Osmat v2.6.0 — Read-Only Local Magpie & CCS (CC Switch) Auto-Discovery & One-Click Connect (`local-integrations.ts`).
 * - Strictly read-only inspection of standard user config paths (`~/.config/magpie`, `~/.cc-switch`, `~/.ccs`)
 *   and loopback gateway endpoints (`:3425`, `:15721`). Never touches Magpie `:3430` control server.
 * - Never returns plaintext API keys or tokens in discovery responses; credentials are applied strictly server-side
 *   upon explicit user confirmation via `connectLocalIntegration`.
 * Author: Tanner
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  LocalIntegrationCandidate,
  LocalIntegrationConnectResult,
  LocalIntegrationId,
  LocalIntegrationProviderSummary,
  LocalIntegrationsDiscoveryResult,
} from '@osmat/protocol';
import { validateMagpieEndpoint } from '@osmat/plugins';
import type { MagpiePluginStore } from './magpie-plugin-store.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import type { ProductStore } from './product-store.js';
import { discoverMagpieModelsReadOnly, hasSameUrlOrigin, invalidateMagpieDiscoveryCache } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export interface LocalIntegrationDiscoveryOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  productStore?: ProductStore;
  magpiePluginStore?: MagpiePluginStore;
}

interface ParsedCcsProvider {
  appType: string;
  id: string;
  name: string;
  baseUrl: string;
  baseUrlHost: string;
  apiKey: string;
  isCurrent: boolean;
  modelHint?: string;
}

interface CcsInspectionResult {
  installed: boolean;
  version?: string;
  proxyPort: number;
  proxyEnabledInDb: boolean;
  providers: ParsedCcsProvider[];
}

function readJsonQuiet(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function findBinaryInPath(names: readonly string[], env: NodeJS.ProcessEnv): boolean {
  const pathVal = env.PATH ?? env.Path ?? '';
  if (!pathVal) return false;
  const dirs = pathVal.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      if (existsSync(join(dir, name))) return true;
    }
  }
  return false;
}

const FORBIDDEN_MAGPIE_CONTROL_PORT = 3430;

function normalizeLoopbackHost(rawHost: string): string | null {
  const lower = rawHost.trim().toLowerCase();
  if (lower === '0.0.0.0' || lower === '::' || lower === '[::]' || lower === '*') return '127.0.0.1';
  if (lower === '127.0.0.1' || lower === 'localhost') return lower;
  if (lower === '::1' || lower === '[::1]') return '[::1]';
  return null;
}

function normalizeLoopbackGatewayUrl(rawAddr: string, defaultPort: number): string {
  const fallback = `http://127.0.0.1:${defaultPort}`;
  const clean = rawAddr.trim();
  if (!clean) return fallback;
  if (/^https?:\/\//i.test(clean)) {
    try {
      const u = new URL(clean);
      if (u.username || u.password) return fallback;
      const host = normalizeLoopbackHost(u.hostname);
      if (!host) return fallback;
      const portNum = u.port ? Number.parseInt(u.port, 10) : defaultPort;
      if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535 || portNum === FORBIDDEN_MAGPIE_CONTROL_PORT) {
        return fallback;
      }
      return `${u.protocol}//${host}:${portNum}`;
    } catch {
      return fallback;
    }
  }
  const m = /^(\[[^\]]+\]|[^:\s]+):(\d+)$/.exec(clean);
  if (m) {
    const host = normalizeLoopbackHost(m[1]!);
    const portNum = Number.parseInt(m[2]!, 10);
    if (!host || !Number.isInteger(portNum) || portNum <= 0 || portNum > 65535 || portNum === FORBIDDEN_MAGPIE_CONTROL_PORT) {
      return fallback;
    }
    return `http://${host}:${portNum}`;
  }
  return fallback;
}

function parseTomlStringField(toml: string, fieldName: string): string {
  const re = new RegExp(`^\\s*${fieldName}\\s*=\\s*["']([^"'\\r\\n]+)["']`, 'm');
  const m = re.exec(toml);
  return m?.[1]?.trim() ?? '';
}

function parseCcsProviderRow(row: {
  app_type: string;
  id: string;
  name: string;
  is_current: number;
  settings_config: string;
}): ParsedCcsProvider | null {
  let cfg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.settings_config) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    cfg = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  let baseUrl = '';
  let apiKey = '';
  let modelHint: string | undefined;

  const envObj = cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
    ? (cfg.env as Record<string, unknown>)
    : null;
  if (envObj) {
    for (const key of ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL', 'BASE_URL']) {
      if (typeof envObj[key] === 'string' && envObj[key].trim()) {
        baseUrl = envObj[key].trim();
        break;
      }
    }
    for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'API_KEY']) {
      if (typeof envObj[key] === 'string' && envObj[key].trim()) {
        apiKey = envObj[key].trim();
        break;
      }
    }
    for (const key of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'OPENAI_MODEL', 'GEMINI_MODEL']) {
      if (typeof envObj[key] === 'string' && envObj[key].trim()) {
        modelHint = envObj[key].trim();
        break;
      }
    }
  }

  const authObj = cfg.auth && typeof cfg.auth === 'object' && !Array.isArray(cfg.auth)
    ? (cfg.auth as Record<string, unknown>)
    : null;
  if (!apiKey && authObj && typeof authObj.OPENAI_API_KEY === 'string' && authObj.OPENAI_API_KEY.trim()) {
    apiKey = authObj.OPENAI_API_KEY.trim();
  }

  if (typeof cfg.config === 'string' && cfg.config.trim()) {
    if (!baseUrl) baseUrl = parseTomlStringField(cfg.config, 'base_url');
    if (!modelHint) modelHint = parseTomlStringField(cfg.config, 'model') || undefined;
  }

  if (!baseUrl || /[\r\n]/.test(baseUrl) || !/^https?:\/\//i.test(baseUrl)) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    return null;
  }
  if (parsedUrl.username || parsedUrl.password) return null;
  const baseUrlHost = parsedUrl.host;
  if (!baseUrlHost) return null;

  return {
    appType: row.app_type,
    id: row.id,
    name: row.name,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    baseUrlHost,
    apiKey,
    isCurrent: row.is_current === 1,
    ...(modelHint ? { modelHint } : {}),
  };
}

function inspectCcsConfig(homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): CcsInspectionResult {
  const ccsDir = join(homeDir, '.cc-switch');
  const altCcsDir = join(homeDir, '.ccs');
  const settingsJson = readJsonQuiet(join(ccsDir, 'settings.json'));
  const dbPath = join(ccsDir, 'cc-switch.db');
  const binNames = platform === 'win32'
    ? ['ccs.cmd', 'ccs.exe', 'cc-switch.exe']
    : ['ccs', 'cc-switch'];
  const hasBin = findBinaryInPath(binNames, env);
  const installed = Boolean(settingsJson || existsSync(dbPath) || existsSync(altCcsDir) || hasBin);

  let version = typeof settingsJson?.whatsNewSeenVersion === 'string' ? settingsJson.whatsNewSeenVersion.trim() : undefined;
  let proxyPort = 15721;
  let proxyEnabledInDb = false;
  const providers: ParsedCcsProvider[] = [];

  if (existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const proxyRows = db
          .prepare('SELECT app_type, proxy_enabled, listen_address, listen_port FROM proxy_config')
          .all() as Array<{ app_type: string; proxy_enabled: number; listen_address: string; listen_port: number }>;
        for (const row of proxyRows) {
          if (
            typeof row.listen_port === 'number' &&
            Number.isInteger(row.listen_port) &&
            row.listen_port > 0 &&
            row.listen_port <= 65535 &&
            row.listen_port !== FORBIDDEN_MAGPIE_CONTROL_PORT
          ) {
            proxyPort = row.listen_port;
          }
          if (row.proxy_enabled === 1) proxyEnabledInDb = true;
        }
      } catch { /* table absent */ }
      try {
        const provRows = db
          .prepare('SELECT app_type, id, name, is_current, settings_config FROM providers ORDER BY is_current DESC, sort_index ASC LIMIT 40')
          .all() as Array<{ app_type: string; id: string; name: string; is_current: number; settings_config: string }>;
        for (const row of provRows) {
          const parsed = parseCcsProviderRow(row);
          if (parsed) providers.push(parsed);
        }
      } catch { /* table absent */ }
    } catch {
      /* read-only inspection failed cleanly */
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  return { installed, version, proxyPort, proxyEnabledInDb, providers };
}

async function probeHttpEndpoint(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = 1_100,
  options?: { strictModelPayload?: boolean },
): Promise<{ reachable: boolean; modelsCount?: number; version?: string }> {
  const strict = options?.strictModelPayload === true;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { reachable: !strict && (res.status === 401 || res.status === 403) };
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.includes('application/json')) {
      await res.body?.cancel().catch(() => undefined);
      return { reachable: false };
    }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { reachable: false };
    const modelsCount = Array.isArray(data.data)
      ? data.data.length
      : Array.isArray(data.models)
        ? data.models.length
        : undefined;
    const looksLikeModelPayload = modelsCount !== undefined || data.object === 'list';
    if (strict && !looksLikeModelPayload) return { reachable: false };
    const version = typeof data.version === 'string' ? data.version.trim() : undefined;
    return { reachable: true, ...(modelsCount !== undefined ? { modelsCount } : {}), ...(version ? { version } : {}) };
  } catch {
    return { reachable: false };
  }
}

export async function discoverLocalIntegrations(
  options: LocalIntegrationDiscoveryOptions = {},
): Promise<LocalIntegrationsDiscoveryResult> {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fetchImpl = options.fetchImpl ?? fetch;

  const currentUpstream = options.productStore?.getSettings().upstreamBaseUrl?.trim() ?? '';
  const magpiePluginCfg = options.magpiePluginStore?.getPublicConfig();

  // 1. Detect local Magpie (`:3425` read-only gateway — never `:3430`)
  const magpieCfgDir = env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, 'magpie')
    : join(home, '.config', 'magpie');
  const gatewayJson = readJsonQuiet(join(magpieCfgDir, 'gateway.json'));
  const magpieSettingsJson = readJsonQuiet(join(magpieCfgDir, 'settings.json'));
  const magpieBinNames = platform === 'win32' ? ['magpie.exe'] : ['magpie'];
  const hasMagpieBin =
    findBinaryInPath(magpieBinNames, env) ||
    existsSync(join(home, 'bin', platform === 'win32' ? 'magpie.exe' : 'magpie'));
  const hasMagpieAppData =
    platform === 'win32' &&
    Boolean(
      (env.LOCALAPPDATA && existsSync(join(env.LOCALAPPDATA, 'magpie'))) ||
      (env.APPDATA && existsSync(join(env.APPDATA, 'magpie.exe'))),
    );
  const magpieEndpoint = normalizeLoopbackGatewayUrl(
    typeof gatewayJson?.addr === 'string' ? gatewayJson.addr : '',
    3425,
  );
  const magpieInstalledHint = Boolean(gatewayJson || magpieSettingsJson || hasMagpieBin || hasMagpieAppData);

  // 2. Detect local CCS (CC Switch)
  const ccsInfo = inspectCcsConfig(home, env, platform);
  const ccsProxyEndpoint = `http://127.0.0.1:${ccsInfo.proxyPort}`;

  const [magpieProbe, ccsProxyProbe] = await Promise.all([
    probeHttpEndpoint(`${magpieEndpoint}/v1/models`, fetchImpl, 1_100, {
      strictModelPayload: !magpieInstalledHint,
    }),
    ccsInfo.installed || ccsInfo.proxyEnabledInDb
      ? probeHttpEndpoint(`${ccsProxyEndpoint}/v1/models`, fetchImpl, 900, {
          strictModelPayload: !ccsInfo.installed,
        })
      : Promise.resolve<{ reachable: boolean; modelsCount?: number; version?: string }>({ reachable: false }),
  ]);

  const magpieInstalled = magpieInstalledHint || magpieProbe.reachable;
  const magpieVersion =
    (typeof gatewayJson?.version === 'string' && gatewayJson.version.trim()) ||
    magpieProbe.version ||
    undefined;
  const magpieConnected = Boolean(
    (currentUpstream && hasSameUrlOrigin(currentUpstream, magpieEndpoint)) ||
    (magpiePluginCfg?.enabled && magpiePluginCfg.effectiveBaseUrl && hasSameUrlOrigin(magpiePluginCfg.effectiveBaseUrl, magpieEndpoint)),
  );

  const items: LocalIntegrationCandidate[] = [];

  if (magpieInstalled) {
    const summaryParts: string[] = [magpieEndpoint];
    if (magpieProbe.reachable && typeof magpieProbe.modelsCount === 'number') {
      summaryParts.push(`${magpieProbe.modelsCount} 个可用模型`);
    } else if (magpieProbe.reachable) {
      summaryParts.push('本地网关运行中');
    } else {
      summaryParts.push('已检测到安装（当前未启动）');
    }
    items.push({
      id: 'magpie',
      name: 'Magpie',
      installed: true,
      running: magpieProbe.reachable,
      alreadyConnected: magpieConnected,
      ...(magpieVersion ? { version: magpieVersion } : {}),
      endpointUrl: magpieEndpoint,
      ...(typeof magpieProbe.modelsCount === 'number' ? { modelsCount: magpieProbe.modelsCount } : {}),
      summary: summaryParts.join(' · '),
      canConnectProxy: true,
    });
  }

  if (ccsInfo.installed || ccsProxyProbe.reachable) {
    const publicProviders: LocalIntegrationProviderSummary[] = ccsInfo.providers.slice(0, 8).map((p) => ({
      appType: p.appType,
      id: p.id,
      name: p.name,
      baseUrlHost: p.baseUrlHost,
      hasApiKey: Boolean(p.apiKey),
      isCurrent: p.isCurrent,
      ...(p.modelHint ? { modelHint: p.modelHint } : {}),
    }));
    const ccsConnected = Boolean(
      currentUpstream &&
      (hasSameUrlOrigin(currentUpstream, ccsProxyEndpoint) ||
        ccsInfo.providers.some((p) => hasSameUrlOrigin(currentUpstream, p.baseUrl))),
    );
    const summaryParts: string[] = [];
    if (ccsProxyProbe.reachable) {
      summaryParts.push(`本地代理 ${ccsProxyEndpoint}`);
    } else {
      summaryParts.push(`代理端口 :${ccsInfo.proxyPort}`);
    }
    if (publicProviders.length > 0) {
      summaryParts.push(`${publicProviders.length} 个可导入接口`);
    }
    items.push({
      id: 'ccs',
      name: 'CC Switch (CCS)',
      installed: true,
      running: ccsProxyProbe.reachable,
      alreadyConnected: ccsConnected,
      ...(ccsInfo.version ? { version: ccsInfo.version } : {}),
      endpointUrl: ccsProxyEndpoint,
      ...(typeof ccsProxyProbe.modelsCount === 'number' ? { modelsCount: ccsProxyProbe.modelsCount } : {}),
      summary: summaryParts.join(' · '),
      canConnectProxy: true,
      canImportProvider: publicProviders.length > 0,
      ...(publicProviders.length > 0 ? { providers: publicProviders } : {}),
    });
  }

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    items,
  };
}

export async function connectLocalIntegration(params: {
  target: LocalIntegrationId;
  mode?: 'proxy' | 'import-provider';
  providerAppType?: string;
  providerId?: string;
  enableMagpiePlugin?: boolean;
  store: OsmatHubStore;
  productStore: ProductStore;
  magpiePluginStore?: MagpiePluginStore;
  discoveryOptions?: LocalIntegrationDiscoveryOptions;
}): Promise<LocalIntegrationConnectResult> {
  const opts = params.discoveryOptions ?? {};
  const home = opts.homeDir ?? homedir();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const fetchImpl = opts.fetchImpl ?? fetch;

  if (params.target === 'magpie') {
    const discovered = await discoverLocalIntegrations({
      ...opts,
      productStore: params.productStore,
      magpiePluginStore: params.magpiePluginStore,
    });
    const magpie = discovered.items.find((i) => i.id === 'magpie');
    const endpointUrl = magpie?.endpointUrl || 'http://127.0.0.1:3425';

    const modelProbe = await discoverMagpieModelsReadOnly(params.store, endpointUrl, '', fetchImpl, {
      useCache: false,
      timeoutMs: 3_500,
    });
    const currentSettings = params.productStore.getSettings();
    const pickedModel =
      !currentSettings.defaultModelId.trim() && modelProbe.models.length > 0
        ? modelProbe.models[0]!.id
        : currentSettings.defaultModelId;

    params.productStore.updateSettings({
      upstreamBaseUrl: endpointUrl,
      ...(pickedModel ? { defaultModelId: pickedModel } : {}),
    });
    invalidateMagpieDiscoveryCache(params.store);

    let magpiePluginEnabled = false;
    if (params.enableMagpiePlugin !== false && params.magpiePluginStore) {
      params.magpiePluginStore.updateConfig({
        enabled: true,
        reusePrimaryEndpoint: true,
        baseUrl: '',
      });
      magpiePluginEnabled = true;
    }

    return {
      ok: true,
      target: 'magpie',
      connectedEndpoint: endpointUrl,
      modelsCount: modelProbe.models.length,
      ...(pickedModel ? { defaultModelId: pickedModel } : {}),
      magpiePluginEnabled,
      message: modelProbe.connected
        ? `已接入本机 Magpie（${modelProbe.models.length} 个可用模型）`
        : `已将主模型网关指向本机 Magpie (${endpointUrl})`,
    };
  }

  // Target: CCS (CC Switch)
  const ccsInfo = inspectCcsConfig(home, env, platform);
  const ccsProxyUrl = `http://127.0.0.1:${ccsInfo.proxyPort}`;
  const wantImport = params.mode === 'import-provider';

  if (wantImport) {
    const chosen =
      (params.providerId
        ? ccsInfo.providers.find(
            (p) => p.id === params.providerId && (!params.providerAppType || p.appType === params.providerAppType),
          )
        : undefined) ??
      ccsInfo.providers.find((p) => p.isCurrent) ??
      ccsInfo.providers[0];

    if (!chosen) {
      return {
        ok: false,
        target: 'ccs',
        error: 'CCS_PROVIDER_NOT_FOUND',
        message: '未在 CC Switch 配置中找到可导入的模型接口。',
      };
    }

    const endpointCheck = validateMagpieEndpoint(chosen.baseUrl);
    if (!endpointCheck.ok) {
      return {
        ok: false,
        target: 'ccs',
        error: endpointCheck.code,
        message: `所选 CC Switch 接口地址未通过安全校验（${endpointCheck.code}）：${endpointCheck.message}`,
      };
    }

    const normalizedUrl = endpointCheck.normalizedBaseUrl;
    const remoteFetch = createProxyAwareServerFetch(opts.fetchImpl);
    const modelProbe = await discoverMagpieModelsReadOnly(params.store, normalizedUrl, chosen.apiKey, remoteFetch, {
      useCache: false,
      timeoutMs: 8_000,
    });
    const pickedModel =
      chosen.modelHint ||
      (modelProbe.models.length > 0 ? modelProbe.models[0]!.id : params.productStore.getSettings().defaultModelId);

    params.productStore.updateSettings({
      upstreamBaseUrl: normalizedUrl,
      ...(chosen.apiKey ? { upstreamApiKey: chosen.apiKey } : {}),
      ...(pickedModel ? { defaultModelId: pickedModel } : {}),
    });
    invalidateMagpieDiscoveryCache(params.store);

    return {
      ok: true,
      target: 'ccs',
      connectedEndpoint: normalizedUrl,
      modelsCount: modelProbe.models.length,
      ...(pickedModel ? { defaultModelId: pickedModel } : {}),
      message: `已从 CC Switch 导入「${chosen.name}」(${chosen.baseUrlHost})`,
    };
  }

  const proxyProbe = await discoverMagpieModelsReadOnly(params.store, ccsProxyUrl, '', fetchImpl, {
    useCache: false,
    timeoutMs: 3_000,
  });
  const currentSettings = params.productStore.getSettings();
  const pickedModel =
    !currentSettings.defaultModelId.trim() && proxyProbe.models.length > 0
      ? proxyProbe.models[0]!.id
      : currentSettings.defaultModelId;

  params.productStore.updateSettings({
    upstreamBaseUrl: ccsProxyUrl,
    ...(pickedModel ? { defaultModelId: pickedModel } : {}),
  });
  invalidateMagpieDiscoveryCache(params.store);

  return {
    ok: true,
    target: 'ccs',
    connectedEndpoint: ccsProxyUrl,
    modelsCount: proxyProbe.models.length,
    ...(pickedModel ? { defaultModelId: pickedModel } : {}),
    message: proxyProbe.connected
      ? `已接入 CC Switch 本地代理（${proxyProbe.models.length} 个可用模型）`
      : `已将主模型网关指向 CC Switch 本地代理 (${ccsProxyUrl})`,
  };
}

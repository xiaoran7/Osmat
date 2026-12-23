import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createProxyAwareServerFetch } from './outbound-http.js';

declare const __OSMAT_BUNDLED_VERSION__: string | undefined;
export const SERVER_VERSION: string = (() => {
  if (typeof __OSMAT_BUNDLED_VERSION__ === 'string' && __OSMAT_BUNDLED_VERSION__.trim()) {
    return __OSMAT_BUNDLED_VERSION__.trim();
  }
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
import type {
  CodemodePresetId,
  MagpieDiscoveryResult,
  ParkedRunTicket,
  WindowsActionKind,
  WindowsWindowClass,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  compileToolsToTypeDeclarations,
  executeCodemodePreset,
  getDefaultCodemodeTools,
  parkRunOnSignal,
  resumeParkedRunWithSignal,
  sliceTranscriptWithGap,
} from '@osmat/harness';
import {
  evaluateWindowsDesktopAction,
  runAndroidSurvivalDoctor,
  scrubSkillForSharing,
} from '@osmat/mobile-bridge';
import {
  classifyMagpieModel,
  evaluateKibitzerMemoryNudge,
  getBuiltinModelCatalog,
  redactUrlSecretsInMessage,
  sanitizeUrlForError,
  validateMagpieEndpoint,
  type RawMagpieModel,
} from '@osmat/plugins';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import {
  HttpPayloadError,
  enforceCookieFreeOriginSafety,
  hasSameUrlOrigin,
  isAllowedLocalOrTauriOrigin,
  isAllowedRequestHost,
  isApiTokenAuthorized,
  readJsonBody,
  sendJson,
} from './http-security.js';
import type { OsmatHubStore } from './store.js';

export {
  HttpPayloadError,
  enforceCookieFreeOriginSafety,
  hasSameUrlOrigin,
  isAllowedLocalOrTauriOrigin,
  isAllowedRequestHost,
  isApiTokenAuthorized,
  readJsonBody,
  sendJson,
};

export interface OsmatV2RouteOptions {
  magpieUrl?: string;
  workspace?: WorkspaceOperations;
  productStore?: { getSettings: () => { upstreamBaseUrl: string; upstreamApiKey: string } };
  fetchImpl?: typeof fetch;
}

const VALID_CODEMODE_PRESETS = new Set<CodemodePresetId>([
  'sku_unit_price_compare',
  'vscreen_scroll_anchor',
  'typo_proxy_guard',
]);

const VALID_PARK_REASONS = new Set<ParkedRunTicket['reason']>([
  'strongbox_biometric',
  'cashier_handoff',
  'course_quiz_check',
  'desktop_owner_confirm',
]);

const VALID_WINDOW_CLASSES = new Set<WindowsWindowClass>([
  'Chrome_WidgetWin_1',
  'WinUIDesktopWin32WindowClass',
  'HwndWrapper',
  'CASCADIA_HOSTING_WINDOW_CLASS',
  'Win32ClassicDialog',
  'ProtectedVaultWindow',
]);

const VALID_WINDOWS_ACTIONS = new Set<WindowsActionKind>([
  'click',
  'type_text',
  'modifier_chord',
  'read_password',
]);

function normalizeRawModelItem(item: unknown): RawMagpieModel | null {
  if (typeof item === 'string') {
    const id = item.trim();
    return id ? { id } : null;
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const candidate = item as Record<string, unknown>;
  const rawId =
    typeof candidate.id === 'string' && candidate.id.trim()
      ? candidate.id.trim()
      : typeof candidate.model === 'string' && candidate.model.trim()
        ? candidate.model.trim()
        : typeof candidate.name === 'string' && candidate.name.trim()
          ? candidate.name.trim().replace(/^models\//i, '')
          : '';
  if (!rawId) return null;
  return {
    ...(candidate as unknown as RawMagpieModel),
    id: rawId,
    ...(candidate.display_name === undefined && typeof candidate.displayName === 'string'
      ? { display_name: candidate.displayName }
      : {}),
    ...(candidate.owned_by === undefined && typeof candidate.provider === 'string'
      ? { owned_by: candidate.provider }
      : {}),
  };
}

function isChatCapableMagpieModel(item: unknown): item is RawMagpieModel {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
  const lower = candidate.id.toLowerCase();
  if (
    lower.includes('embedding') ||
    lower.includes('rerank') ||
    lower.includes('whisper') ||
    lower.includes('moderation') ||
    lower.startsWith('tts-')
  ) {
    return false;
  }
  const outMods = (candidate.modalities as { output?: unknown } | undefined)?.output;
  if (Array.isArray(outMods) && outMods.length > 0 && !outMods.includes('text')) return false;
  return true;
}

function extractRawModelsPayload(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.models)) return obj.models;
  return null;
}

function redactSensitiveErrorText(raw: string, secretToRedact?: string): string {
  let out = redactUrlSecretsInMessage(raw).replace(/\b(Bearer\s+)[^\s'",;)}\]]+/gi, '$1***');
  if (secretToRedact && secretToRedact.length >= 6) {
    out = out.split(secretToRedact).join('***');
  }
  return out;
}

function extractUpstreamErrorMessage(rawText: string, secretToRedact?: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  let detail = '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nested = parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null;
      const candidate =
        (typeof nested?.message === 'string' && nested.message.trim()) ||
        (typeof parsed.message === 'string' && parsed.message.trim()) ||
        (typeof parsed.error === 'string' && parsed.error.trim()) ||
        '';
      detail = candidate;
    } catch { /* fall through */ }
  }
  if (!detail) {
    detail = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return redactSensitiveErrorText(detail, secretToRedact).slice(0, 180);
}

function formatModelDiscoveryNetworkError(endpoint: string, err: unknown, secretToRedact?: string): { code: string; message: string } {
  const errObj = err instanceof Error ? err : null;
  const cause = (errObj as { cause?: unknown } | null)?.cause as { code?: unknown; message?: unknown; name?: unknown } | undefined;
  const name = String(errObj?.name ?? cause?.name ?? '');
  const causeCode = typeof cause?.code === 'string' ? cause.code : '';
  const causeMsg = typeof cause?.message === 'string' ? redactSensitiveErrorText(cause.message, secretToRedact) : '';
  const baseMsg = redactSensitiveErrorText(errObj?.message ?? String(err ?? 'unreachable'), secretToRedact);
  const safeEndpoint = redactUrlSecretsInMessage(sanitizeUrlForError(endpoint));
  let host = safeEndpoint;
  try { host = new URL(endpoint).host || safeEndpoint; } catch { /* ignore */ }

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    causeCode === 'ETIMEDOUT' ||
    causeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    causeCode === 'UND_ERR_HEADERS_TIMEOUT'
  ) {
    return { code: 'UPSTREAM_TIMEOUT', message: `连接模型网关超时（${host}），请检查网络或代理设置。` };
  }
  if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN' || /ENOTFOUND|getaddrinfo/i.test(causeMsg || baseMsg)) {
    return { code: 'UPSTREAM_DNS_ERROR', message: `无法解析模型网关域名（${host}），请检查接口地址是否拼写正确。` };
  }
  if (causeCode === 'ECONNREFUSED' || /ECONNREFUSED/i.test(causeMsg || baseMsg)) {
    return { code: 'UPSTREAM_CONNECTION_REFUSED', message: `无法连接到模型网关（${host}，连接被拒绝），请确认目标服务已启动。` };
  }
  if (/CERT_|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(`${causeCode} ${causeMsg} ${baseMsg}`)) {
    return { code: 'UPSTREAM_TLS_ERROR', message: `模型网关 TLS 证书校验失败（${causeCode || causeMsg || baseMsg}）。` };
  }
  const detail = [causeCode, causeMsg || baseMsg].filter(Boolean).join(': ').slice(0, 160);
  return { code: 'UPSTREAM_UNREACHABLE', message: `无法连接模型网关（${safeEndpoint}）：${detail || 'unreachable'}。` };
}

export function isMaskedApiKeyPlaceholder(rawKey: string | undefined, savedMasked?: string): boolean {
  const trimmed = (rawKey ?? '').trim();
  if (!trimmed) return false;
  if (savedMasked && trimmed === savedMasked.trim()) return true;
  return /^.{0,8}(?:\u2022{4,}|\*{4,}).{0,8}$/.test(trimmed);
}

export function resolveEffectiveUpstreamBase(configuredMagpieUrl?: string): string {
  const rawBase = (
    configuredMagpieUrl?.trim() ||
    process.env.OSMAT_MAGPIE_URL?.trim() ||
    process.env.MAGPIE_BASE_URL?.trim() ||
    process.env.MAGPIE_URL?.trim() ||
    ''
  ).trim();
  return rawBase
    .replace(/\/+$/, '')
    .replace(/\/v1(?:\/(?:models|chat\/completions|responses|messages))?$/i, '')
    .replace(/\/+$/, '');
}

export type MagpieDiscoveryOutcome = MagpieDiscoveryResult & {
  upstreamStatus?: number;
  errorCode?: string;
  invalidEndpoint?: boolean;
};

interface MagpieDiscoveryCacheEntry {
  result: MagpieDiscoveryOutcome;
  freshUntil: number;
  staleUntil: number;
}

interface MagpieDiscoveryCacheState {
  epoch: number;
  globalEpoch: number;
  cache: Map<string, MagpieDiscoveryCacheEntry>;
  inFlight: Map<string, Promise<MagpieDiscoveryOutcome>>;
}

const MAGPIE_DISCOVERY_TTL_MS = 15_000;
const MAGPIE_DISCOVERY_STALE_MS = 120_000;
let globalMagpieDiscoveryEpoch = 0;
const magpieDiscoveryCacheStates = new WeakMap<OsmatHubStore, MagpieDiscoveryCacheState>();

function getMagpieDiscoveryCacheState(store: OsmatHubStore): MagpieDiscoveryCacheState {
  let state = magpieDiscoveryCacheStates.get(store);
  if (!state) {
    state = { epoch: 0, globalEpoch: globalMagpieDiscoveryEpoch, cache: new Map(), inFlight: new Map() };
    magpieDiscoveryCacheStates.set(store, state);
  } else if (state.globalEpoch !== globalMagpieDiscoveryEpoch) {
    state.globalEpoch = globalMagpieDiscoveryEpoch;
    state.epoch += 1;
    state.cache.clear();
    state.inFlight.clear();
  }
  return state;
}

function digestExtraHeaders(extraHeaders?: Record<string, string>): string {
  if (!extraHeaders) return '';
  const entries = Object.entries(extraHeaders)
    .map(([k, v]) => [k.trim().toLowerCase(), v.trim()] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  const hash = createHash('sha256');
  for (const [k, v] of entries) hash.update(`${k}\0${v}\0`);
  return hash.digest('hex').slice(0, 16);
}

export function invalidateMagpieDiscoveryCache(store?: OsmatHubStore): void {
  if (store) {
    const state = magpieDiscoveryCacheStates.get(store);
    if (!state) return;
    state.epoch += 1;
    state.cache.clear();
    state.inFlight.clear();
    return;
  }
  globalMagpieDiscoveryEpoch += 1;
}

export async function discoverMagpieModelsReadOnly(
  store: OsmatHubStore,
  configuredMagpieUrl?: string,
  configuredApiKey?: string,
  fetchImpl?: typeof fetch,
  cacheOptions?: {
    useCache?: boolean;
    allowStale?: boolean;
    timeoutMs?: number;
    extraHeaders?: Record<string, string>;
    omitDefaultPlaceholderKey?: boolean;
  },
): Promise<MagpieDiscoveryOutcome> {
  const magpieBase = resolveEffectiveUpstreamBase(configuredMagpieUrl);
  if (!magpieBase) {
    return {
      connected: false,
      endpoint: '',
      discoveredCount: 0,
      fallbackUsed: false,
      errorCode: 'MODEL_ENDPOINT_NOT_CONFIGURED',
      note: 'Model API endpoint is not configured.',
      models: [],
    };
  }
  const endpointValidation = validateMagpieEndpoint(magpieBase);
  if (!endpointValidation.ok) {
    const safeEndpoint = redactUrlSecretsInMessage(sanitizeUrlForError(`${magpieBase}/v1/models`));
    return {
      connected: false,
      endpoint: safeEndpoint,
      discoveredCount: 0,
      fallbackUsed: false,
      invalidEndpoint: true,
      errorCode: endpointValidation.code,
      note: `Blocked unsafe model endpoint (${endpointValidation.code}): ${redactSensitiveErrorText(endpointValidation.message)}`,
      models: [],
    };
  }
  const endpoint = `${endpointValidation.normalizedBaseUrl}/v1/models`;
  const safeEndpoint = redactUrlSecretsInMessage(sanitizeUrlForError(endpoint));
  const diyProfile = store.getDiyProfile();
  const explicitKey = (configuredApiKey ?? '').replace(/[\r\n]+/g, '').trim();
  const bearerKey = explicitKey || (cacheOptions?.omitDefaultPlaceholderKey ? '' : 'magpie-osmat');
  const useCache = cacheOptions?.useCache !== false && (fetchImpl === undefined || fetchImpl === fetch);
  const allowStale = Boolean(cacheOptions?.allowStale);
  const timeoutMs = cacheOptions?.timeoutMs ?? 3_500;
  const timeoutTier = timeoutMs <= 1_500 ? 'fast' : timeoutMs <= 5_000 ? 'normal' : 'slow';
  const keyDigest = createHash('sha256').update(bearerKey).digest('hex').slice(0, 16);
  const headersDigest = digestExtraHeaders(cacheOptions?.extraHeaders);
  const cacheKey = `${endpoint}|${keyDigest}|${headersDigest}|${JSON.stringify(diyProfile.tierOverrides)}`;
  const flightKey = `${cacheKey}|${timeoutTier}`;

  const runProbe = async (): Promise<MagpieDiscoveryOutcome> => {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': `osmat/${SERVER_VERSION}`,
        'X-Magpie-Prices': '1',
        'X-Magpie-Drawers': '1',
        ...(cacheOptions?.extraHeaders ?? {}),
      };
      if (bearerKey) {
        headers.Authorization = `Bearer ${bearerKey}`;
      }
      if (explicitKey) {
        headers['x-api-key'] = explicitKey;
        headers['anthropic-version'] = '2023-06-01';
      }
      const effectiveFetch = createProxyAwareServerFetch(fetchImpl);
      const response = await effectiveFetch(endpoint, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return {
          connected: false,
          endpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'MAGPIE_REDIRECT_BLOCKED',
          note: `Redirect blocked (HTTP ${response.status}): ${safeEndpoint}`,
          models: [],
        };
      }
      const rawText = await response.text();
      if (!response.ok) {
        const detail = extractUpstreamErrorMessage(rawText, explicitKey);
        const note =
          response.status === 401 || response.status === 403
            ? `模型网关鉴权失败 (HTTP ${response.status})${detail ? `：${detail}` : ''}，请检查访问密钥 (API Key)。`
            : response.status === 404
              ? `模型列表接口不存在 (HTTP 404)：${safeEndpoint}，请检查模型接口地址。`
              : response.status === 429
                ? `模型网关请求受限 (HTTP 429)${detail ? `：${detail}` : ''}，请稍后重试。`
                : `模型网关返回错误 (HTTP ${response.status})${detail ? `：${detail}` : ''}。`;
        return {
          connected: false,
          endpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: `UPSTREAM_HTTP_${response.status}`,
          note,
          models: [],
        };
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        return {
          connected: false,
          endpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'UPSTREAM_INVALID_JSON',
          note: '模型网关未返回有效的 JSON 模型列表，请检查接口地址是否正确。',
          models: [],
        };
      }

      const rawList = extractRawModelsPayload(payload);
      if (!rawList) {
        return {
          connected: false,
          endpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'UPSTREAM_INVALID_PAYLOAD',
          note: '接口响应中未包含 data[] 或 models[] 模型列表。',
          models: [],
        };
      }

      const chatModels = rawList
        .map(normalizeRawModelItem)
        .filter(isChatCapableMagpieModel);
      if (chatModels.length === 0) {
        return {
          connected: false,
          endpoint,
          discoveredCount: 0,
          fallbackUsed: false,
          upstreamStatus: response.status,
          errorCode: 'UPSTREAM_EMPTY_MODELS',
          note: '接口连接成功，但未返回可用的对话模型。',
          models: [],
        };
      }

      const models = chatModels.map((raw) =>
        classifyMagpieModel(raw, diyProfile.tierOverrides[raw.id]),
      );
      return {
        connected: true,
        endpoint,
        discoveredCount: models.length,
        fallbackUsed: false,
        note: `Read-only discovered ${models.length} chat model(s) from ${endpoint}.`,
        models,
      };
    } catch (err) {
      const formatted = formatModelDiscoveryNetworkError(endpoint, err, explicitKey);
      return {
        connected: false,
        endpoint: safeEndpoint,
        discoveredCount: 0,
        fallbackUsed: false,
        errorCode: formatted.code,
        note: formatted.message,
        models: [],
      };
    }
  };

  const launchCachedProbe = (cacheState: MagpieDiscoveryCacheState): Promise<MagpieDiscoveryOutcome> => {
    const existing = cacheState.inFlight.get(flightKey);
    if (existing) return existing;
    const capturedEpoch = cacheState.epoch;
    const capturedGlobalEpoch = globalMagpieDiscoveryEpoch;
    const promise = runProbe()
      .then((result) => {
        if (result.connected && capturedEpoch === cacheState.epoch && capturedGlobalEpoch === globalMagpieDiscoveryEpoch) {
          const now = Date.now();
          cacheState.cache.set(cacheKey, {
            result,
            freshUntil: now + MAGPIE_DISCOVERY_TTL_MS,
            staleUntil: now + MAGPIE_DISCOVERY_STALE_MS,
          });
          if (cacheState.cache.size > 16) {
            const oldest = cacheState.cache.keys().next().value;
            if (oldest !== undefined) cacheState.cache.delete(oldest);
          }
        }
        return result;
      })
      .finally(() => {
        if (cacheState.inFlight.get(flightKey) === promise) {
          cacheState.inFlight.delete(flightKey);
        }
      });
    cacheState.inFlight.set(flightKey, promise);
    return promise;
  };

  if (useCache) {
    const cacheState = getMagpieDiscoveryCacheState(store);
    const now = Date.now();
    const cached = cacheState.cache.get(cacheKey);
    if (cached && cached.freshUntil > now) return cached.result;
    if (allowStale && cached && cached.staleUntil > now) {
      void launchCachedProbe(cacheState);
      return cached.result;
    }
    return launchCachedProbe(cacheState);
  }
  return runProbe();
}

const CODEMODE_DECL_CACHE = new Map<number, ReturnType<typeof compileToolsToTypeDeclarations>>();

export async function handleOsmatV2Route(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  store: OsmatHubStore,
  options?: OsmatV2RouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;

  if (req.method === 'GET' && pathname === '/v1/magpie/discover') {
    const saved = options?.productStore?.getSettings();
    const effectiveUrl = saved?.upstreamBaseUrl || options?.magpieUrl;
    const allowCache = reqUrl.searchParams.get('cached') === '1';
    const discovery = await discoverMagpieModelsReadOnly(store, effectiveUrl, saved?.upstreamApiKey, options?.fetchImpl, { useCache: allowCache });
    sendJson(res, 200, { ok: true, ...discovery, discovery });
    return true;
  }

  if (req.method === 'GET' && pathname === '/v1/codemode/declarations') {
    const budgetParam = reqUrl.searchParams.get('budget');
    const inlineBudgetChars = budgetParam ? Number.parseInt(budgetParam, 10) || 1200 : 1200;
    let declarations = CODEMODE_DECL_CACHE.get(inlineBudgetChars);
    if (!declarations) {
      declarations = compileToolsToTypeDeclarations(getDefaultCodemodeTools(), inlineBudgetChars);
      if (CODEMODE_DECL_CACHE.size >= 32) {
        const oldest = CODEMODE_DECL_CACHE.keys().next().value;
        if (oldest !== undefined) CODEMODE_DECL_CACHE.delete(oldest);
      }
      CODEMODE_DECL_CACHE.set(inlineBudgetChars, declarations);
    }
    sendJson(res, 200, { ok: true, ...declarations, declarations });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/codemode/execute') {
    const body = await readJsonBody(req);
    const rawPreset = body.presetId;
    const presetId = (typeof rawPreset === 'string' ? rawPreset : 'sku_unit_price_compare') as CodemodePresetId;
    if (!VALID_CODEMODE_PRESETS.has(presetId)) {
      sendJson(res, 400, { ok: false, error: 'invalid_preset', message: 'Unknown codemode presetId.' });
      return true;
    }
    const execution = executeCodemodePreset(presetId, {
      simulateCrashReplay: Boolean(body.simulateCrashReplay),
    });
    store.publishEvent('codemode.executed', {
      presetId,
      ok: execution.ok,
      journalEntries: execution.journal.length,
    });
    sendJson(res, 200, { ...execution, result: execution });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/codemode/run-custom') {
    const body = await readJsonBody(req);
    if (typeof body.code !== 'string' || !body.code.trim()) {
      sendJson(res, 400, { ok: false, error: 'invalid_code', message: 'Non-empty code is required.' });
      return true;
    }
    const maxToolCalls = typeof body.maxToolCalls === 'number' && Number.isFinite(body.maxToolCalls) ? body.maxToolCalls : undefined;
    const timeoutMs = typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined;
    const simulateCrashReplay = typeof body.simulateCrashReplay === 'boolean' ? body.simulateCrashReplay : undefined;
    const execution = await executeQuickJsWasiCodemode(body.code, {
      maxToolCalls,
      timeoutMs,
      simulateCrashReplay,
      workspace: options?.workspace,
    });
    store.publishEvent('codemode.custom_executed', {
      ok: execution.ok,
      engine: execution.engine,
      journalEntries: execution.journal.length,
    });
    sendJson(res, 200, { ...execution, result: execution });
    return true;
  }

  const parkMatch = req.method === 'POST' ? /^\/v1\/runs\/([^/]+)\/park$/.exec(pathname) : null;
  if (parkMatch) {
    const runId = decodeURIComponent(parkMatch[1]!);
    const body = await readJsonBody(req);
    const existingRun = store.getRun(runId);
    const rawReason = typeof body.reason === 'string' ? body.reason : 'strongbox_biometric';
    if (!VALID_PARK_REASONS.has(rawReason as ParkedRunTicket['reason'])) {
      sendJson(res, 400, { ok: false, error: 'invalid_park_reason', message: 'Unknown park reason.' });
      return true;
    }
    const sessionId =
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : existingRun?.sessionId ?? 'osmat_sess_parked';
    const checkpointStep =
      typeof body.checkpointStep === 'number' && Number.isFinite(body.checkpointStep)
        ? body.checkpointStep
        : existingRun?.entries.length ?? 1;
    const replaySafety = body.replaySafety === 'unsafe' ? 'unsafe' : 'safe';

    const ticket = parkRunOnSignal({
      runId,
      sessionId,
      reason: rawReason as ParkedRunTicket['reason'],
      checkpointStep,
      replaySafety,
    });
    store.saveParkedRun(ticket);
    sendJson(res, 200, { ok: true, ...ticket, ticket });
    return true;
  }

  const signalMatch = req.method === 'POST' ? /^\/v1\/parks\/([^/]+)\/signal$/.exec(pathname) : null;
  if (signalMatch) {
    const parkId = decodeURIComponent(signalMatch[1]!);
    const existingTicket = store.getParkedRun(parkId);
    if (!existingTicket) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Parked ticket ${parkId} not found.` });
      return true;
    }
    const body = await readJsonBody(req);
    if (
      typeof body.wakeSignalKey === 'string' &&
      body.wakeSignalKey.trim() &&
      body.wakeSignalKey.trim() !== existingTicket.wakeSignalKey
    ) {
      sendJson(res, 409, {
        ok: false,
        error: 'signal_key_mismatch',
        message: 'Provided wakeSignalKey does not match parked ticket.',
      });
      return true;
    }
    const rawPayload =
      typeof body.signalPayload === 'string'
        ? body.signalPayload
        : typeof body.signal === 'string'
          ? body.signal
          : typeof body.payload === 'string'
            ? body.payload
            : '';
    if (!rawPayload.trim()) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_signal',
        message: 'Non-empty signalPayload is required to resume parked run.',
      });
      return true;
    }

    const resumed = resumeParkedRunWithSignal(existingTicket, rawPayload.trim());
    store.saveParkedRun(resumed);
    sendJson(res, 200, { ok: true, ...resumed, ticket: resumed });
    return true;
  }

  const windowMatch = req.method === 'GET' ? /^\/v1\/runs\/([^/]+)\/window$/.exec(pathname) : null;
  if (windowMatch) {
    const runId = decodeURIComponent(windowMatch[1]!);
    const record = store.getRun(runId);
    if (!record) {
      sendJson(res, 404, { ok: false, error: 'not_found', message: `Run ${runId} not found.` });
      return true;
    }
    const fromRaw = reqUrl.searchParams.get('from') ?? reqUrl.searchParams.get('fromSeq') ?? '0';
    const maxRaw = reqUrl.searchParams.get('max') ?? reqUrl.searchParams.get('maxWindow') ?? '5';
    const fromSeq = Number.parseInt(fromRaw, 10) || 0;
    const maxWindow = Number.parseInt(maxRaw, 10) || 5;
    const slice = sliceTranscriptWithGap(record.entries, record.sessionId, fromSeq, maxWindow);
    sendJson(res, 200, { ok: true, runId: record.runId, ...slice, window: slice });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/mobile/doctor') {
    const body = await readJsonBody(req);
    const report = runAndroidSurvivalDoctor({
      vivoBgAllowed: typeof body.vivoBgAllowed === 'boolean' ? body.vivoBgAllowed : undefined,
      screenLocked: typeof body.screenLocked === 'boolean' ? body.screenLocked : undefined,
      phantomLimitRaised: typeof body.phantomLimitRaised === 'boolean' ? body.phantomLimitRaised : undefined,
      glibcPatched: typeof body.glibcPatched === 'boolean' ? body.glibcPatched : undefined,
    });
    sendJson(res, 200, { ok: true, ...report, report });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/mobile/scrub-skill') {
    const body = await readJsonBody(req);
    const bundle = scrubSkillForSharing({
      skillName: typeof body.skillName === 'string' && body.skillName.trim() ? body.skillName : 'Shared Mobile Skill',
      appPackage: typeof body.appPackage === 'string' && body.appPackage.trim() ? body.appPackage : 'dev.tanner.osmat.demo',
      entryTexts: Array.isArray(body.entryTexts) ? body.entryTexts.filter((item): item is string => typeof item === 'string') : [],
      rawNotes: typeof body.rawNotes === 'string' ? body.rawNotes : '',
      maskPrivatePackage: typeof body.maskPrivatePackage === 'boolean' ? body.maskPrivatePackage : undefined,
    });
    sendJson(res, 200, { ok: true, ...bundle, bundle });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/desktop/evaluate') {
    const body = await readJsonBody(req);
    const windowClass = (typeof body.windowClass === 'string' ? body.windowClass : 'Chrome_WidgetWin_1') as WindowsWindowClass;
    const action = (typeof body.action === 'string' ? body.action : 'click') as WindowsActionKind;
    if (!VALID_WINDOW_CLASSES.has(windowClass) || !VALID_WINDOWS_ACTIONS.has(action)) {
      sendJson(res, 400, { ok: false, error: 'invalid_desktop_target', message: 'Invalid windowClass or WindowsActionKind.' });
      return true;
    }
    const deliveryPreference =
      body.deliveryPreference === 'background_post' || body.deliveryPreference === 'foreground' ? body.deliveryPreference : 'auto';
    const evaluation = evaluateWindowsDesktopAction({
      targetExe: typeof body.targetExe === 'string' && body.targetExe.trim() ? body.targetExe : 'chrome.exe',
      windowClass,
      action,
      deliveryPreference,
      targetElevated: typeof body.targetElevated === 'boolean' ? body.targetElevated : undefined,
      isSelfProcessOrTerminal: typeof body.isSelfProcessOrTerminal === 'boolean' ? body.isSelfProcessOrTerminal : undefined,
      isPasswordField: typeof body.isPasswordField === 'boolean' ? body.isPasswordField : undefined,
    });
    sendJson(res, 200, { ok: true, ...evaluation, evaluation });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/memory/validate-nudge') {
    const body = await readJsonBody(req);
    const evaluation = evaluateKibitzerMemoryNudge({
      nudgeText: typeof body.nudgeText === 'string' ? body.nudgeText : '',
      pinnedCommitSha: typeof body.pinnedCommitSha === 'string' ? body.pinnedCommitSha : undefined,
      injectedLinesCount: typeof body.injectedLinesCount === 'number' ? body.injectedLinesCount : undefined,
      mutatesHumanRule: typeof body.mutatesHumanRule === 'boolean' ? body.mutatesHumanRule : undefined,
    });
    sendJson(res, 200, { ok: true, ...evaluation, evaluation });
    return true;
  }

  return false;
}

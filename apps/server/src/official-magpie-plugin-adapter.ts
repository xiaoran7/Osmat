/**
 * Official P2 Magpie ACP Plugin Adapter (`official-magpie-plugin-adapter.ts`).
 * - Implements `MagpiePluginAdapter` by bridging read-only ACP JSON-RPC 2.0 calls
 *   (`initialize`, `agenthub/probe`, `agenthub/models`) to the official
 *   `xiaoran7/agenthub-plugins` `plugins/magpie/adapter.mjs` process over stdio.
 * - Preserves Osmat's local `MagpiePluginStore`, origin-scoped `modelHeaders`,
 *   dashboard cache invalidation, and read-only `magpie_mcp` runtime.
 * - Strictly enforces the `:3425` read-only data-plane boundary (blocks `:3430`
 *   before spawning or fetching) and same-origin credential isolation.
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MagpieCloudError, describeFetchError, validateMagpieEndpoint } from '@osmat/plugins';
import type {
  MagpieEffectiveConnection,
  MagpiePluginAdapter,
  MagpiePluginAdapterFactoryContext,
  MagpiePluginRouteOptions,
} from './magpie-plugin-adapter.js';
import { MagpiePluginStore } from './magpie-plugin-store.js';
import { createMagpieMcpToolRuntime } from './magpie-runtime-tools.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { killProcessTreeSafe } from './process-tree.js';
import {
  handleMagpiePluginRoute,
  invalidateMagpieDashboardCache,
  type MagpiePluginProbeTarget,
  type MagpiePluginTransportResponse,
} from './routes-magpie-plugin.js';

export type MagpiePluginAdapterMode = 'builtin' | 'official-acp';

export interface OfficialMagpiePluginAdapterOptions extends MagpiePluginAdapterFactoryContext {
  store?: MagpiePluginStore;
  adapterEntryPath?: string;
  nodeExecutable?: string;
  acpTimeoutMs?: number;
}

export interface OfficialMagpieAcpInitializeResult {
  protocolVersion: string;
  serverInfo?: { name?: string; version?: string };
  capabilities?: Record<string, boolean>;
}

export interface OfficialMagpieAcpProbeResult {
  available: boolean;
  binary_path?: string | null;
  version?: string | null;
  error?: string | null;
  code?: string;
  status?: number | null;
  route?: Record<string, unknown>;
}

export interface OfficialMagpieAcpModelItem {
  id: string;
  name?: string;
  display_name?: string;
  tier?: string;
  context_length?: number;
  context_window_str?: string;
  max_output_tokens?: number | null;
  input_modalities?: string[];
  output_modalities?: string[];
  supports_reasoning?: boolean;
  supports_tools?: boolean;
  supports_vision?: boolean;
  upstream_provider?: string;
  route?: Record<string, unknown>;
}

export interface OfficialMagpieAcpModelsResult {
  models: OfficialMagpieAcpModelItem[];
  error?: string | null;
  code?: string;
  status?: number | null;
  route?: Record<string, unknown>;
}

export interface OfficialMagpieAcpInvocation {
  adapterEntryPath: string;
  baseUrl: string;
  apiKey?: string;
  credentialOrigin?: string;
  cfClientId?: string;
  cfClientSecret?: string;
  methods: Array<'agenthub/probe' | 'agenthub/models'>;
  nodeExecutable?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface OfficialMagpieAcpBatchResult {
  initialize: OfficialMagpieAcpInitializeResult;
  probe?: OfficialMagpieAcpProbeResult;
  models?: OfficialMagpieAcpModelsResult;
}

const DEFAULT_ACP_TIMEOUT_MS = 6_000;
const ACP_KILL_GRACE_MS = 250;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, '../../..');

export function resolveOfficialMagpieAdapterEntry(
  explicitPath?: string,
  dataDir?: string,
): string | undefined {
  const configured = explicitPath?.trim() || process.env.OSMAT_MAGPIE_ACP_ADAPTER_PATH?.trim();
  const candidate = configured
    ? resolve(configured)
    : dataDir?.trim()
      ? join(resolve(dataDir.trim()), 'plugins', 'magpie', 'adapter.mjs')
      : resolve(REPO_ROOT, '..', 'agenthub-plugins', 'plugins', 'magpie', 'adapter.mjs');
  return existsSync(candidate) ? candidate : undefined;
}

function extractOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

function joinGatewayUrl(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (suffix === '/v1/models' && clean.endsWith('/v1')) {
    return `${clean}/models`;
  }
  return `${clean}${suffix}`;
}

interface LoopbackRelayHandle {
  baseUrl: string;
  token: string;
  close(): Promise<void>;
}

async function startReadOnlyFetchRelay(options: {
  targetBaseUrl: string;
  fetchImpl: typeof fetch;
  apiKey: string;
  cfClientId?: string;
  cfClientSecret?: string;
}): Promise<LoopbackRelayHandle> {
  const token = randomUUID();
  const controller = new AbortController();
  const server = createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'read_only_get_required' }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}` || (req.url !== '/api/hello' && req.url !== '/v1/models')) {
      res.writeHead(403).end();
      return;
    }
    const upstreamUrl = joinGatewayUrl(options.targetBaseUrl, req.url);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.apiKey) {
      headers.Authorization = `Bearer ${options.apiKey}`;
      headers['x-api-key'] = options.apiKey;
    }
    if (options.cfClientId && options.cfClientSecret) {
      headers['CF-Access-Client-Id'] = options.cfClientId;
      headers['CF-Access-Client-Secret'] = options.cfClientSecret;
    }

    void options
      .fetchImpl(upstreamUrl, { method: 'GET', headers, redirect: 'error', signal: controller.signal })
      .then(async (upstreamRes) => {
        const text = await upstreamRes.text();
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(upstreamRes.status, {
          'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
        });
        res.end(text);
      })
      .catch((err) => {
        if (res.writableEnded || res.destroyed) return;
        const info = describeFetchError(err);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: info.detail, code: info.code }));
      });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  let closePromise: Promise<void> | null = null;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token,
    close: () => {
      if (!closePromise) {
        closePromise = new Promise<void>((resolveClose) => {
          controller.abort();
          server.close(() => resolveClose());
          server.closeAllConnections();
        });
      }
      return closePromise;
    },
  };
}

function createAbortedAcpError(): MagpieCloudError {
  return new MagpieCloudError(499, 'MAGPIE_ACP_ABORTED', 'Official Magpie ACP invocation was aborted.');
}

export async function invokeOfficialMagpieAcp(
  invocation: OfficialMagpieAcpInvocation,
): Promise<OfficialMagpieAcpBatchResult> {
  if (invocation.signal?.aborted) {
    throw createAbortedAcpError();
  }
  const hasCfHeaders = Boolean(invocation.cfClientId?.trim() || invocation.cfClientSecret?.trim());
  const validation = validateMagpieEndpoint(invocation.baseUrl, hasCfHeaders);
  if (!validation.ok) {
    throw new MagpieCloudError(400, validation.code, validation.message);
  }
  const normalizedBaseUrl = validation.normalizedBaseUrl;
  const targetOrigin = extractOrigin(normalizedBaseUrl);
  const effectiveCredOrigin =
    invocation.credentialOrigin !== undefined ? invocation.credentialOrigin.trim() : targetOrigin;
  const originMatches = Boolean(effectiveCredOrigin && targetOrigin && effectiveCredOrigin === targetOrigin);
  const safeApiKey = originMatches ? (invocation.apiKey?.trim() || '') : '';
  const safeCfId = originMatches ? (invocation.cfClientId?.trim() || '') : '';
  const safeCfSecret = originMatches && safeCfId ? (invocation.cfClientSecret?.trim() || '') : '';

  if (!existsSync(invocation.adapterEntryPath)) {
    throw new MagpieCloudError(
      503,
      'MAGPIE_OFFICIAL_ADAPTER_UNAVAILABLE',
      `Official Magpie ACP adapter script not found at ${invocation.adapterEntryPath}`,
    );
  }

  const useRelay = Boolean(invocation.fetchImpl || (safeCfId && safeCfSecret));
  let relay: LoopbackRelayHandle | null = null;
  if (useRelay) {
    relay = await startReadOnlyFetchRelay({
      targetBaseUrl: normalizedBaseUrl,
      fetchImpl: invocation.fetchImpl ?? createProxyAwareServerFetch(),
      apiKey: safeApiKey,
      cfClientId: safeCfId,
      cfClientSecret: safeCfSecret,
    });
  }

  const effectiveBaseUrl = relay ? relay.baseUrl : normalizedBaseUrl;
  const effectiveOrigin = extractOrigin(effectiveBaseUrl);
  const timeoutMs = Math.max(500, Math.min(15_000, invocation.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS));

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    NODE_ENV: process.env.NODE_ENV,
    MAGPIE_ENABLED: '1',
    MAGPIE_BASE_URL: effectiveBaseUrl,
    MAGPIE_HEALTH_URL: joinGatewayUrl(effectiveBaseUrl, '/api/hello'),
    MAGPIE_MODELS_URL: joinGatewayUrl(effectiveBaseUrl, '/v1/models'),
    MAGPIE_CREDENTIAL_ORIGIN: relay || safeApiKey ? effectiveOrigin : '',
    MAGPIE_API_KEY: relay?.token ?? safeApiKey,
    MAGPIE_TIMEOUT_MS: String(Math.min(timeoutMs, 5_000)),
  };

  try {
    if (invocation.signal?.aborted) {
      throw createAbortedAcpError();
    }
    return await new Promise<OfficialMagpieAcpBatchResult>((resolveRpc, rejectRpc) => {
      const child = spawn(invocation.nodeExecutable || process.execPath, [invocation.adapterEntryPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });

      const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
      let nextId = 1;
      let settled = false;
      let childExited = false;
      let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

      const clearKillTimer = () => {
        if (killEscalationTimer) {
          clearTimeout(killEscalationTimer);
          killEscalationTimer = null;
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        invocation.signal?.removeEventListener('abort', onAbort);
        rl.close();
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        if (!childExited && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          if (!killEscalationTimer && child.pid) {
            killEscalationTimer = setTimeout(() => {
              killEscalationTimer = null;
              if (!childExited && child.exitCode === null && child.signalCode === null) {
                void killProcessTreeSafe(child.pid ?? null, child).catch(() => {
                  // ignore teardown errors
                });
              }
            }, ACP_KILL_GRACE_MS);
            killEscalationTimer.unref();
          }
        }
      };

      const failAll = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        for (const entry of pending.values()) entry.reject(err);
        pending.clear();
        rejectRpc(err);
      };

      const onAbort = () => {
        if (relay) {
          void relay.close().catch(() => {
            // ignore
          });
        }
        failAll(createAbortedAcpError());
      };

      const timer = setTimeout(() => {
        failAll(new MagpieCloudError(504, 'MAGPIE_ACP_TIMEOUT', `Official Magpie ACP adapter timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
        try {
          msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: { code?: number; message?: string } };
        } catch {
          return;
        }
        if (typeof msg.id !== 'number') return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new MagpieCloudError(
              502,
              'MAGPIE_ACP_RPC_ERROR',
              msg.error.message || `ACP JSON-RPC error (${msg.error.code ?? -32000})`,
            ),
          );
        } else {
          entry.resolve(msg.result);
        }
      });

      child.stderr.resume();
      child.stdin.on('error', () => failAll(new MagpieCloudError(502, 'MAGPIE_ACP_EXITED', 'ACP input closed')));

      child.on('error', (err) => {
        childExited = true;
        clearKillTimer();
        failAll(new MagpieCloudError(503, 'MAGPIE_ACP_SPAWN_FAILED', err.message));
      });

      child.on('exit', (code, signal) => {
        childExited = true;
        clearKillTimer();
        if (!settled && pending.size > 0) {
          const detail = `exit code ${code ?? 'null'} signal ${signal ?? 'none'}`;
          failAll(new MagpieCloudError(502, 'MAGPIE_ACP_EXITED', `Official Magpie ACP process exited unexpectedly: ${detail}`));
        }
      });

      if (invocation.signal) {
        if (invocation.signal.aborted) {
          onAbort();
          return;
        }
        invocation.signal.addEventListener('abort', onAbort, { once: true });
      }

      const sendRequest = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const id = nextId++;
        return new Promise<T>((resReq, rejReq) => {
          pending.set(id, {
            resolve: (val) => resReq(val as T),
            reject: rejReq,
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      };

      void (async () => {
        const initRes = await sendRequest<OfficialMagpieAcpInitializeResult>('initialize', {
          protocolVersion: '1.0',
        });
        const out: OfficialMagpieAcpBatchResult = { initialize: initRes };
        for (const method of invocation.methods) {
          if (method === 'agenthub/probe') {
            out.probe = await sendRequest<OfficialMagpieAcpProbeResult>('agenthub/probe');
          } else if (method === 'agenthub/models') {
            out.models = await sendRequest<OfficialMagpieAcpModelsResult>('agenthub/models');
          }
        }
        if (!settled) {
          settled = true;
          cleanup();
          resolveRpc(out);
        }
      })().catch((err) => {
        failAll(err instanceof Error ? err : new Error(String(err)));
      });
    });
  } finally {
    if (relay) await relay.close();
  }
}

function mapAcpModelsToOsmat(items: OfficialMagpieAcpModelItem[]): Array<Record<string, unknown>> {
  return items.map((item) => ({
    id: item.id,
    name: item.name ?? item.id,
    displayName: item.display_name ?? item.id,
    provider: item.upstream_provider ?? 'magpie',
    tier: item.tier ?? 'standard',
    contextWindow: item.context_length ?? 128_000,
    contextWindowLabel: item.context_window_str ?? '128K',
    maxOutputTokens: item.max_output_tokens ?? null,
    supportsReasoning: Boolean(item.supports_reasoning),
    supportsTools: item.supports_tools !== false,
    supportsVision: Boolean(item.supports_vision),
  }));
}

export function createOfficialMagpiePluginAdapter(
  options: OfficialMagpiePluginAdapterOptions,
): MagpiePluginAdapter {
  const store =
    options.store ??
    new MagpiePluginStore({
      dataDir: options.dataDir,
      productStore: options.productStore,
      fallbackMagpieUrl: options.fallbackMagpieUrl,
    });

  const resolveEntryPath = (): string => {
    const resolved = resolveOfficialMagpieAdapterEntry(options.adapterEntryPath, options.dataDir);
    if (!resolved) {
      throw new MagpieCloudError(
        503,
        'MAGPIE_OFFICIAL_ADAPTER_UNAVAILABLE',
        'Official Magpie ACP adapter script (plugins/magpie/adapter.mjs) is not configured or missing.',
      );
    }
    return resolved;
  };

  const activeControllers = new Set<AbortController>();
  let lifecycleController = new AbortController();
  const abortInFlight = (): void => {
    const prevLifecycle = lifecycleController;
    lifecycleController = new AbortController();
    prevLifecycle.abort();
    for (const controller of Array.from(activeControllers)) {
      controller.abort();
    }
    activeControllers.clear();
  };

  async function probeViaOfficialAcp(
    target: MagpiePluginProbeTarget,
    routeOptions?: MagpiePluginRouteOptions,
    signal?: AbortSignal,
  ): Promise<MagpiePluginTransportResponse> {
    const validation = validateMagpieEndpoint(target.baseUrl, Boolean(target.cfClientId || target.cfClientSecret));
    if (!validation.ok) {
      throw new MagpieCloudError(400, validation.code, validation.message);
    }

    const acpRes = await invokeOfficialMagpieAcp({
      adapterEntryPath: resolveEntryPath(),
      baseUrl: validation.normalizedBaseUrl,
      apiKey: target.apiKey,
      cfClientId: target.cfClientId,
      cfClientSecret: target.cfClientSecret,
      methods: ['agenthub/probe', 'agenthub/models'],
      nodeExecutable: options.nodeExecutable,
      timeoutMs: options.acpTimeoutMs,
      fetchImpl: routeOptions?.fetchImpl,
      signal,
    });

    const probe = acpRes.probe;
    const models = acpRes.models?.models ?? [];
    const reachable = Boolean(probe?.available || models.length > 0);
    const hello = probe?.available
      ? { service: 'magpie', version: probe.version ?? acpRes.initialize.serverInfo?.version ?? '1.0.0' }
      : null;
    const causeCode = !reachable ? (probe?.code || acpRes.models?.code) : undefined;
    const detail = !reachable ? (probe?.error || acpRes.models?.error || undefined) : undefined;

    return {
      status: reachable ? 200 : 502,
      body: {
        ok: reachable,
        adapterId: 'official-magpie-acp',
        baseUrl: validation.normalizedBaseUrl,
        hello,
        limit: null,
        statusline: null,
        modelsCount: models.length,
        heldKey: false,
        route: probe?.route ?? acpRes.models?.route ?? null,
        ...(!reachable
          ? {
              error: 'MAGPIE_GATEWAY_UNREACHABLE',
              ...(causeCode ? { causeCode } : {}),
              message: detail
                ? `无法连通该 Magpie 网关地址：${detail}`
                : '无法连通该 Magpie 网关地址，请检查网络或鉴权。',
            }
          : {}),
      },
    };
  }

  async function listModelsViaOfficialAcp(
    eff: MagpieEffectiveConnection,
    routeOptions?: MagpiePluginRouteOptions,
    signal?: AbortSignal,
  ): Promise<MagpiePluginTransportResponse> {
    const validation = validateMagpieEndpoint(eff.baseUrl, Boolean(eff.cfClientId || eff.cfClientSecret));
    if (!validation.ok) {
      throw new MagpieCloudError(400, validation.code, validation.message);
    }

    const acpRes = await invokeOfficialMagpieAcp({
      adapterEntryPath: resolveEntryPath(),
      baseUrl: validation.normalizedBaseUrl,
      apiKey: eff.apiKey,
      cfClientId: eff.cfClientId,
      cfClientSecret: eff.cfClientSecret,
      methods: ['agenthub/models'],
      nodeExecutable: options.nodeExecutable,
      timeoutMs: options.acpTimeoutMs,
      fetchImpl: routeOptions?.fetchImpl,
      signal,
    });

    const modelsRes = acpRes.models;
    if (modelsRes?.error && (!modelsRes.models || modelsRes.models.length === 0)) {
      const status = modelsRes.status === 401 || modelsRes.status === 403 ? modelsRes.status : 502;
      return {
        status,
        body: {
          ok: false,
          error: 'MAGPIE_GATEWAY_UNREACHABLE',
          code: 'MAGPIE_GATEWAY_UNREACHABLE',
          causeCode: modelsRes.code,
          message: modelsRes.error,
        },
      };
    }

    const mapped = mapAcpModelsToOsmat(modelsRes?.models ?? []);
    return {
      status: 200,
      body: {
        ok: true,
        adapterId: 'official-magpie-acp',
        count: mapped.length,
        models: mapped,
        route: modelsRes?.route ?? null,
      },
    };
  }

  return {
    adapterId: 'official-magpie-acp',
    getPublicConfig: () => store.getPublicConfig(),
    updateConfig: (patch) => {
      const updated = store.updateConfig(patch);
      if (!updated.enabled) abortInFlight();
      return updated;
    },
    resolveEffectiveConnection: (override) => store.resolveEffectiveConnection(override),
    modelHeaders: (endpointBase) => store.modelHeaders(endpointBase),
    invalidateDashboardCache: () => invalidateMagpieDashboardCache(store),
    abortInFlight,
    handleRoute: (req, res, reqUrl, routeOptions) => {
      const controller = new AbortController();
      activeControllers.add(controller);
      const onResClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.once('close', onResClose);
      return handleMagpiePluginRoute(req, res, reqUrl, {
        magpiePluginStore: store,
        getCurrentStore: routeOptions?.getCurrentStore,
        fetchImpl: routeOptions?.fetchImpl,
        signal: controller.signal,
        lifecycleSignal: lifecycleController.signal,
        onConfigChanged: () => {
          if (!store.getRawConfig().enabled) abortInFlight();
          routeOptions?.onConfigChanged?.();
        },
        probeTransport: (target) => probeViaOfficialAcp(target, routeOptions, controller.signal),
        modelsTransport: (connection) => listModelsViaOfficialAcp(connection, routeOptions, controller.signal),
      }).finally(() => {
        res.off('close', onResClose);
        activeControllers.delete(controller);
      });
    },
    createMcpToolRuntime: (fetchImpl) => createMagpieMcpToolRuntime(store, fetchImpl),
  };
}

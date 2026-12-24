import { createReadStream } from 'node:fs';
import { stat as fsStat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MobileScenarioId, WireStreamFn } from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, streamLiveOrSimulatedTurn } from '@osmat/harness';
import {
  getDefaultMobileCapabilities, induceSkillFromTrace,
  type InduceSkillFromTraceParams,
} from '@osmat/mobile-bridge';
import {
  classifyMagpieModel, getBuiltinModelCatalog, getDefaultPluginManifests,
  getUnconnectedAgentHubFleet, parseAndPruneDiyJsonc, simulateMagpieRoute,
} from '@osmat/plugins';
import {
  inspectAndroidEdgeBuild, inspectApkZipBuffer, inspectApkZipFile, probeConnectedAdbDevices,
  PURIFIED_ANDROID_EDGE_MODULES, type AdbCommandRunner, type AdbExecInvocation, type AndroidApkInspectorOptions,
} from './android-apk-inspector.js';
import { createAdbPhoneHandlers, parseUiAutomatorXml } from './adb-screen-executor.js';
import { stopAllBackgroundProcesses } from './bg-process-manager.js';
import { AgentHubGatewayClient } from './agenthub-client.js';
import { AgentHubRunnerSidecarManager } from './agenthub-runner-sidecar.js';
import { CrossDeviceBridge } from './cross-device-bridge.js';
import { listConnectedAdbDevicesFast } from './android-apk-inspector.js';
import { DesktopActivityTracker, createDesktopPcActivityProvider } from './desktop-activity-tracker.js';
import { DesktopNativeBridge, type DesktopNativeBridgeOptions, type DriverExecInvocation } from './desktop-bridge.js';
import { DesktopSystemTelemetryService, probeOpenUuConfigMetadata } from './desktop-system-telemetry.js';
import { StaticAssetCache } from './http-perf.js';
import { DovetPluginStore } from './dovet-plugin-store.js';
import { FcmPushService, OSMAT_FCM_CHANNEL_ID, buildSignedGoogleJwtAssertion, type FcmPushServiceOptions } from './fcm-push.js';
import { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { MagpiePluginStore } from './magpie-plugin-store.js';
import { disposeLocalMcpPool } from './mcp-client.js';
import { ensureOsmatAcpPluginInstalled, removeLocalHubRuntimeFile, writeLocalHubRuntimeFile } from './osmat-acp-plugin-bridge.js';
import { OsmatDiskPersistence, type PersistedHubSnapshot } from './persistence.js';
import { migrateLegacyRunnerConfig, resolveDefaultOsmatHomeDir, syncRunnerGatewayHint, type LegacyRunnerMigrationResult, type OsmatHomeLayout } from './osmat-home.js';
import { killProcessTreeSafe } from './process-tree.js';
import { ProductStore, type ActiveRunController, type ProductSettings, type ProductStoreOptions } from './product-store.js';
import { invalidatePreviewPromptCache } from './prompt-preview.js';
import {
  createMultiProtocolWireStreamer, createServerHostToolHandlers, executeInteractiveTerminal,
  executeSafeWebFetch, stripHtmlToCleanText, validateSafePublicUrl,
} from './production-executors.js';
import { disposeQuickJsWarmPool, executeQuickJsWasiCodemode, type QuickJsCodemodeOptions } from './quickjs-runner.js';
import { handleEmbeddedAgentHubRoute } from './routes-agenthub-v3.js';
import { handleDovetPluginRoute } from './routes-dovet-plugin.js';
import { handleMagpiePluginRoute } from './routes-magpie-plugin.js';
import { handleLiveRunBody, handleOsmatM1Route } from './routes-m1.js';
import { handleOsmatM2Route } from './routes-m2.js';
import { handleOsmatM3Route } from './routes-m3.js';
import { handleOsmatM4Route } from './routes-m4.js';
import { handleOsmatProductRoute, type OsmatProductRouteOptions } from './routes-product.js';
import { createScheduleService } from './routes-schedules.js';
import { createTeamService } from './routes-teams.js';
import { createBoardService } from './routes-board.js';
import { CollabRuntime, handleCollabRoute } from './routes-collab.js';
import { HttpPayloadError, SERVER_VERSION, enforceCookieFreeOriginSafety, handleOsmatV2Route, invalidateMagpieDiscoveryCache, isAllowedLocalOrTauriOrigin, isAllowedRequestHost, isApiTokenAuthorized, readJsonBody, sendJson } from './routes-v2.js';
import { OsmatHubStore, computeCanonicalSha256, normalizeCreateRunInput, type OsmatHubEvent, type StoredRunRecord } from './store.js';
import { RegisteredWorkspaceBrowser } from './workspace-browser.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

export { OsmatAcpServer, type AcpHistoryItem, type AcpSessionState } from './acp-server.js';
export {
  inspectAndroidEdgeBuild, inspectApkZipBuffer, inspectApkZipFile, probeConnectedAdbDevices,
  PURIFIED_ANDROID_EDGE_MODULES, type AdbCommandRunner, type AdbExecInvocation, type AndroidApkInspectorOptions,
};
export { createAdbPhoneHandlers, parseUiAutomatorXml };
export { AgentHubGatewayClient, AgentHubRunnerSidecarManager };
export { DovetPluginStore, FcmPushService, OSMAT_FCM_CHANNEL_ID, buildSignedGoogleJwtAssertion, killProcessTreeSafe, MagpiePluginStore, RegisteredWorkspaceBrowser, type FcmPushServiceOptions };
export { DesktopNativeBridge, type DesktopNativeBridgeOptions, type DriverExecInvocation };
export { DesktopSystemTelemetryService, probeOpenUuConfigMetadata };
export { connectLocalIntegration, discoverLocalIntegrations, type LocalIntegrationDiscoveryOptions } from './local-integrations.js';
export { OsmatDiskPersistence, type PersistedHubSnapshot };
export { migrateLegacyRunnerConfig, resolveDefaultOsmatHomeDir, syncRunnerGatewayHint, type LegacyRunnerMigrationResult, type OsmatHomeLayout };
export { CollabRuntime, handleCollabRoute } from './routes-collab.js';
export { ArbiterWorkspaceOps, RepoArbiter, resolveCanonicalRepoIdentity } from './repo-arbiter.js';
export { WorktreeSlotManager } from './worktree-slot-manager.js';
export { ProductStore, type ActiveRunController, type ProductSettings, type ProductStoreOptions };
export {
  createMultiProtocolWireStreamer, createServerHostToolHandlers, executeInteractiveTerminal,
  executeSafeWebFetch, stripHtmlToCleanText, validateSafePublicUrl,
};
export { executeQuickJsWasiCodemode, type QuickJsCodemodeOptions };
export { OsmatHubStore, computeCanonicalSha256, type StoredRunRecord };
export { NodeWorkspaceOperations };

export interface OsmatServerOptions {
  port?: number;
  staticDir?: string;
  dataDir?: string;
  workspaceDir?: string;
  magpieUrl?: string;
  apiToken?: string;
  winDriverBin?: string;
  agentHubRunnerBin?: string;
  agentHubRunnerPort?: number;
  agentHubHomeDir?: string;
  dovetLocalConfigPaths?: string[];
  fcmServiceAccountPath?: string;
  autoStartRunner?: boolean;
  apkSearchDir?: string;
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
  streamTurnOverride?: WireStreamFn;
  fetchImpl?: typeof fetch;
  onShutdownRequested?: () => void;
}

export interface OsmatServerHandle extends Server {
  readonly store: OsmatHubStore;
  readonly productStore: ProductStore;
  readonly workspace: NodeWorkspaceOperations;
  readonly workspaceBrowser: RegisteredWorkspaceBrowser;
  readonly collab: CollabRuntime;
  readonly desktopBridge: DesktopNativeBridge;
  readonly runnerSidecar: AgentHubRunnerSidecarManager;
  readonly fcmPush: FcmPushService;
  readonly configuredPort: number;
  readonly staticDir: string;
  start: (port?: number, host?: string) => Promise<{ port: number; url: string }>;
  shutdown: () => Promise<void>;
}

const VALID_SCENARIOS = new Set<MobileScenarioId>(['music_switch', 'course_watch', 'smart_shopping', 'termux_devops']);
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export { SERVER_VERSION };

function applyCommonHeaders(req: IncomingMessage, res: ServerResponse, boundPort?: number): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Osmat-Auth-Mode', 'cookie-free-bearer');
  res.setHeader('Vary', 'Origin');
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = (req.url ?? '/').split('?')[0] ?? '/';
  const isHealthProbe = pathname === '/v1/health' && (method === 'GET' || method === 'HEAD' || method === 'OPTIONS');
  const originTrusted = Boolean(
    origin && (isAllowedLocalOrTauriOrigin(origin, boundPort, req.headers.host) || (origin === 'null' && isHealthProbe)),
  );
  if (originTrusted) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1:4390');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Content-Encoding, Authorization, X-Osmat-Token, X-Magpie-Session, Last-Event-ID, If-None-Match, X-Dovet-Filename, X-Dovet-Room, X-Dovet-Summary, X-Dovet-Sender, X-Dovet-Sender-Name, X-Dovet-Allow-Sidecar, X-Dovet-Idempotency-Key');
  res.setHeader('Access-Control-Expose-Headers', 'x-agenthub-replay-epoch, X-Osmat-Run-Id, X-Osmat-Session-Id, ETag');
}

function writeSseFrame(res: ServerResponse, event: OsmatHubEvent): boolean {
  if (!event.sseFrame) {
    const wire = { seq: event.seq, type: event.type, timestamp: event.timestamp, data: event.data };
    event.sseFrame = `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(wire)}\n\n`;
  }
  return res.write(event.sseFrame);
}

const staticAssetCache = new StaticAssetCache();

async function serveStaticFallback(req: IncomingMessage, res: ServerResponse, pathname: string, staticRoot: string): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  const safeRel = decodeURIComponent(pathname).replace(/^\/+/, '');
  const candidate = resolve(staticRoot, safeRel || 'index.html');
  if (candidate !== staticRoot && !candidate.startsWith(`${staticRoot}${sep}`)) {
    sendJson(res, 403, { ok: false, error: 'forbidden_path' });
    return;
  }
  const isImmutable = safeRel.startsWith('assets/');
  const extCand = extname(candidate).toLowerCase();
  const mimeCand = MIME_TYPES[extCand] ?? 'application/octet-stream';
  const ccCand = extCand === '.html' ? 'no-cache' : isImmutable ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';

  // Fast path: in-memory pre-compressed LRU cache (zero disk read & zero re-compression)
  const cachedDirect = await staticAssetCache.getOrLoad(candidate, mimeCand, ccCand, isImmutable);
  if (cachedDirect) {
    staticAssetCache.serveItem(req, res, cachedDirect);
    return;
  }
  if (!extname(safeRel)) {
    const indexFile = join(staticRoot, 'index.html');
    const cachedIndex = await staticAssetCache.getOrLoad(indexFile, MIME_TYPES['.html']!, 'no-cache', false);
    if (cachedIndex) {
      staticAssetCache.serveItem(req, res, cachedIndex);
      return;
    }
  }

  let targetFile = candidate;
  let st = await fsStat(targetFile).catch(() => null);
  if ((!st || st.isDirectory()) && !extname(safeRel)) {
    targetFile = join(staticRoot, 'index.html');
    st = await fsStat(targetFile).catch(() => null);
  }
  if (!st || !st.isFile()) {
    sendJson(res, 404, { ok: false, error: 'not_found', message: 'Static asset not found. Run `npm run build` to populate apps/web/dist.' });
    return;
  }
  const ext = extname(targetFile).toLowerCase();
  const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const cacheControl = ext === '.html' ? 'no-cache' : safeRel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
    res.end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'Content-Length': String(st.size),
    ETag: etag,
    'Cache-Control': cacheControl,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(targetFile);
  stream.on('error', () => { if (!res.writableEnded) res.end(); });
  stream.pipe(res);
}

export function createOsmatServer(options: OsmatServerOptions = {}): OsmatServerHandle {
  const persistence = options.dataDir?.trim() ? new OsmatDiskPersistence(options.dataDir.trim()) : undefined;
  const store = new OsmatHubStore(persistence);
  const workspaceRoot = resolve(options.workspaceDir?.trim() || process.env.OSMAT_WORKSPACE_DIR || resolve(process.cwd(), '.osmat-workspace'));
  const workspace = new NodeWorkspaceOperations(workspaceRoot, { dataDir: options.dataDir });
  if (!options.workspaceDir) workspace.ensureSeedReadme();
  const productStore = new ProductStore({
    dataDir: options.dataDir,
    workspaceRoot: workspace.rootDir,
    magpieUrl: options.magpieUrl,
  });
  const desktopBridge = new DesktopNativeBridge({ driverBinPath: options.winDriverBin });
  const workspaceBrowser = new RegisteredWorkspaceBrowser({
    defaultWorkspaceRoot: workspace.rootDir,
    dataDir: options.dataDir,
  });
  const collab = new CollabRuntime({ dataDir: options.dataDir, workspace, workspaceBrowser });
  const magpiePluginStore = new MagpiePluginStore({
    dataDir: options.dataDir, productStore, fallbackMagpieUrl: options.magpieUrl,
  });
  const dovetPluginStore = new DovetPluginStore({
    dataDir: options.dataDir,
    localConfigPaths: options.dovetLocalConfigPaths,
  });
  const systemTelemetry = new DesktopSystemTelemetryService({
    desktopBridge,
    serverVersion: SERVER_VERSION,
  });
  const desktopActivity = new DesktopActivityTracker();
  const fcmPush = new FcmPushService({
    dataDir: options.dataDir,
    serviceAccountPath: options.fcmServiceAccountPath,
    fetchImpl: options.fetchImpl,
    pcActivityProvider: createDesktopPcActivityProvider(systemTelemetry, desktopActivity),
  });
  const runnerSidecar = new AgentHubRunnerSidecarManager({
    runnerBinPath: options.agentHubRunnerBin,
    port: options.agentHubRunnerPort,
    defaultWorkspaceRoot: workspace.rootDir,
    osmatRunnerDir: process.env.OSMAT_RUNNER_DIR?.trim() || (options.dataDir ? join(options.dataDir, 'runner') : undefined),
    agentHubHomeDir: options.agentHubHomeDir,
    fetchImpl: options.fetchImpl,
  });
  const agentHubClient = new AgentHubGatewayClient(productStore, options.fetchImpl,
    (baseUrl, authFingerprint) => (authFingerprint ? runnerSidecar.hasConfirmedBindingFor(baseUrl, authFingerprint).routes : []));
  const localRunnerDirect = new LocalOsmatRunnerDirectClient({ runnerSidecar, productStore, fetchImpl: options.fetchImpl });
  const sessionCwds = new Map<string, string>();
  const adbCrossDeviceHandlers = createServerHostToolHandlers({
    workspace,
    desktopBridge,
    sessionId: 'cross-device-adb',
    sessionCwds,
    skipAdbProbe: options.skipAdbProbe,
    adbBinPath: options.adbBinPath,
    adbRunner: options.adbRunner,
    fetchImpl: options.fetchImpl,
  });
  const VALID_MEDIA_ACTIONS = new Set(['status', 'play_pause', 'next', 'previous', 'volume_up', 'volume_down']);
  const crossDeviceBridge = new CrossDeviceBridge(
    agentHubClient,
    systemTelemetry,
    {
      isAvailable: async () => {
        if (options.skipAdbProbe) return false;
        const devs = await listConnectedAdbDevicesFast({
          skipAdbProbe: options.skipAdbProbe,
          adbBinPath: options.adbBinPath,
          adbRunner: options.adbRunner,
        }).catch(() => []);
        return devs.some((d) => d.state === 'device');
      },
      invoke: async (action, params) => {
        if (action === 'observe' && adbCrossDeviceHandlers.phoneScreenObserve) {
          const data = await adbCrossDeviceHandlers.phoneScreenObserve({
            displayId: typeof params.displayId === 'number' ? params.displayId : 0,
            includeScreenshot: params.includeScreenshot === true,
          });
          return { ok: data.ok !== false, data };
        }
        if (action === 'act' && adbCrossDeviceHandlers.phoneScreenAct) {
          const actions = Array.isArray(params.actions) ? params.actions.map(String) : [];
          const data = await adbCrossDeviceHandlers.phoneScreenAct({
            actions,
            displayId: typeof params.displayId === 'number' ? params.displayId : 0,
          });
          return { ok: data.ok !== false, data };
        }
        if (action === 'launch' && adbCrossDeviceHandlers.phoneScreenLaunch) {
          const packageName = typeof params.packageName === 'string' ? params.packageName.trim() : '';
          const data = await adbCrossDeviceHandlers.phoneScreenLaunch({
            packageName,
            displayMode: params.displayMode === 'virtual_display' ? 'virtual_display' : 'main_screen',
          });
          return { ok: data.ok !== false, data };
        }
        if (action === 'media' && adbCrossDeviceHandlers.androidMediaControl) {
          const rawCandidate =
            typeof params.mediaAction === 'string' && params.mediaAction.trim()
              ? params.mediaAction.trim()
              : typeof params.action === 'string' && params.action.trim() && params.action.trim() !== 'media'
                ? params.action.trim()
                : 'status';
          if (!VALID_MEDIA_ACTIONS.has(rawCandidate)) {
            return { ok: false, code: 'INVALID_MEDIA_ACTION', message: `Unsupported mediaAction: "${rawCandidate}".` };
          }
          const data = await adbCrossDeviceHandlers.androidMediaControl({
            action: rawCandidate as 'status' | 'play_pause' | 'next' | 'previous' | 'volume_up' | 'volume_down',
          });
          return { ok: data.ok !== false, data };
        }
        return { ok: false, code: 'UNSUPPORTED_ADB_ACTION', message: `Action "${action}" requires an online same-account Osmat Android node.` };
      },
    },
    options.dataDir ?? null,
    localRunnerDirect,
  );
  let shutdownHubFn: (() => Promise<void>) | undefined;
  const productOptions: OsmatProductRouteOptions = {
    productStore, workspace, desktopBridge, workspaceBrowser,
    collabRuntime: collab,
    magpiePluginStore,
    dovetPluginStore,
    crossDeviceBridge,
    fcmPush,
    sessionCwds,
    magpieUrl: options.magpieUrl,
    skipAdbProbe: options.skipAdbProbe,
    adbBinPath: options.adbBinPath,
    adbRunner: options.adbRunner,
    streamTurnOverride: options.streamTurnOverride,
    fetchImpl: options.fetchImpl,
    onAgentHubAccountChanged: () => {
      localRunnerDirect.invalidateAccountCaches();
      runnerSidecar.invalidateStatusCache();
    },
    ...(options.onShutdownRequested || process.env.OSMAT_HOST_SHUTDOWN_TOKEN?.trim() ? { onShutdownRequested: () => { options.onShutdownRequested?.(); if (shutdownHubFn) shutdownAndExit(shutdownHubFn); } } : {}),
  };
  const schedules = productOptions.schedules = createScheduleService(store, productOptions, options.dataDir ?? null);
  const teams = productOptions.teams = createTeamService(store, productOptions, options.dataDir ?? null);
  const board = productOptions.board = createBoardService(store, productOptions, options.dataDir ?? null);
  const m1Options = {
    workspace, desktopBridge, magpieUrl: options.magpieUrl,
    skipAdbProbe: options.skipAdbProbe,
    adbBinPath: options.adbBinPath,
    adbRunner: options.adbRunner,
    streamTurnOverride: options.streamTurnOverride,
    fetchImpl: options.fetchImpl,
  };
  const m2Options = { desktopBridge, workspace, localRunnerDirect };
  const m3Options = { apkSearchDir: options.apkSearchDir, skipAdbProbe: options.skipAdbProbe };
  const configuredPort = options.port ?? (Number(process.env.PORT) || 4390);
  const defaultStaticDir = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../web/dist');
  const staticDir = resolve(options.staticDir ?? defaultStaticDir);
  const sseCleanups = new Set<() => void>();

  const server = createServer(async (req, res) => {
    const addr = server.address();
    const activeBoundPort = typeof addr === 'object' && addr !== null ? addr.port : configuredPort;
    applyCommonHeaders(req, res, activeBoundPort);
    if (!isAllowedRequestHost(req.headers.host)) {
      sendJson(res, 403, {
        ok: false,
        error: 'forbidden_host',
        code: 'forbidden_host',
        message: 'Host header rejected (DNS rebinding protection).',
      });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (!enforceCookieFreeOriginSafety(req, res, activeBoundPort)) return;

    try {
      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad_request', message: 'Malformed request URL.' });
        return;
      }
      const { pathname } = reqUrl;

      // Short-circuit non-API paths straight to async static serving (skips 7-router waterfall).
      if (!pathname.startsWith('/v1/') && !pathname.startsWith('/v3/')) {
        await serveStaticFallback(req, res, pathname, staticDir);
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/health') {
        sendJson(res, 200, { ok: true, service: 'osmat-hub', version: SERVER_VERSION, uptimeSec: store.getUptimeSec() });
        return;
      }

      const effectiveApiToken = (options.apiToken ?? process.env.OSMAT_API_TOKEN ?? '').trim();
      if (effectiveApiToken && !isApiTokenAuthorized(req, reqUrl, effectiveApiToken)) {
        sendJson(res, 401, {
          ok: false,
          error: 'unauthorized',
          code: 'API_TOKEN_REQUIRED',
          message: 'Valid Authorization Bearer or X-Osmat-Token header is required.',
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/capabilities') {
        const diyProfile = store.getDiyProfile();
        const arm = store.getMobileArmState();
        sendJson(res, 200, {
          ok: true,
          models: getBuiltinModelCatalog(diyProfile.tierOverrides),
          plugins: getDefaultPluginManifests(diyProfile.enabledPlugins),
          mobileCapabilities: getDefaultMobileCapabilities(arm.shizukuArmed, arm.termuxPaired),
          fleet: getUnconnectedAgentHubFleet(),
          skills: store.listSkills(),
          approvals: store.listApprovals(),
          parkedRuns: store.listParkedRuns(),
          sessions: store.listSessionSummaries(),
          diyProfile: { ...diyProfile, liveApiKey: '' },
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/v1/events') {
        const afterParam = reqUrl.searchParams.get('after') ?? req.headers['last-event-id'];
        const afterSeq = typeof afterParam === 'string' ? Number.parseInt(afterParam, 10) || 0 : 0;
        res.socket?.setNoDelay(true);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`: connected after=${afterSeq}\n\n`);
        for (const past of store.getEventsAfter(afterSeq)) writeSseFrame(res, past);

        let backpressuredDrops = 0;
        const unsubscribe = store.subscribe((ev) => {
          if (res.writableEnded) return;
          const ok = writeSseFrame(res, ev);
          if (!ok && res.writableLength > 512 * 1024) {
            backpressuredDrops += 1;
            if (backpressuredDrops > 32) cleanup();
          } else {
            backpressuredDrops = 0;
          }
        });
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
        }, 15_000);
        heartbeat.unref();

        const cleanup = (): void => {
          clearInterval(heartbeat);
          unsubscribe();
          sseCleanups.delete(cleanup);
          if (!res.writableEnded) res.end();
        };
        sseCleanups.add(cleanup);
        req.on('close', cleanup);
        return;
      }

      const invalidatePromptCache = () => { productStore.promptCache.invalidateAll(); invalidatePreviewPromptCache(productStore.promptCache); };
      if (await handleMagpiePluginRoute(req, res, reqUrl, { magpiePluginStore, fetchImpl: options.fetchImpl, onConfigChanged: () => { invalidatePromptCache(); invalidateMagpieDiscoveryCache(store); } })) return;
      if (await handleCollabRoute(req, res, reqUrl, collab)) return;
      if (await handleDovetPluginRoute(req, res, reqUrl, { dovetPluginStore, workspace, workspaceBrowser, dataDir: options.dataDir, sseCleanups, fetchImpl: options.fetchImpl, onConfigChanged: invalidatePromptCache })) return;
      if (await handleEmbeddedAgentHubRoute(req, res, reqUrl, { workspaceBrowser, agentHubClient, runnerSidecar, localRunnerDirect, systemTelemetry, desktopActivity, crossDeviceBridge, productStore, store, magpieUrl: options.magpieUrl, fetchImpl: options.fetchImpl })) return;
      if (await handleOsmatProductRoute(req, res, reqUrl, store, productOptions)) return;
      if (await handleOsmatM4Route(req, res, reqUrl, store, { workspaceRoot: workspace.rootDir })) return;
      if (await handleOsmatM3Route(req, res, reqUrl, store, m3Options)) return;
      if (await handleOsmatM2Route(req, res, reqUrl, store, m2Options)) return;
      if (await handleOsmatM1Route(req, res, reqUrl, store, m1Options)) return;
      if (await handleOsmatV2Route(req, res, reqUrl, store, { magpieUrl: options.magpieUrl, workspace, productStore, fetchImpl: options.fetchImpl })) return;

      if (req.method === 'GET' && pathname === '/v1/runs') {
        sendJson(res, 200, { ok: true, runs: store.listRuns(), sessions: store.listSessionSummaries() });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/runs') {
        const body = await readJsonBody(req);
        if (body.liveToolLoop === true) {
          await handleLiveRunBody(res, body, store, m1Options);
          return;
        }
        const diy = store.getDiyProfile();
        const catalog = getBuiltinModelCatalog(diy.tierOverrides);
        const input = normalizeCreateRunInput(body, catalog[0]?.id ?? 'anthropic/claude-opus-4-6');
        if (!input) {
          sendJson(res, 400, { ok: false, error: 'invalid_request', message: 'prompt is required.' });
          return;
        }

        const idem = store.checkRunIdempotency(input.clientId, input.clientRunId, input.semanticPayload);
        if (idem.kind === 'conflict') {
          sendJson(res, 409, {
            ok: false,
            error: 'state_conflict',
            code: 'state_conflict',
            message: 'Idempotency conflict: clientRunId already exists with a different SHA-256 payload.',
            runId: idem.record.runId,
            expectedSha256: idem.expectedSha256,
            actualSha256: idem.actualSha256,
          });
          return;
        }
        if (idem.kind === 'replay') {
          sendJson(res, 200, { ok: true, idempotentReplay: true, ...idem.record, run: idem.record }, { 'X-Osmat-Idempotent-Replay': 'true' });
          return;
        }

        const model =
          catalog.find((m) => m.id === input.requestedModelId) ??
          classifyMagpieModel({ id: input.requestedModelId }, diy.tierOverrides[input.requestedModelId]);
        const baseProfile = analyzeTaskPrompt(input.prompt, input.targetSurface);
        const taskProfile = input.hasVisualInput ? { ...baseProfile, hasVisualInput: true } : baseProfile;
        const effectiveDiy = input.executionPlane ? { ...diy, defaultExecutionPlane: input.executionPlane } : diy;
        const decision = routeTaskAndModel(model, taskProfile, effectiveDiy, input.harnessMode);
        const magpieRoute = simulateMagpieRoute(input.sessionId, model);
        const runId = store.createRunId();
        const now = new Date().toISOString();

        const turnResult = await streamLiveOrSimulatedTurn({
          prompt: input.prompt,
          model,
          decision,
          diy: effectiveDiy,
          onEntry: (entry) => store.publishEvent('run.entry', { runId, entry }),
        });

        const stored = store.saveRun({
          runId,
          sessionId: input.sessionId,
          clientId: input.clientId,
          clientRunId: input.clientRunId,
          payloadSha256: idem.payloadSha256,
          status: turnResult.ok ? 'completed' : 'failed',
          createdAt: now,
          updatedAt: new Date().toISOString(),
          prompt: input.prompt,
          modelId: model.id,
          taskProfile,
          decision,
          magpieRoute,
          entries: turnResult.entries,
        });

        sendJson(
          res,
          turnResult.ok ? 200 : 503,
          {
            ok: turnResult.ok,
            idempotentReplay: false,
            usedLiveApi: turnResult.usedLiveApi,
            ...(turnResult.error ? { error: turnResult.error } : {}),
            ...stored,
            run: stored,
          },
          { 'X-Osmat-Idempotent-Replay': 'false' },
        );
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/v1/runs/')) {
        const runId = decodeURIComponent(pathname.slice('/v1/runs/'.length));
        const record = store.getRun(runId);
        if (!record) {
          sendJson(res, 404, { ok: false, error: 'not_found', message: `Run ${runId} not found.` });
          return;
        }
        sendJson(res, 200, { ok: true, ...record, run: record });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/mobile/simulate') {
        sendJson(res, 501, {
          ok: false,
          error: 'NOT_IMPLEMENTED',
          code: 'MOBILE_SIMULATION_RETIRED',
          message: 'Offline mobile scenario simulation has been removed. Use real Shizuku/ADB execution or see TODO.md #5.',
          todoRef: 'TODO.md#5',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/mobile/induce') {
        const body = (await readJsonBody(req)) as Partial<InduceSkillFromTraceParams>;
        if (!body.scenarioId || !VALID_SCENARIOS.has(body.scenarioId) || !Array.isArray(body.rawEvents)) {
          sendJson(res, 400, { ok: false, error: 'invalid_trace', message: 'Invalid trace induction payload.' });
          return;
        }
        const skill = induceSkillFromTrace({
          scenarioId: body.scenarioId,
          name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Induced Fast-Path Skill',
          targetPackage: typeof body.targetPackage === 'string' && body.targetPackage.trim() ? body.targetPackage.trim() : 'dev.tanner.osmat.target',
          recordedWidth: Number(body.recordedWidth) || 720,
          recordedHeight: Number(body.recordedHeight) || 1280,
          rawEvents: body.rawEvents,
        });
        store.saveInducedSkill(skill);
        sendJson(res, 200, { ok: true, skill });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/diy/validate') {
        const body = await readJsonBody(req);
        const rawJsonc = typeof body.rawJsonc === 'string' ? body.rawJsonc : typeof body.jsonc === 'string' ? body.jsonc : '';
        const parsed = parseAndPruneDiyJsonc(rawJsonc, store.getDiyProfile());
        if (body.apply === true) store.setDiyProfile(parsed.profile);
        sendJson(res, 200, {
          ok: true,
          valid: parsed.diagnostics.length === 0,
          profile: { ...parsed.profile, liveApiKey: '' },
          diagnostics: parsed.diagnostics,
        });
        return;
      }

      if (pathname.startsWith('/v1/') || pathname.startsWith('/v3/')) {
        sendJson(res, 404, { ok: false, error: 'not_found', message: `Unknown API route ${pathname}` });
        return;
      }
      await serveStaticFallback(req, res, pathname, staticDir);
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HttpPayloadError) {
        sendJson(res, err.statusCode, { ok: false, error: err.errorCode, message: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : 'Internal server error';
      const isBadBody = err instanceof URIError || message.includes('JSON') || message.includes('1 MiB');
      sendJson(res, isBadBody ? 400 : 500, { ok: false, error: isBadBody ? 'bad_request' : 'internal_error', message });
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 0;

  server.on('close', () => {
    for (const cleanup of [...sseCleanups]) cleanup();
  });

  let stopRemoteControlAnnounce: (() => void) | null = null;
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      stopRemoteControlAnnounce?.();
      stopRemoteControlAnnounce = null;
      schedules.dispose(); teams.dispose(); board.dispose(); productStore.abortAllActiveRuns();
      removeLocalHubRuntimeFile(options.dataDir);
      for (const cleanup of [...sseCleanups]) cleanup();
      server.closeAllConnections?.();
      let closeErr: unknown = null;
      try {
        if (server.listening) {
          await new Promise<void>((resolveStop, rejectStop) => {
            server.close((err) => (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? rejectStop(err) : resolveStop()));
          });
        }
      } catch (err) {
        closeErr = err;
      } finally {
        productStore.abortAllActiveRuns();
        const cleanupResults = await Promise.allSettled([runnerSidecar.shutdown(), stopAllBackgroundProcesses()]);
        await Promise.all([store.flush(), productStore.flush()]);
        productStore.close();
        collab.close(); disposeQuickJsWarmPool(); disposeLocalMcpPool();
        if (closeErr) throw closeErr;
        for (const result of cleanupResults) if (result.status === 'rejected') throw result.reason;
      }
    })();
    return shutdownPromise;
  };
  shutdownHubFn = shutdown;

  return Object.assign(server, {
    store,
    productStore,
    workspace,
    workspaceBrowser,
    collab,
    desktopBridge,
    runnerSidecar,
    dovetPluginStore,
    fcmPush,
    configuredPort,
    staticDir,
    start: (port = configuredPort, host = '127.0.0.1') =>
      new Promise<{ port: number; url: string }>((resolveStart, rejectStart) => {
        server.once('error', rejectStart);
        server.listen(port, host, () => {
          server.removeListener('error', rejectStart);
          const addr = server.address() as AddressInfo | null;
          const boundPort = addr?.port ?? port;
          const boundUrl = `http://${host}:${boundPort}`;
          const hubToken = (options.apiToken ?? process.env.OSMAT_API_TOKEN ?? '').trim();
          writeLocalHubRuntimeFile(options.dataDir, { url: boundUrl, pid: process.pid, version: SERVER_VERSION, token: hubToken || undefined });
          if (!process.env.VITEST && process.env.OSMAT_DISABLE_ACP_PLUGIN_SYNC !== '1') {
            ensureOsmatAcpPluginInstalled({ version: SERVER_VERSION, dataDir: options.dataDir });
          }
          const shouldAutoStart =
            options.autoStartRunner === true ||
            (options.autoStartRunner !== false && process.env.OSMAT_AUTO_START_RUNNER === '1');
          if (shouldAutoStart) {
            void runnerSidecar.autoStartIfAvailable(workspace.rootDir).catch(() => { /* best effort */ });
          }
          if (!process.env.VITEST) {
            stopRemoteControlAnnounce = crossDeviceBridge.startPeriodicRemoteControlAnnounce(async () => (await runnerSidecar.getStatus()).deviceId);
          }
          schedules.start(); teams.start(); board.start();
          resolveStart({ port: boundPort, url: boundUrl });
        });
      }),
    shutdown,
  });
}

function shutdownAndExit(shutdown: () => Promise<void>): void {
  void shutdown().then(() => {
    if (isMainModule) process.exit(0);
  }, (err) => {
    console.error('[osmat-hub] Shutdown failed', err);
    if (isMainModule) process.exit(1);
  });
}

const isMainModule =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const dataDir = process.env.OSMAT_DATA_DIR?.trim() || resolveDefaultOsmatHomeDir();
  const magpieUrl = process.env.OSMAT_MAGPIE_URL?.trim() || process.env.MAGPIE_BASE_URL?.trim() || process.env.MAGPIE_URL?.trim() || undefined;
  const staticDir = process.env.OSMAT_STATIC_DIR?.trim() || undefined;
  const apiToken = process.env.OSMAT_API_TOKEN?.trim() || undefined;
  const host = process.env.HOST || '127.0.0.1';
  const isRemoteBind = host !== '127.0.0.1' && host !== 'localhost' && host !== '::1';
  const hasAllowedHosts = Boolean(process.env.OSMAT_ALLOWED_HOSTS?.trim());
  if ((isRemoteBind || hasAllowedHosts) && !apiToken) {
    if (isRemoteBind && process.env.OSMAT_REQUIRE_AUTH === '1') {
      process.stderr.write('[osmat-hub] FATAL: OSMAT_API_TOKEN is required when OSMAT_REQUIRE_AUTH=1 on non-loopback HOST bindings.\n');
      process.exit(1);
    }
    process.stderr.write('[osmat-hub] WARNING: Remote bind or OSMAT_ALLOWED_HOSTS enabled without OSMAT_API_TOKEN; ensure upstream reverse proxy enforces auth.\n');
  }
  const hub = createOsmatServer({ dataDir, magpieUrl, staticDir, apiToken });
  hub.start(hub.configuredPort, host).then(({ url }) => {
    process.stdout.write(`[osmat-hub] Self-hosted hub listening on ${url} (dataDir=${dataDir}, auth=${apiToken ? 'token' : 'origin-only'})\n`);
  });
  const stop = (): void => {
    shutdownAndExit(hub.shutdown);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

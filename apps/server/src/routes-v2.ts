import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  CodemodePresetId,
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
  sliceTranscriptWithGap,
} from '@osmat/harness';
import {
  evaluateWindowsDesktopAction,
  runAndroidSurvivalDoctor,
  scrubSkillForSharing,
} from '@osmat/mobile-bridge';
import { evaluateKibitzerMemoryNudge } from '@osmat/plugins';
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
import {
  discoverMagpieModelsReadOnly,
  invalidateMagpieDiscoveryCache,
  isMaskedApiKeyPlaceholder,
  resolveEffectiveUpstreamBase,
  type MagpieDiscoveryOutcome,
} from './magpie-model-discovery.js';
import {
  isFallbackMagpieAllowed,
  resolveFallbackMagpieUrl,
  resolveGatewayAdapter,
} from './gateway-adapter-resolver.js';
import type { MagpiePluginAdapter } from './magpie-plugin-adapter.js';
import type { MagpiePluginLifecycleHost } from './magpie-plugin-lifecycle.js';
import { SERVER_VERSION } from './server-version.js';
import type { OsmatHubStore } from './store.js';

export {
  HttpPayloadError,
  SERVER_VERSION,
  discoverMagpieModelsReadOnly,
  enforceCookieFreeOriginSafety,
  hasSameUrlOrigin,
  invalidateMagpieDiscoveryCache,
  isAllowedLocalOrTauriOrigin,
  isAllowedRequestHost,
  isApiTokenAuthorized,
  isMaskedApiKeyPlaceholder,
  readJsonBody,
  resolveEffectiveUpstreamBase,
  sendJson,
  type MagpieDiscoveryOutcome,
};

export interface OsmatV2RouteOptions {
  magpieUrl?: string;
  workspace?: WorkspaceOperations;
  productStore?: { getSettings: () => { upstreamBaseUrl: string; upstreamApiKey: string } };
  magpiePlugin?: MagpiePluginAdapter;
  magpieLifecycle?: MagpiePluginLifecycleHost;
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
    const allowFallbackMagpie = isFallbackMagpieAllowed(options?.magpieLifecycle, options?.magpieUrl);
    const effectiveUrl = saved?.upstreamBaseUrl?.trim() || resolveFallbackMagpieUrl(options?.magpieLifecycle, options?.magpieUrl);
    const allowCache = reqUrl.searchParams.get('cached') === '1';
    const gatewayAdapter = resolveGatewayAdapter(options?.magpiePlugin, effectiveUrl, options?.magpieLifecycle);
    const discovery = await discoverMagpieModelsReadOnly(store, effectiveUrl, saved?.upstreamApiKey, options?.fetchImpl, {
      useCache: allowCache,
      skipEnvFallback: !allowFallbackMagpie,
      gatewayAdapter,
    });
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
    const abortController = new AbortController();
    const abortRequest = (): void => {
      if (!abortController.signal.aborted) {
        abortController.abort(new Error('HTTP client disconnected'));
      }
    };
    const onResClose = (): void => {
      if (!res.writableEnded) abortRequest();
    };
    res.on('close', onResClose);
    req.on('aborted', abortRequest);
    if (res.destroyed && !res.writableEnded) abortRequest();
    let execution: Awaited<ReturnType<typeof executeQuickJsWasiCodemode>>;
    try {
      execution = await executeQuickJsWasiCodemode(body.code, {
        maxToolCalls,
        timeoutMs,
        simulateCrashReplay,
        workspace: options?.workspace,
        signal: abortController.signal,
      });
    } finally {
      res.off('close', onResClose);
      req.off('aborted', abortRequest);
    }
    if (res.writableEnded || res.destroyed || abortController.signal.aborted) {
      return true;
    }
    store.publishEvent('codemode.custom_executed', {
      ok: execution.ok,
      engine: execution.engine,
      journalEntries: execution.journal.length,
    });
    const publicExecution = { ...execution };
    delete publicExecution.checkpoints;
    sendJson(res, 200, { ...publicExecution, result: publicExecution });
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
    let ttlMs: number | undefined;
    if (body.ttlMs !== undefined) {
      if (typeof body.ttlMs !== 'number' || !Number.isFinite(body.ttlMs) || body.ttlMs <= 0) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_ttl',
          message: 'ttlMs must be a positive finite number.',
        });
        return true;
      }
      ttlMs = body.ttlMs;
    }

    const ticket = parkRunOnSignal({
      runId,
      sessionId,
      reason: rawReason as ParkedRunTicket['reason'],
      checkpointStep,
      replaySafety,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    });
    const existingTicket = store.getParkedRun(ticket.parkId);
    if (existingTicket && existingTicket.status !== 'parked') {
      sendJson(res, 409, {
        ok: false,
        error: 'park_already_terminal',
        message: `Parked ticket ${existingTicket.parkId} is already ${existingTicket.status} and cannot be re-parked.`,
      });
      return true;
    }
    if (existingRun && (existingRun.status === 'completed' || existingRun.status === 'failed')) {
      sendJson(res, 409, {
        ok: false,
        error: 'run_already_terminal',
        message: `Run ${runId} is already ${existingRun.status} and cannot be parked.`,
      });
      return true;
    }
    if (existingTicket) {
      const sameParams =
        existingTicket.sessionId === ticket.sessionId &&
        existingTicket.reason === ticket.reason &&
        existingTicket.checkpointStep === ticket.checkpointStep &&
        existingTicket.replaySafety === ticket.replaySafety;
      if (!sameParams) {
        sendJson(res, 409, {
          ok: false,
          error: 'park_conflict',
          message: `Parked ticket ${existingTicket.parkId} already exists with different parameters.`,
        });
        return true;
      }
      sendJson(res, 200, { ok: true, idempotentReplay: true, ...existingTicket, ticket: existingTicket });
      return true;
    }
    store.saveParkedRun(ticket);
    sendJson(res, 200, { ok: true, ...ticket, ticket });
    return true;
  }

  const signalMatch = req.method === 'POST' ? /^\/v1\/parks\/([^/]+)\/signal$/.exec(pathname) : null;
  if (signalMatch) {
    const parkId = decodeURIComponent(signalMatch[1]!);
    const body = await readJsonBody(req);
    const wakeSignalKey = typeof body.wakeSignalKey === 'string' ? body.wakeSignalKey : '';
    const rawPayload =
      typeof body.signalPayload === 'string'
        ? body.signalPayload
        : typeof body.signal === 'string'
          ? body.signal
          : typeof body.payload === 'string'
            ? body.payload
            : '';

    const outcome = store.signalParkedRun(parkId, wakeSignalKey, rawPayload);
    if (!outcome.ok) {
      sendJson(res, outcome.statusCode, {
        ok: false,
        error: outcome.error,
        message: outcome.message,
      });
      return true;
    }
    sendJson(res, 200, { ok: true, ...outcome.ticket, ticket: outcome.ticket });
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

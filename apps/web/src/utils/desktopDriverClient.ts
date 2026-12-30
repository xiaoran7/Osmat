/**
 * Osmat v2.1.1 Desktop Telemetry & Live Driver Client (Zero Hardcoded Simulation Data).
 * Resolves strictly from real Tauri v2 IPC (`window.__TAURI_INTERNALS__.invoke`) or live `/v1/desktop/*` HTTP routes.
 * Author: Tanner
 */
import type {
  DesktopHostDoctorReport,
  DesktopPrintWindowResult,
  DesktopUiaInspectionResult,
  FloorJobVerificationResult,
  LiveDesktopWindowInfo,
} from '@osmat/protocol';
import { fetchWithAndroidLoopbackAuth, LOCAL_HUB_ORIGIN, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatLocale } from '../i18n/messages';
import { createBoundedAbort, raceWithAbortSignal } from './boundedAbort';
import { invokeTauriCommand, isTauriDesktopHost } from './tauriHostBridge';

export type DesktopTelemetrySource = 'tauri-ipc' | 'http-hub' | 'disconnected';

export function describeWindowGateBadge(win: LiveDesktopWindowInfo, locale: OsmatLocale = 'zh'): {
  label: string;
  pillClass: string;
} {
  const isEn = locale === 'en';
  if (win.inSelfSet) return { label: isEn ? 'Current workspace protected' : '当前工作台受保护', pillClass: 'pill-muted' };
  if (win.isProtectedBlacklisted || win.normalizedClass === 'ProtectedVaultWindow') {
    return { label: isEn ? 'Vault protected (skipped)' : '密码库保护跳过', pillClass: 'pill-danger' };
  }
  if (!win.gateAllowed) return { label: win.blockedReason ?? (isEn ? 'System protected window' : '系统保护窗口'), pillClass: 'pill-muted' };
  if (win.selectedRoute === 'L0_CDP_DOM_Ref') return { label: isEn ? 'Direct browser link' : '浏览器直连', pillClass: 'pill-ok' };
  if (win.selectedRoute === 'L1_UIA_InvokePattern_PrintWindow') {
    return { label: isEn ? 'Non-intrusive read' : '可免打扰读取', pillClass: 'pill-ok' };
  }
  return { label: isEn ? 'Safe collaboration' : '可安全协同', pillClass: 'pill-gold' };
}

export function formatDesktopSourceLabel(source: DesktopTelemetrySource, locale: OsmatLocale = 'zh'): string {
  const isEn = locale === 'en';
  if (source === 'tauri-ipc') return isEn ? 'Desktop client direct' : '桌面客户端直连';
  if (source === 'http-hub') return isEn ? 'Local hub connected' : '本机服务已连接';
  return isEn ? 'Desktop driver disconnected' : '未连接桌面驱动';
}

export interface DesktopSnapshotBundle {
  source: DesktopTelemetrySource;
  hostStatus: DesktopHostDoctorReport | null;
  windows: LiveDesktopWindowInfo[];
  windowsOk: boolean;
  windowsError?: string;
  aborted?: boolean;
  error?: string;
}

interface ControlProbe {
  ok: boolean;
  aborted?: boolean;
  error?: string;
  desktop?: { ok: boolean; error?: string };
  browser?: { ok: boolean; error?: string };
  session?: { state: string; shared?: boolean; tools?: string[] };
}

export async function probeDesktopControl(
  target?: { runnerId: string; hubSessionId: string } | null,
  locale: OsmatLocale = 'zh',
  signal?: AbortSignal,
): Promise<ControlProbe> {
  if (signal?.aborted) {
    return { ok: false, aborted: true };
  }
  const base = isTauriDesktopHost() ? LOCAL_HUB_ORIGIN : '';
  const query = target ? '?' + new URLSearchParams({ runnerId: target.runnerId, hubSessionId: target.hubSessionId }) : '';
  const { data: report, aborted } = await fetchDesktopJson(
    base + '/v1/desktop/control-status' + query,
    { method: 'POST', ...(signal ? { signal } : {}) },
    22_000,
    locale,
  );
  if (aborted || signal?.aborted) {
    return { ok: false, aborted: true };
  }
  if (report && !Array.isArray(report) && typeof report.ok === 'boolean') {
    return { ...report, ok: report.ok };
  }
  return {
    ok: false,
    error: locale === 'en' ? 'Unable to reach local control service. Please retry.' : '无法连接本机控制组件，请重试。',
  };
}

type TauriCandidateOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; error: string }
  | { kind: 'aborted' }
  | { kind: 'unavailable' };

interface TauriCandidateOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  locale?: OsmatLocale;
}

const DEFAULT_TAURI_IPC_TIMEOUT_MS = 2_400;

function getDriverClientMessages(locale: OsmatLocale = 'zh') {
  if (locale === 'en') {
    return {
      cancelled: 'Request cancelled',
      timeout: 'Request timed out. Verify the local desktop service is running.',
      invalidJson: 'Failed to parse JSON response',
      nonJson: 'Invalid response format (non-JSON)',
      connectFailed: 'Unable to connect to the local desktop service.',
      windowListFailed: 'Failed to fetch desktop window list.',
      windowListUnavailable: 'Unable to fetch desktop window list.',
      tauriCommandFailed: (cmd: string) => `Tauri command ${cmd} failed.`,
    };
  }
  return {
    cancelled: '请求已取消',
    timeout: '请求超时，请确认本机桌面服务正在运行。',
    invalidJson: '响应 JSON 解析失败',
    nonJson: '响应格式无效（非 JSON）',
    connectFailed: '无法连接本机桌面服务。',
    windowListFailed: '桌面窗口列表获取失败。',
    windowListUnavailable: '无法获取桌面窗口列表。',
    tauriCommandFailed: (cmd: string) => `Tauri 命令 ${cmd} 执行失败。`,
  };
}

function formatUnknownError(err: unknown): string | undefined {
  if (typeof err === 'string') return asNonEmptyString(err);
  if (err instanceof Error) return asNonEmptyString(err.message);
  if (err && typeof err === 'object') {
    const bag = err as Record<string, unknown>;
    return asNonEmptyString(bag.error) ?? asNonEmptyString(bag.message);
  }
  return undefined;
}

function isTauriCommandMissingError(message: string | undefined): boolean {
  if (!message) return false;
  return /\bcommand\b.*\bnot found\b|\bunknown command\b/i.test(message);
}

async function tryTauriCandidatesDetailed<T>(
  commands: readonly string[],
  args?: Record<string, unknown>,
  options?: TauriCandidateOptions,
): Promise<TauriCandidateOutcome<T>> {
  if (!isTauriDesktopHost()) return { kind: 'unavailable' };
  if (options?.signal?.aborted) return { kind: 'aborted' };
  const bound = createBoundedAbort(options?.timeoutMs ?? DEFAULT_TAURI_IPC_TIMEOUT_MS, options?.signal);
  const copy = getDriverClientMessages(options?.locale);
  try {
    for (const cmd of commands) {
      if (bound.isCallerAborted()) return { kind: 'aborted' };
      if (bound.isTimedOut() || bound.signal.aborted) {
        return { kind: 'error', error: copy.timeout };
      }
      try {
        const res = await raceWithAbortSignal(invokeTauriCommand<T>(cmd, args), bound.signal);
        if (bound.isCallerAborted()) return { kind: 'aborted' };
        if (res !== undefined && res !== null) return { kind: 'ok', value: res };
      } catch (err) {
        if (bound.isCallerAborted()) return { kind: 'aborted' };
        if (bound.isTimedOut() || bound.signal.aborted) {
          return { kind: 'error', error: copy.timeout };
        }
        const msg = formatUnknownError(err);
        if (isTauriCommandMissingError(msg)) {
          continue;
        }
        return { kind: 'error', error: msg ?? copy.tauriCommandFailed(cmd) };
      }
    }
    return { kind: 'unavailable' };
  } finally {
    bound.cleanup();
  }
}

async function tryTauriCandidates<T>(
  commands: readonly string[],
  args?: Record<string, unknown>,
  options?: TauriCandidateOptions,
): Promise<T | null> {
  if (!isTauriDesktopHost()) return null;
  if (options?.signal?.aborted) return null;
  const bound = createBoundedAbort(options?.timeoutMs ?? DEFAULT_TAURI_IPC_TIMEOUT_MS, options?.signal);
  try {
    for (const cmd of commands) {
      if (bound.isCallerAborted() || bound.isTimedOut() || bound.signal.aborted) {
        return null;
      }
      try {
        const res = await raceWithAbortSignal(invokeTauriCommand<T>(cmd, args), bound.signal);
        if (bound.isCallerAborted()) return null;
        if (res !== undefined && res !== null) return res;
      } catch {
        if (bound.isCallerAborted() || bound.isTimedOut() || bound.signal.aborted) {
          return null;
        }
        // Try next command candidate
      }
    }
    return null;
  } finally {
    bound.cleanup();
  }
}

interface DesktopJsonResponse {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | unknown[] | null;
  aborted?: boolean;
  error?: string;
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function extractDesktopError(data: unknown, fallback: string): string {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const bag = data as Record<string, unknown>;
    const nested = bag.result ?? bag.inspection ?? bag.capture ?? bag.verification;
    const sources = nested && typeof nested === 'object' && !Array.isArray(nested)
      ? [bag, nested as Record<string, unknown>]
      : [bag];
    for (const src of sources) {
      const err = asNonEmptyString(src.error);
      const msg = asNonEmptyString(src.message);
      const detail = asNonEmptyString(src.detail);
      if (err && msg && err !== msg) return `${err}: ${msg}`;
      if (err) return err;
      if (detail) return detail;
      if (msg) return msg;
    }
  }
  return fallback;
}

async function fetchDesktopJson(
  path: string,
  init?: RequestInit,
  timeoutMs = 2_400,
  locale: OsmatLocale = 'zh',
): Promise<DesktopJsonResponse> {
  const copy = getDriverClientMessages(locale);
  const callerSignal = init?.signal ?? undefined;
  if (callerSignal?.aborted) {
    return { ok: false, status: 0, data: null, aborted: true, error: copy.cancelled };
  }
  const url = resolveHubApiUrl(path);
  const bound = createBoundedAbort(timeoutMs, callerSignal);
  try {
    const res = await fetchWithAndroidLoopbackAuth(url, { ...init, signal: bound.signal });
    const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
    let data: Record<string, unknown> | unknown[] | null = null;
    if (ctype.includes('application/json')) {
      try {
        data = (await raceWithAbortSignal(res.json(), bound.signal)) as Record<string, unknown> | unknown[];
      } catch (jsonErr) {
        if (bound.isCallerAborted() || bound.isTimedOut() || bound.signal.aborted) {
          throw jsonErr;
        }
        return { ok: false, status: res.status, data: null, error: res.ok ? copy.invalidJson : `HTTP ${res.status}` };
      }
    }
    if (bound.isCallerAborted() || bound.isTimedOut() || bound.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (res.ok && data !== null) {
      return { ok: true, status: res.status, data };
    }
    return {
      ok: false,
      status: res.status,
      data,
      error: !res.ok ? `HTTP ${res.status}` : copy.nonJson,
    };
  } catch (err) {
    if (bound.isCallerAborted()) {
      return { ok: false, status: 0, data: null, aborted: true, error: copy.cancelled };
    }
    const isTimeoutAbort = bound.isTimedOut() || bound.signal.aborted || (err instanceof Error && err.name === 'AbortError');
    const error = isTimeoutAbort
      ? copy.timeout
      : (err instanceof Error && err.message ? err.message : copy.connectFailed);
    return { ok: false, status: 0, data: null, error };
  } finally {
    bound.cleanup();
  }
}

function unwrapHostStatus(raw: unknown): DesktopHostDoctorReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const bag = raw as Record<string, unknown>;
  const candidate = (bag.hostStatus ?? bag.report ?? bag.doctor ?? bag.status ?? bag) as Partial<DesktopHostDoctorReport>;
  if (typeof candidate.dpiAwareness === 'string' && Array.isArray(candidate.selfSetPids)) {
    return candidate as DesktopHostDoctorReport;
  }
  return null;
}

interface ParsedWindowsResult {
  ok: boolean;
  windows: LiveDesktopWindowInfo[];
  error?: string;
}

function unwrapWindowsResult(
  raw: unknown,
  httpOk = true,
  fallbackError?: string,
  locale: OsmatLocale = 'zh',
): ParsedWindowsResult | null {
  const copy = getDriverClientMessages(locale);
  if (Array.isArray(raw)) {
    return httpOk
      ? { ok: true, windows: raw as LiveDesktopWindowInfo[] }
      : { ok: false, windows: [], error: fallbackError ?? copy.windowListFailed };
  }
  if (!raw || typeof raw !== 'object') return null;
  const bag = raw as Record<string, unknown>;
  const list = bag.windows ?? bag.items ?? bag.data;
  const hasList = Array.isArray(list);
  const rawError = asNonEmptyString(bag.error) ?? asNonEmptyString(bag.detail) ?? asNonEmptyString(bag.message);
  const explicitFailed = bag.ok === false || !httpOk;
  if (explicitFailed) {
    if (!hasList && !rawError && bag.ok !== false) return null;
    return {
      ok: false,
      windows: [],
      error: extractDesktopError(bag, fallbackError ?? copy.windowListFailed),
    };
  }
  if (hasList) {
    return {
      ok: true,
      windows: list as LiveDesktopWindowInfo[],
    };
  }
  if (rawError) {
    return {
      ok: false,
      windows: [],
      error: extractDesktopError(bag, fallbackError ?? rawError),
    };
  }
  return null;
}

export async function fetchDesktopSnapshot(
  signal?: AbortSignal,
  locale: OsmatLocale = 'zh',
): Promise<DesktopSnapshotBundle> {
  const copy = getDriverClientMessages(locale);
  if (signal?.aborted) {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: copy.cancelled };
  }
  const ipcHost = unwrapHostStatus(
    await tryTauriCandidates(['osmat_desktop_host_status', 'osmat_host_doctor'], undefined, { signal }),
  );
  if (signal?.aborted) {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: copy.cancelled };
  }
  const ipcWinsOutcome = await tryTauriCandidatesDetailed<unknown>(
    ['osmat_desktop_windows', 'osmat_list_windows'],
    undefined,
    { signal, locale },
  );
  if (signal?.aborted || ipcWinsOutcome.kind === 'aborted') {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: copy.cancelled };
  }
  const ipcWins: ParsedWindowsResult | null =
    ipcWinsOutcome.kind === 'ok'
      ? unwrapWindowsResult(ipcWinsOutcome.value, true, undefined, locale)
      : ipcWinsOutcome.kind === 'error'
        ? { ok: false, windows: [], error: ipcWinsOutcome.error }
        : null;
  if (ipcHost && ipcWins) {
    return {
      source: 'tauri-ipc',
      hostStatus: ipcHost,
      windows: ipcWins.ok ? ipcWins.windows : [],
      windowsOk: ipcWins.ok,
      ...(ipcWins.error ? { windowsError: ipcWins.error } : {}),
    };
  }

  const reqInit = signal ? { signal } : undefined;
  const [httpHostRes, httpWinsRes] = await Promise.all([
    ipcHost ? Promise.resolve(null) : fetchDesktopJson('/v1/desktop/host-status', reqInit, undefined, locale),
    ipcWins ? Promise.resolve(null) : fetchDesktopJson('/v1/desktop/windows', reqInit, undefined, locale),
  ]);
  if (signal?.aborted || httpHostRes?.aborted || httpWinsRes?.aborted) {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: copy.cancelled };
  }
  const httpHost = httpHostRes ? unwrapHostStatus(httpHostRes.data) : null;
  const httpWins = httpWinsRes
    ? unwrapWindowsResult(httpWinsRes.data, httpWinsRes.ok, httpWinsRes.error, locale)
    : null;
  const resolvedHost = ipcHost ?? httpHost;
  const resolvedWins = ipcWins ?? httpWins;

  if (resolvedHost || resolvedWins) {
    const windowsOk = resolvedWins ? resolvedWins.ok : false;
    const windowsError = resolvedWins
      ? resolvedWins.error
      : (httpWinsRes?.error ?? copy.windowListUnavailable);
    return {
      source: isTauriDesktopHost() ? 'tauri-ipc' : 'http-hub',
      hostStatus: resolvedHost,
      windows: windowsOk && resolvedWins ? resolvedWins.windows : [],
      windowsOk,
      ...(!windowsOk && windowsError ? { windowsError } : {}),
    };
  }

  return {
    source: 'disconnected',
    hostStatus: null,
    windows: [],
    windowsOk: false,
    ...(httpWinsRes?.error ? { windowsError: httpWinsRes.error } : {}),
    ...(httpHostRes?.error || httpWinsRes?.error ? { error: httpHostRes?.error ?? httpWinsRes?.error } : {}),
  };
}

export async function verifyDesktopFloorJob(
  signal?: AbortSignal,
  locale: OsmatLocale = 'zh',
): Promise<{
  source: DesktopTelemetrySource;
  result: FloorJobVerificationResult;
}> {
  const copy = getDriverClientMessages(locale);
  if (!signal?.aborted) {
    const ipc = await tryTauriCandidates<FloorJobVerificationResult>(
      ['osmat_verify_floor_job', 'osmat_floor_job_verify'],
      undefined,
      { signal, timeoutMs: 4_000 },
    );
    if (ipc && typeof ipc.survivingProcessesAfterClose === 'number') {
      return { source: 'tauri-ipc', result: ipc };
    }
  }
  if (signal?.aborted) {
    return {
      source: 'disconnected',
      result: {
        ok: false,
        jobKillOnCloseArmed: false,
        breakawayAllowed: false,
        windowsHideApplied: false,
        spawnedChildPid: 0,
        survivingProcessesAfterClose: 0,
        durationMs: 0,
        detail: copy.cancelled,
      },
    };
  }

  const res = await fetchDesktopJson(
    '/v1/desktop/floor-job-verify',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', ...(signal ? { signal } : {}) },
    4_000,
    locale,
  );
  const source: DesktopTelemetrySource = res.status > 0
    ? (isTauriDesktopHost() ? 'tauri-ipc' : 'http-hub')
    : 'disconnected';
  const fallbackDetail = res.error ?? copy.connectFailed;

  if (res.data && !Array.isArray(res.data)) {
    const candidate = (res.data.result ?? res.data.verification ?? res.data) as Partial<FloorJobVerificationResult>;
    if (typeof candidate.survivingProcessesAfterClose === 'number') {
      const ok = res.ok && candidate.ok === true;
      return {
        source,
        result: {
          ...(candidate as FloorJobVerificationResult),
          ok,
          detail: ok
            ? (candidate.detail ?? '')
            : (asNonEmptyString(candidate.detail) ?? extractDesktopError(res.data, fallbackDetail)),
        },
      };
    }
  }

  return {
    source,
    result: {
      ok: false,
      jobKillOnCloseArmed: false,
      breakawayAllowed: false,
      windowsHideApplied: false,
      spawnedChildPid: 0,
      survivingProcessesAfterClose: 0,
      durationMs: 0,
      detail: extractDesktopError(res.data, fallbackDetail),
    },
  };
}

export async function inspectDesktopWindowUia(
  win: LiveDesktopWindowInfo,
  signal?: AbortSignal,
  locale: OsmatLocale = 'zh',
): Promise<DesktopUiaInspectionResult> {
  const copy = getDriverClientMessages(locale);
  if (!signal?.aborted) {
    const ipc = await tryTauriCandidates<DesktopUiaInspectionResult>(
      ['osmat_inspect_uia', 'osmat_desktop_inspect_uia'],
      { hwnd: win.hwnd, maxNodes: 12 },
      { signal },
    );
    if (ipc && Array.isArray(ipc.nodes)) return ipc;
  }
  if (signal?.aborted) {
    return {
      ok: false,
      hwnd: win.hwnd,
      epoch: 0,
      foregroundUnchanged: true,
      nodeCount: 0,
      nodes: [],
      error: copy.cancelled,
    };
  }

  const res = await fetchDesktopJson('/v1/desktop/inspect-uia', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hwnd: win.hwnd, maxNodes: 12 }),
    ...(signal ? { signal } : {}),
  }, undefined, locale);
  const fallbackError = res.error ?? copy.connectFailed;

  if (res.data && !Array.isArray(res.data)) {
    const candidate = (res.data.result ?? res.data.inspection ?? res.data) as Partial<DesktopUiaInspectionResult>;
    if (Array.isArray(candidate.nodes)) {
      const ok = res.ok && candidate.ok === true;
      return {
        ...(candidate as DesktopUiaInspectionResult),
        ok,
        error: ok
          ? candidate.error
          : (asNonEmptyString(candidate.error) ?? extractDesktopError(res.data, fallbackError)),
      };
    }
  }

  return {
    ok: false,
    hwnd: win.hwnd,
    epoch: 0,
    foregroundUnchanged: true,
    nodeCount: 0,
    nodes: [],
    error: extractDesktopError(res.data, fallbackError),
  };
}

export async function captureDesktopWindowPrint(
  win: LiveDesktopWindowInfo,
  signal?: AbortSignal,
  locale: OsmatLocale = 'zh',
): Promise<DesktopPrintWindowResult> {
  const copy = getDriverClientMessages(locale);
  if (!signal?.aborted) {
    const ipc = await tryTauriCandidates<DesktopPrintWindowResult>(
      ['osmat_capture_window', 'osmat_print_window'],
      { hwnd: win.hwnd },
      { signal },
    );
    if (ipc && typeof ipc.width === 'number') return ipc;
  }
  if (signal?.aborted) {
    return {
      ok: false,
      hwnd: win.hwnd,
      width: 0,
      height: 0,
      bytesWritten: 0,
      outputPath: '',
      foregroundUnchanged: true,
      error: copy.cancelled,
    };
  }

  const res = await fetchDesktopJson('/v1/desktop/capture-window', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hwnd: win.hwnd }),
    ...(signal ? { signal } : {}),
  }, undefined, locale);
  const fallbackError = res.error ?? copy.connectFailed;

  if (res.data && !Array.isArray(res.data)) {
    const candidate = (res.data.result ?? res.data.capture ?? res.data) as Partial<DesktopPrintWindowResult>;
    if (typeof candidate.width === 'number') {
      const ok = res.ok && candidate.ok === true;
      return {
        ...(candidate as DesktopPrintWindowResult),
        ok,
        error: ok
          ? candidate.error
          : (asNonEmptyString(candidate.error) ?? extractDesktopError(res.data, fallbackError)),
      };
    }
  }

  return {
    ok: false,
    hwnd: win.hwnd,
    width: 0,
    height: 0,
    bytesWritten: 0,
    outputPath: '',
    foregroundUnchanged: true,
    error: extractDesktopError(res.data, fallbackError),
  };
}

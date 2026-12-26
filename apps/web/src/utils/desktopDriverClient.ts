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
import { LOCAL_HUB_ORIGIN, resolveHubApiUrl } from '../state/productApiClient';
import { withAndroidLoopbackAuth } from '../state/productAndroidBridge';
import type { OsmatLocale } from '../i18n/messages';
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
  | { kind: 'unavailable' };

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
): Promise<TauriCandidateOutcome<T>> {
  if (!isTauriDesktopHost()) return { kind: 'unavailable' };
  for (const cmd of commands) {
    try {
      const res = await invokeTauriCommand<T>(cmd, args);
      if (res !== undefined && res !== null) return { kind: 'ok', value: res };
    } catch (err) {
      const msg = formatUnknownError(err);
      if (isTauriCommandMissingError(msg)) {
        continue;
      }
      return { kind: 'error', error: msg ?? `Tauri 命令 ${cmd} 执行失败。` };
    }
  }
  return { kind: 'unavailable' };
}

async function tryTauriCandidates<T>(
  commands: readonly string[],
  args?: Record<string, unknown>,
): Promise<T | null> {
  if (!isTauriDesktopHost()) return null;
  for (const cmd of commands) {
    try {
      const res = await invokeTauriCommand<T>(cmd, args);
      if (res !== undefined && res !== null) return res;
    } catch {
      // Try next command candidate
    }
  }
  return null;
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

function raceBodyWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function fetchDesktopJson(
  path: string,
  init?: RequestInit,
  timeoutMs = 2_400,
): Promise<DesktopJsonResponse> {
  const callerSignal = init?.signal ?? undefined;
  if (callerSignal?.aborted) {
    return { ok: false, status: 0, data: null, aborted: true, error: '请求已取消' };
  }
  const url = resolveHubApiUrl(path);
  const ctrl = new AbortController();
  let timedOut = false;
  let callerAborted = false;
  const onCallerAbort = () => {
    callerAborted = true;
    ctrl.abort();
  };
  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    const res = await fetch(url, withAndroidLoopbackAuth(url, { ...init, signal: ctrl.signal }));
    const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
    let data: Record<string, unknown> | unknown[] | null = null;
    if (ctype.includes('application/json')) {
      try {
        data = (await raceBodyWithSignal(res.json(), ctrl.signal)) as Record<string, unknown> | unknown[];
      } catch (jsonErr) {
        if (callerAborted || callerSignal?.aborted || timedOut || ctrl.signal.aborted) {
          throw jsonErr;
        }
        return { ok: false, status: res.status, data: null, error: res.ok ? '响应 JSON 解析失败' : `HTTP ${res.status}` };
      }
    }
    if (callerAborted || callerSignal?.aborted || timedOut || ctrl.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (res.ok && data !== null) {
      return { ok: true, status: res.status, data };
    }
    return {
      ok: false,
      status: res.status,
      data,
      error: !res.ok ? `HTTP ${res.status}` : '响应格式无效（非 JSON）',
    };
  } catch (err) {
    if (callerAborted || callerSignal?.aborted) {
      return { ok: false, status: 0, data: null, aborted: true, error: '请求已取消' };
    }
    const isTimeoutAbort = timedOut || ctrl.signal.aborted || (err instanceof Error && err.name === 'AbortError');
    const error = isTimeoutAbort
      ? '请求超时，请确认本机桌面服务正在运行。'
      : (err instanceof Error && err.message ? err.message : '无法连接本机桌面服务。');
    return { ok: false, status: 0, data: null, error };
  } finally {
    globalThis.clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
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
): ParsedWindowsResult | null {
  if (Array.isArray(raw)) {
    return httpOk
      ? { ok: true, windows: raw as LiveDesktopWindowInfo[] }
      : { ok: false, windows: [], error: fallbackError ?? '桌面窗口列表获取失败。' };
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
      error: extractDesktopError(bag, fallbackError ?? '桌面窗口列表获取失败。'),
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

export async function fetchDesktopSnapshot(signal?: AbortSignal): Promise<DesktopSnapshotBundle> {
  if (signal?.aborted) {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: '请求已取消' };
  }
  const ipcHost = unwrapHostStatus(
    await tryTauriCandidates(['osmat_desktop_host_status', 'osmat_host_doctor']),
  );
  if (signal?.aborted) {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: '请求已取消' };
  }
  const ipcWinsOutcome = await tryTauriCandidatesDetailed<unknown>([
    'osmat_desktop_windows',
    'osmat_list_windows',
  ]);
  if (signal?.aborted) {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: '请求已取消' };
  }
  const ipcWins: ParsedWindowsResult | null =
    ipcWinsOutcome.kind === 'ok'
      ? unwrapWindowsResult(ipcWinsOutcome.value, true)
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
    ipcHost ? Promise.resolve(null) : fetchDesktopJson('/v1/desktop/host-status', reqInit),
    ipcWins ? Promise.resolve(null) : fetchDesktopJson('/v1/desktop/windows', reqInit),
  ]);
  if (signal?.aborted || httpHostRes?.aborted || httpWinsRes?.aborted) {
    return { source: 'disconnected', hostStatus: null, windows: [], windowsOk: false, aborted: true, error: '请求已取消' };
  }
  const httpHost = httpHostRes ? unwrapHostStatus(httpHostRes.data) : null;
  const httpWins = httpWinsRes
    ? unwrapWindowsResult(httpWinsRes.data, httpWinsRes.ok, httpWinsRes.error)
    : null;
  const resolvedHost = ipcHost ?? httpHost;
  const resolvedWins = ipcWins ?? httpWins;

  if (resolvedHost || resolvedWins) {
    const windowsOk = resolvedWins ? resolvedWins.ok : false;
    const windowsError = resolvedWins
      ? resolvedWins.error
      : (httpWinsRes?.error ?? '无法获取桌面窗口列表。');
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

export async function verifyDesktopFloorJob(signal?: AbortSignal): Promise<{
  source: DesktopTelemetrySource;
  result: FloorJobVerificationResult;
}> {
  if (!signal?.aborted) {
    const ipc = await tryTauriCandidates<FloorJobVerificationResult>([
      'osmat_verify_floor_job',
      'osmat_floor_job_verify',
    ]);
    if (ipc && typeof ipc.survivingProcessesAfterClose === 'number') {
      return { source: 'tauri-ipc', result: ipc };
    }
  }

  const res = await fetchDesktopJson(
    '/v1/desktop/floor-job-verify',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', ...(signal ? { signal } : {}) },
    4_000,
  );
  const source: DesktopTelemetrySource = res.status > 0
    ? (isTauriDesktopHost() ? 'tauri-ipc' : 'http-hub')
    : 'disconnected';
  const fallbackDetail = res.error ?? '无法连接本机桌面服务。';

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
): Promise<DesktopUiaInspectionResult> {
  if (!signal?.aborted) {
    const ipc = await tryTauriCandidates<DesktopUiaInspectionResult>(
      ['osmat_inspect_uia', 'osmat_desktop_inspect_uia'],
      { hwnd: win.hwnd, maxNodes: 12 },
    );
    if (ipc && Array.isArray(ipc.nodes)) return ipc;
  }

  const res = await fetchDesktopJson('/v1/desktop/inspect-uia', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hwnd: win.hwnd, maxNodes: 12 }),
    ...(signal ? { signal } : {}),
  });
  const fallbackError = res.error ?? '无法连接本机桌面服务。';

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
): Promise<DesktopPrintWindowResult> {
  if (!signal?.aborted) {
    const ipc = await tryTauriCandidates<DesktopPrintWindowResult>(
      ['osmat_capture_window', 'osmat_print_window'],
      { hwnd: win.hwnd },
    );
    if (ipc && typeof ipc.width === 'number') return ipc;
  }

  const res = await fetchDesktopJson('/v1/desktop/capture-window', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hwnd: win.hwnd }),
    ...(signal ? { signal } : {}),
  });
  const fallbackError = res.error ?? '无法连接本机桌面服务。';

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

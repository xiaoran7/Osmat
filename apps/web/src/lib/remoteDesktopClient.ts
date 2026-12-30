/**
 * Unified Device Telemetry & Zero-Config Runner-Tunneled Remote Control Client (`remoteDesktopClient.ts`).
 * - Telemetry: prefers AgentHub `GET /v3/remote/runners/:id/system` (with local `/v1/desktop/system-status` for this PC).
 * - Remote Control: reuses the already-authenticated `osmat-runner` public Gateway tunnel (`POST /v3/remote/runners/:id/desktop`).
 *   Zero Tailnet config, zero extra ports, zero device codes, zero PINs.
 * Author: Tanner
 */
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';
import { dispatchPlatformAuthExpired } from './platformGateway';

export type TelemetryErrorKind = 'timeout' | 'unsupported' | 'business_not_found' | 'http' | 'network';

export interface FetchDeviceTelemetryResult {
  ok: boolean;
  snapshot: DeviceSystemSnapshot | null;
  receivedAtMs?: number;
  unsupported?: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  errorKind?: TelemetryErrorKind;
  httpStatus?: number;
  errorCode?: string;
  serverMessage?: string;
  error?: string;
}

export interface FormatTelemetryErrorOptions {
  isLocalHost: boolean;
  isEn: boolean;
  online?: boolean;
  timeoutMessage?: string;
  offlineMessage?: string;
  fallbackUnavailable?: string;
}

const TELEMETRY_TIMEOUT_MS = 10_000;
const DESKTOP_RPC_TIMEOUT_MS = 15_000;
export const DEFAULT_TELEMETRY_STALE_AFTER_MS = 30_000;

export interface TelemetryFreshness {
  sampledAtMs: number | null;
  ageMs: number | null;
  staleAfterMs: number;
  isStale: boolean;
  cached: boolean;
}

function composeTimeoutSignal(timeoutMs: number, signal?: AbortSignal): { deadline: AbortSignal; reqSignal: AbortSignal } {
  const deadline = AbortSignal.timeout(timeoutMs);
  return { deadline, reqSignal: signal ? AbortSignal.any([signal, deadline]) : deadline };
}

function classifyAbortOrTimeoutCatch(
  err: unknown,
  signal?: AbortSignal,
  deadline?: AbortSignal,
): 'aborted' | 'timeout' | 'network' {
  if (signal?.aborted) return 'aborted';
  if (deadline?.aborted || (err instanceof Error && err.name === 'TimeoutError')) return 'timeout';
  if (err instanceof Error && err.name === 'AbortError') return 'aborted';
  return 'network';
}

function classifyTelemetryCatch(
  err: unknown,
  fallbackError: string,
  signal?: AbortSignal,
  deadline?: AbortSignal,
): FetchDeviceTelemetryResult {
  const kind = classifyAbortOrTimeoutCatch(err, signal, deadline);
  if (kind === 'aborted') return { ok: false, snapshot: null, aborted: true };
  if (kind === 'timeout') {
    return {
      ok: false,
      snapshot: null,
      timedOut: true,
      errorKind: 'timeout',
      error: '读取设备状态超时（10s），请检查工作站连接后重试',
    };
  }
  return {
    ok: false,
    snapshot: null,
    errorKind: 'network',
    error: err instanceof Error ? err.message : fallbackError,
  };
}

export interface RunnerDesktopScreenInfo {
  width: number;
  height: number;
  virtualLeft: number;
  virtualTop: number;
  monitorCount: number;
  os: string;
}

export interface RunnerDesktopWindow {
  hwnd: number;
  title: string;
  width: number;
  height: number;
  minimized: boolean;
  foreground: boolean;
}

export interface RunnerDesktopFrame {
  width: number;
  height: number;
  captureWidth: number;
  captureHeight: number;
  hash: string;
  unchanged: boolean;
  jpegBase64?: string;
  hwnd?: number;
}

export interface RunnerDesktopInputPayload {
  kind: 'move' | 'click' | 'dblclick' | 'mousedown' | 'mouseup' | 'wheel' | 'key' | 'text';
  hwnd?: number;
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  delta_x?: number;
  delta_y?: number;
  key?: string;
  code?: string;
  state?: 'down' | 'up' | 'press';
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
  text?: string;
  /** Stream only: the runner answers with an `input_result` carrying this id. */
  id?: number;
}

export interface RunnerDesktopRpcResult<T> {
  ok: boolean;
  data?: T;
  unsupported?: boolean;
  offline?: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  status?: number;
  errorCode?: string;
  error?: string;
}

const desktopErrors: Record<string, { zh: string; en: string }> = {
  window_not_found: {
    zh: '窗口已关闭，请重新选择窗口',
    en: 'The window has closed. Please select another window.',
  },
  window_not_focused: {
    zh: '目标窗口未在前台，请重新选择窗口后再操作',
    en: 'Target window is not in the foreground. Select the window again before interacting.',
  },
  window_obscured: {
    zh: '点击位置被其他窗口遮挡，请重新选择窗口',
    en: 'Click target is obscured by another window. Please select the window again.',
  },
  window_protected: {
    zh: '系统或受保护的窗口不允许远控',
    en: 'System or protected windows cannot be controlled remotely.',
  },
  desktop_input_blocked: {
    zh: 'Windows 拒绝了输入，请检查电脑是否锁屏或目标程序权限较高',
    en: 'Windows blocked the input. Check whether the PC is locked or the target app runs with elevated privileges.',
  },
  desktop_input_partial: {
    zh: 'Windows 只接收了部分输入，请先核对电脑上的内容',
    en: 'Windows accepted only part of the input. Check the content on the PC first.',
  },
  unsupported_input_key: {
    zh: '工作站不支持该按键',
    en: 'This key is not supported by the workstation.',
  },
  invalid_desktop_input: {
    zh: '输入内容或位置无效',
    en: 'Invalid input content or coordinates.',
  },
  input_unconfirmed: {
    zh: '未收到电脑的确认，文字可能已输入，请核对后再发送',
    en: 'No confirmation received from the PC. Text may already be entered; verify before resending.',
  },
};

function lookupDesktopError(code: string, isEn: boolean): string | undefined {
  const entry = desktopErrors[code];
  return entry ? (isEn ? entry.en : entry.zh) : undefined;
}

const BUSINESS_NOT_FOUND_RE = /(?:^|_)(?:session|device|runner)_not_found$/i;

export function isBusinessNotFoundCode(code: string): boolean {
  return BUSINESS_NOT_FOUND_RE.test(code.trim());
}

function formatBusinessNotFoundMessage(code: string, isEn = false): string {
  const lower = code.trim().toLowerCase();
  if (lower.endsWith('runner_not_found')) {
    return isEn
      ? 'Target workstation runner was not found or has been unbound. Refresh the device list and retry.'
      : '目标工作站执行器不存在或已解绑，请刷新设备列表后重试';
  }
  if (lower.endsWith('device_not_found')) {
    return isEn
      ? 'Target workstation was not found or has been unbound. Refresh the device list and retry.'
      : '目标工作站不存在或已解绑，请刷新设备列表后重试';
  }
  return isEn
    ? 'Target session or workstation was not found. Refresh and retry.'
    : '目标会话或工作站不存在，请刷新后重试';
}

export function formatTelemetryError(
  res: FetchDeviceTelemetryResult,
  opts: FormatTelemetryErrorOptions,
): string {
  const { isLocalHost, isEn, online = true, timeoutMessage, offlineMessage, fallbackUnavailable } = opts;
  const kind = res.errorKind ?? (res.timedOut ? 'timeout' : res.unsupported ? 'unsupported' : undefined);

  if (res.timedOut || kind === 'timeout') {
    if (timeoutMessage) return timeoutMessage;
    return isLocalHost
      ? (isEn ? 'Host telemetry timed out after 10s. Please retry.' : '读取本机硬件状态超时（10s），请重试。')
      : (isEn
          ? 'Workstation telemetry timed out after 10s. Check connection and retry.'
          : '读取工作站硬件状态超时（10s），请检查连接后重试。');
  }

  const normalizedCode = res.errorCode?.trim().toLowerCase() ?? '';
  const isOfflineFailure =
    kind === 'network' ||
    !kind ||
    normalizedCode === 'runner_offline' ||
    (kind === 'http' && res.httpStatus === 503 && !res.serverMessage?.trim() && !normalizedCode);

  if (!isLocalHost && !online && isOfflineFailure) {
    return (
      offlineMessage ??
      (isEn
        ? 'Workstation is offline. Confirm Osmat is running on the remote PC, then retry.'
        : '该工作站当前离线，请确认远端电脑已运行 Osmat 后重试。')
    );
  }

  if (kind === 'unsupported' || res.unsupported) {
    if (isLocalHost) {
      return (
        res.serverMessage ||
        fallbackUnavailable ||
        (isEn ? 'Local host telemetry is not supported on this service' : '本机控制面暂不支持硬件遥测')
      );
    }
    return isEn
      ? 'This workstation runner does not report hardware telemetry yet. Update Osmat on that computer to view live CPU / memory / disk.'
      : '该工作站的 osmat-runner 暂未上报硬件遥测，升级本机 Osmat 后即可实时展示 CPU / 内存 / 磁盘';
  }

  if (kind === 'business_not_found') {
    return res.serverMessage || formatBusinessNotFoundMessage(res.errorCode ?? '', isEn);
  }

  if (res.serverMessage) return res.serverMessage;
  if (!isLocalHost && res.errorCode) return res.errorCode;

  if (kind === 'network') {
    return isLocalHost
      ? (isEn ? 'Unable to connect to local host status service' : '无法连接本机状态服务')
      : (isEn ? 'Network error while reading workstation telemetry' : '网络异常，无法读取设备状态');
  }

  if (kind === 'http' && typeof res.httpStatus === 'number') {
    return isLocalHost
      ? (isEn ? `Unable to read local host status (HTTP ${res.httpStatus})` : `无法读取本机状态 (HTTP ${res.httpStatus})`)
      : (isEn ? `Telemetry request failed (HTTP ${res.httpStatus})` : `查询失败 (HTTP ${res.httpStatus})`);
  }

  if (fallbackUnavailable) return fallbackUnavailable;
  return isLocalHost
    ? (isEn ? 'Local host service offline' : '本机控制面暂未连接')
    : (isEn ? 'Telemetry unavailable on this runner' : '该工作站暂未上报实时硬件状态');
}

export function describeDesktopError(code: string, isEn = false): string {
  return (
    lookupDesktopError(code, isEn) ??
    (isBusinessNotFoundCode(code)
      ? formatBusinessNotFoundMessage(code, isEn)
      : isEn
        ? `Remote input failed (${code})`
        : `远端输入失败 (${code})`)
  );
}

async function callRunnerDesktopRpc<T extends Record<string, unknown>>(
  runnerId: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  isEn = false,
): Promise<RunnerDesktopRpcResult<T>> {
  const { deadline, reqSignal } = composeTimeoutSignal(DESKTOP_RPC_TIMEOUT_MS, signal);
  try {
    const path = `/v3/remote/runners/${encodeURIComponent(runnerId)}/desktop`;
    const url = resolveHubApiUrl(path);
    const res = await fetchWithAndroidLoopbackAuth(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: reqSignal,
    });
    if (res.status === 401) dispatchPlatformAuthExpired();
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && raw && raw.ok !== false) {
      return { ok: true, data: raw as T, status: res.status };
    }
    const errCode = typeof raw?.error === 'string' ? raw.error.trim() : '';
    const businessNotFound = isBusinessNotFoundCode(errCode);
    const unsupported =
      (res.status === 404 && !businessNotFound) ||
      res.status === 501 ||
      errCode === 'host_rpc_unsupported' ||
      errCode === 'unsupported_platform' ||
      errCode === 'NOT_IMPLEMENTED';
    const offline = res.status === 503 || errCode === 'runner_offline';
    const rawMessage = typeof raw?.message === 'string' ? raw.message.trim() : '';
    const fallbackMessage = unsupported
      ? (isEn
          ? 'This workstation runs an older osmat-runner. Update Osmat on that PC to enable zero-config remote control.'
          : '该工作站的 osmat-runner 版本较旧，升级本机 Osmat 后即可通过 Runner 通道零配置远控')
      : offline
        ? (isEn
            ? 'Target workstation is offline or its Runner tunnel is not ready. Confirm Osmat is running on the PC.'
            : '目标工作站当前离线或 Runner 通道未就绪，请确认电脑端 Osmat 已运行')
        : rawMessage ||
          (businessNotFound
            ? formatBusinessNotFoundMessage(errCode, isEn)
            : errCode || (isEn ? `Remote control request failed (HTTP ${res.status})` : `远控请求失败 (HTTP ${res.status})`));
    return {
      ok: false,
      unsupported,
      offline,
      status: res.status,
      ...(errCode ? { errorCode: errCode } : {}),
      error: lookupDesktopError(errCode, isEn) || fallbackMessage,
    };
  } catch (err) {
    const kind = classifyAbortOrTimeoutCatch(err, signal, deadline);
    if (kind === 'aborted') {
      return { ok: false, aborted: true, error: 'aborted' };
    }
    if (kind === 'timeout') {
      return {
        ok: false,
        timedOut: true,
        error: isEn
          ? 'Remote desktop request timed out (15s). Check workstation connection and retry.'
          : '远控请求超时（15s），请检查工作站连接后重试',
      };
    }
    return {
      ok: false,
      error:
        err instanceof Error && err.message.trim()
          ? err.message
          : isEn
            ? 'Network error: unable to reach remote workstation'
            : '网络异常，无法连接远端工作站',
    };
  }
}

export async function fetchRunnerDesktopScreenInfo(
  runnerId: string,
  signal?: AbortSignal,
  isEn = false,
): Promise<RunnerDesktopRpcResult<RunnerDesktopScreenInfo>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'screen_info' }, signal, isEn);
  if (!res.ok || !res.data) return { ...res, data: undefined };
  const d = res.data;
  return {
    ok: true,
    status: res.status,
    data: {
      width: Number(d.width) || 1920,
      height: Number(d.height) || 1080,
      virtualLeft: Number(d.virtual_x ?? d.virtual_left ?? d.virtualLeft) || 0,
      virtualTop: Number(d.virtual_y ?? d.virtual_top ?? d.virtualTop) || 0,
      monitorCount: Number(d.monitor_count ?? d.monitorCount) || 1,
      os: typeof d.os === 'string' ? d.os : 'windows',
    },
  };
}

export async function fetchRunnerDesktopWindows(
  runnerId: string,
  signal?: AbortSignal,
  isEn = false,
): Promise<RunnerDesktopRpcResult<RunnerDesktopWindow[]>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'list_windows' }, signal, isEn);
  if (!res.ok || !res.data) return { ...res, data: undefined };
  const list = Array.isArray(res.data.windows) ? res.data.windows : [];
  const windows: RunnerDesktopWindow[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const w = item as Record<string, unknown>;
    const hwnd = Number(w.hwnd);
    if (!Number.isSafeInteger(hwnd) || hwnd <= 0) continue;
    windows.push({
      hwnd,
      title: typeof w.title === 'string' && w.title.trim() ? w.title.trim() : `Window #${hwnd}`,
      width: Number(w.width) || 0,
      height: Number(w.height) || 0,
      minimized: Boolean(w.minimized),
      foreground: Boolean(w.foreground),
    });
  }
  return { ok: true, status: res.status, data: windows };
}

export async function focusRunnerDesktopWindow(
  runnerId: string,
  hwnd: number,
  signal?: AbortSignal,
  isEn = false,
): Promise<RunnerDesktopRpcResult<{ focused: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'focus_window', hwnd }, signal, isEn);
  if (!res.ok) return { ...res, data: undefined };
  if (res.data?.focused !== true) {
    return { ok: false, error: isEn ? 'Workstation did not confirm window focus' : '工作站未确认窗口焦点' };
  }
  return { ok: true, status: res.status, data: { focused: true } };
}

export async function captureRunnerDesktopFrame(
  runnerId: string,
  opts: { maxWidth?: number; quality?: number; hwnd?: number; lastHash?: string } = {},
  signal?: AbortSignal,
  isEn = false,
): Promise<RunnerDesktopRpcResult<RunnerDesktopFrame>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(
    runnerId,
    {
      action: 'capture',
      ...(opts.maxWidth ? { max_width: opts.maxWidth } : {}),
      ...(opts.quality ? { quality: opts.quality } : {}),
      ...(opts.hwnd ? { hwnd: opts.hwnd } : {}),
      ...(opts.lastHash ? { last_hash: opts.lastHash } : {}),
    },
    signal,
    isEn,
  );
  if (!res.ok || !res.data) return { ...res, data: undefined };
  const d = res.data;
  return {
    ok: true,
    status: res.status,
    data: {
      width: Number(d.width) || 0,
      height: Number(d.height) || 0,
      captureWidth: Number(d.scaled_width ?? d.capture_width ?? d.captureWidth ?? d.width) || 0,
      captureHeight: Number(d.scaled_height ?? d.capture_height ?? d.captureHeight ?? d.height) || 0,
      hash: typeof d.hash === 'string' ? d.hash : '',
      unchanged: Boolean(d.unchanged),
      jpegBase64:
        typeof d.data_b64 === 'string'
          ? d.data_b64
          : typeof d.jpeg_b64 === 'string'
            ? d.jpeg_b64
            : undefined,
      hwnd: typeof d.hwnd === 'number' && d.hwnd > 0 ? d.hwnd : undefined,
    },
  };
}

export async function sendRunnerDesktopInput(
  runnerId: string,
  input: RunnerDesktopInputPayload,
  signal?: AbortSignal,
  isEn = false,
): Promise<RunnerDesktopRpcResult<{ applied: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(
    runnerId,
    {
      action: 'input',
      ...input,
    },
    signal,
    isEn,
  );
  if (!res.ok) return { ...res, data: undefined };
  if ((res.data?.dispatched ?? res.data?.applied) !== true) {
    return {
      ok: false,
      status: res.status,
      error: isEn ? 'Workstation did not confirm input. Check the content on the PC.' : '工作站未确认输入，请核对电脑上的内容',
    };
  }
  return { ok: true, status: res.status, data: { applied: true } };
}

export async function openRunnerLocalPage(runnerId: string, url: string, signal: AbortSignal, isEn = false) {
  return callRunnerDesktopRpc<{ opened: boolean }>(runnerId, { action: 'open_local_page', url }, signal, isEn);
}

export async function writeRunnerDesktopClipboard(
  runnerId: string,
  text: string,
  signal?: AbortSignal,
  isEn = false,
): Promise<RunnerDesktopRpcResult<{ written: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(
    runnerId,
    {
      action: 'clipboard_set',
      text,
    },
    signal,
    isEn,
  );
  if (!res.ok) return { ...res, data: undefined };
  if (res.data?.written !== true) {
    return {
      ok: false,
      status: res.status,
      error: isEn ? 'Workstation did not confirm clipboard write' : '工作站未确认剪贴板写入',
    };
  }
  return { ok: true, status: res.status, data: { written: true } };
}

export async function syncRunnerDesktopClipboard(
  runnerId: string,
  isEn: boolean,
  signal?: AbortSignal,
  isCurrent: () => boolean = () => !signal?.aborted,
): Promise<string | null> {
  let text: string;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    if (!isCurrent() || signal?.aborted) return null;
    return isEn ? 'Clipboard permission denied' : '浏览器未授予剪贴板读取权限';
  }
  if (!isCurrent() || signal?.aborted) return null;
  if (!text) return isEn ? 'Local clipboard is empty' : '当前剪贴板为空';
  const res = await writeRunnerDesktopClipboard(runnerId, text, signal, isEn);
  if (!isCurrent() || signal?.aborted || res.aborted || res.error === 'aborted') return null;
  if (res.ok) return isEn ? 'Clipboard sent to remote PC' : '已同步剪贴板至远端电脑';
  return res.error || (isEn ? 'Failed to send clipboard' : '同步剪贴板失败');
}

const optNonNeg = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const optPct = (v: unknown): number | null => {
  const n = optNonNeg(v);
  return n === null ? null : Math.min(100, n);
};

export function sanitizeDeviceSystemSnapshot(
  raw: unknown,
  defaultSource: DeviceSystemSnapshot['source'] = 'agenthub-runner',
): DeviceSystemSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Partial<DeviceSystemSnapshot>;
  if (candidate.ok === false || !candidate.cpu || typeof candidate.cpu !== 'object') return null;
  const mem = candidate.memory ?? ({} as Partial<DeviceSystemSnapshot['memory']>);
  const disk = candidate.disk ?? ({} as Partial<DeviceSystemSnapshot['disk']>);
  const memTotal = optNonNeg(mem.totalBytes);
  const hasMem = memTotal !== null && memTotal > 0;
  const diskTotal = optNonNeg(disk.totalBytes);
  const hasDisk = diskTotal !== null && diskTotal > 0;
  const rawSampledAt = typeof candidate.sampledAt === 'string' ? candidate.sampledAt.trim() : '';
  const sampledAt = rawSampledAt && Number.isFinite(Date.parse(rawSampledAt)) ? rawSampledAt : '';
  const staleAfterMs = optNonNeg(candidate.staleAfterMs);
  const source: DeviceSystemSnapshot['source'] =
    candidate.source === 'osmat-win-driver' || candidate.source === 'osmat-node' || candidate.source === 'agenthub-runner'
      ? candidate.source
      : defaultSource;
  const rawPower =
    candidate.power && typeof candidate.power === 'object' && !Array.isArray(candidate.power)
      ? (candidate.power as Partial<DeviceSystemSnapshot['power']>)
      : null;
  const powerSource: DeviceSystemSnapshot['power']['source'] =
    rawPower?.source === 'ac' || rawPower?.source === 'battery' || rawPower?.source === 'unknown'
      ? rawPower.source
      : 'unknown';
  const power: DeviceSystemSnapshot['power'] = {
    source: powerSource,
    batteryPct: optPct(rawPower?.batteryPct),
    charging: typeof rawPower?.charging === 'boolean' ? rawPower.charging : null,
  };
  return {
    ...candidate,
    ok: true,
    source,
    hostname: typeof candidate.hostname === 'string' ? candidate.hostname : '',
    osName: typeof candidate.osName === 'string' ? candidate.osName : '',
    osVersion: typeof candidate.osVersion === 'string' ? candidate.osVersion : '',
    arch: typeof candidate.arch === 'string' ? candidate.arch : '',
    activityState: candidate.activityState === 'active' || candidate.activityState === 'idle' ? candidate.activityState : 'unknown',
    idleSeconds: optNonNeg(candidate.idleSeconds),
    power,
    cpu: {
      model: typeof candidate.cpu.model === 'string' ? candidate.cpu.model : '',
      logicalCores:
        typeof candidate.cpu.logicalCores === 'number' &&
        Number.isFinite(candidate.cpu.logicalCores) &&
        candidate.cpu.logicalCores >= 1
          ? Math.round(candidate.cpu.logicalCores)
          : null,
      ...(typeof candidate.cpu.physicalCores === 'number' &&
      Number.isFinite(candidate.cpu.physicalCores) &&
      candidate.cpu.physicalCores >= 1
        ? { physicalCores: Math.round(candidate.cpu.physicalCores) }
        : {}),
      usagePct: optPct(candidate.cpu.usagePct),
    },
    memory: {
      totalBytes: hasMem ? memTotal : null,
      availableBytes: hasMem ? optNonNeg(mem.availableBytes) : null,
      usedBytes: hasMem ? optNonNeg(mem.usedBytes) : null,
      usedPct: hasMem ? optPct(mem.usedPct) : null,
    },
    disk: {
      mount: typeof disk.mount === 'string' ? disk.mount : '',
      totalBytes: hasDisk ? diskTotal : null,
      freeBytes: hasDisk ? optNonNeg(disk.freeBytes) : null,
      usedBytes: hasDisk ? optNonNeg(disk.usedBytes) : null,
      usedPct: hasDisk ? optPct(disk.usedPct) : null,
    },
    version: candidate.version ?? { component: defaultSource === 'agenthub-runner' ? 'agenthub-runner' : 'osmat-server', currentVersion: '' },
    sampledAt,
    ...(typeof candidate.cached === 'boolean' ? { cached: candidate.cached } : {}),
    ...(staleAfterMs !== null && staleAfterMs > 0 ? { staleAfterMs } : {}),
  };
}

export function getTelemetryFreshness(
  snapshot: Pick<DeviceSystemSnapshot, 'sampledAt' | 'cached' | 'staleAfterMs'>,
  nowMs = Date.now(),
  receivedAtMs?: number | null,
): TelemetryFreshness {
  const staleAfterMs =
    typeof snapshot.staleAfterMs === 'number' && Number.isFinite(snapshot.staleAfterMs) && snapshot.staleAfterMs > 0
      ? snapshot.staleAfterMs
      : DEFAULT_TELEMETRY_STALE_AFTER_MS;
  const parsed = snapshot.sampledAt ? Date.parse(snapshot.sampledAt) : Number.NaN;
  const sampledAtMs = Number.isFinite(parsed) ? parsed : null;
  const hasReceipt = typeof receivedAtMs === 'number' && Number.isFinite(receivedAtMs);
  const ageMs = hasReceipt ? Math.max(0, nowMs - receivedAtMs) : null;
  return {
    sampledAtMs,
    ageMs,
    staleAfterMs,
    isStale: ageMs === null || ageMs >= staleAfterMs,
    cached: Boolean(snapshot.cached),
  };
}

export function formatSampledAtLabel(sampledAt: string): string {
  const ms = sampledAt ? Date.parse(sampledAt) : Number.NaN;
  if (!Number.isFinite(ms)) return '--';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export async function fetchLocalDesktopSystemStatus(
  force = false,
  signal?: AbortSignal,
): Promise<FetchDeviceTelemetryResult> {
  const { deadline, reqSignal } = composeTimeoutSignal(TELEMETRY_TIMEOUT_MS, signal);
  try {
    const url = resolveHubApiUrl(`/v1/desktop/system-status${force ? '?force=1' : ''}`);
    const res = await fetchWithAndroidLoopbackAuth(url, { signal: reqSignal });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && data) {
      const snapshot = sanitizeDeviceSystemSnapshot(data, 'osmat-node');
      if (snapshot) return { ok: true, snapshot, receivedAtMs: Date.now() };
    }
    const errCode = typeof data?.error === 'string' ? data.error.trim() : '';
    const serverMessage = typeof data?.message === 'string' ? data.message.trim() : '';
    const unsupported = res.status === 501 || res.status === 404;
    return {
      ok: false,
      snapshot: null,
      unsupported,
      errorKind: unsupported ? 'unsupported' : 'http',
      httpStatus: res.status,
      ...(errCode ? { errorCode: errCode } : {}),
      ...(serverMessage ? { serverMessage } : {}),
      error: serverMessage || `无法读取本机状态 (HTTP ${res.status})`,
    };
  } catch (err) {
    return classifyTelemetryCatch(err, '无法连接本机状态服务', signal, deadline);
  }
}

export async function fetchRemoteRunnerSystemStatus(
  runnerId: string,
  force = false,
  signal?: AbortSignal,
): Promise<FetchDeviceTelemetryResult> {
  const { deadline, reqSignal } = composeTimeoutSignal(TELEMETRY_TIMEOUT_MS, signal);
  try {
    const path = `/v3/remote/runners/${encodeURIComponent(runnerId)}/system${force ? '?force=1' : ''}`;
    const url = resolveHubApiUrl(path);
    const res = await fetchWithAndroidLoopbackAuth(url, { signal: reqSignal });
    if (res.status === 401) dispatchPlatformAuthExpired();
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && raw) {
      const snapshot = sanitizeDeviceSystemSnapshot(raw.system ?? raw, 'agenthub-runner');
      if (snapshot) return { ok: true, snapshot, receivedAtMs: Date.now() };
    }
    const errCode = typeof raw?.error === 'string' ? raw.error.trim() : '';
    const businessNotFound = isBusinessNotFoundCode(errCode);
    const unsupported =
      (res.status === 404 && !businessNotFound) ||
      res.status === 501 ||
      errCode === 'host_rpc_unsupported' ||
      errCode === 'unsupported_insights_action' ||
      errCode === 'NOT_IMPLEMENTED';
    const serverMessage = typeof raw?.message === 'string' ? raw.message.trim() : '';
    const errorKind: TelemetryErrorKind = unsupported
      ? 'unsupported'
      : businessNotFound
        ? 'business_not_found'
        : 'http';
    return {
      ok: false,
      snapshot: null,
      unsupported,
      errorKind,
      httpStatus: res.status,
      ...(errCode ? { errorCode: errCode } : {}),
      ...(serverMessage ? { serverMessage } : {}),
      error: unsupported
        ? '该工作站的 osmat-runner 暂未上报硬件遥测，升级本机 Osmat 后即可实时展示 CPU / 内存 / 磁盘'
        : serverMessage || (businessNotFound ? formatBusinessNotFoundMessage(errCode) : errCode || `查询失败 (HTTP ${res.status})`),
    };
  } catch (err) {
    return classifyTelemetryCatch(err, '网络异常，无法读取设备状态', signal, deadline);
  }
}

export function formatStorageBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '--';
  if (bytes === 0) return '0 B';
  const tb = 1024 ** 4;
  const gb = 1024 ** 3;
  const mb = 1024 ** 2;
  if (bytes >= tb) return `${(bytes / tb).toFixed(1)} TB`;
  if (bytes >= gb) return `${(bytes / gb).toFixed(1)} GB`;
  if (bytes >= mb) return `${Math.round(bytes / mb)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

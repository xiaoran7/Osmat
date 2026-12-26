/**
 * Unified Device Telemetry & Zero-Config Runner-Tunneled Remote Control Client (`remoteDesktopClient.ts`).
 * - Telemetry: prefers AgentHub `GET /v3/remote/runners/:id/system` (with local `/v1/desktop/system-status` for this PC).
 * - Remote Control: reuses the already-authenticated `osmat-runner` public Gateway tunnel (`POST /v3/remote/runners/:id/desktop`).
 *   Zero Tailnet config, zero extra ports, zero device codes, zero PINs.
 * Author: Tanner
 */
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';

export interface FetchDeviceTelemetryResult {
  ok: boolean;
  snapshot: DeviceSystemSnapshot | null;
  receivedAtMs?: number;
  unsupported?: boolean;
  aborted?: boolean;
  timedOut?: boolean;
  error?: string;
}

const TELEMETRY_TIMEOUT_MS = 10_000;
export const DEFAULT_TELEMETRY_STALE_AFTER_MS = 30_000;

export interface TelemetryFreshness {
  sampledAtMs: number | null;
  ageMs: number | null;
  staleAfterMs: number;
  isStale: boolean;
  cached: boolean;
}

function composeTelemetrySignal(signal?: AbortSignal): { deadline: AbortSignal; reqSignal: AbortSignal } {
  const deadline = AbortSignal.timeout(TELEMETRY_TIMEOUT_MS);
  return { deadline, reqSignal: signal ? AbortSignal.any([signal, deadline]) : deadline };
}

function classifyTelemetryCatch(
  err: unknown,
  fallbackError: string,
  signal?: AbortSignal,
  deadline?: AbortSignal,
): FetchDeviceTelemetryResult {
  if (signal?.aborted) return { ok: false, snapshot: null, aborted: true };
  if (deadline?.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
    return { ok: false, snapshot: null, timedOut: true, error: '读取设备状态超时（10s），请检查工作站连接后重试' };
  }
  if (err instanceof Error && err.name === 'AbortError') return { ok: false, snapshot: null, aborted: true };
  return { ok: false, snapshot: null, error: err instanceof Error ? err.message : fallbackError };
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
  status?: number;
  errorCode?: string;
  error?: string;
}

const desktopErrors: Record<string, string> = {
  window_not_found: '窗口已关闭，请重新选择窗口',
  window_not_focused: '目标窗口未在前台，请重新选择窗口后再操作',
  window_obscured: '点击位置被其他窗口遮挡，请重新选择窗口',
  window_protected: '系统或受保护的窗口不允许远控',
  desktop_input_blocked: 'Windows 拒绝了输入，请检查电脑是否锁屏或目标程序权限较高',
  desktop_input_partial: 'Windows 只接收了部分输入，请先核对电脑上的内容',
  unsupported_input_key: '工作站不支持该按键',
  invalid_desktop_input: '输入内容或位置无效',
  input_unconfirmed: '未收到电脑的确认，文字可能已输入，请核对后再发送',
};

const BUSINESS_NOT_FOUND_RE = /(?:^|_)(?:session|device|runner)_not_found$/i;

function isBusinessNotFoundCode(code: string): boolean {
  return BUSINESS_NOT_FOUND_RE.test(code.trim());
}

function formatBusinessNotFoundMessage(code: string): string {
  const lower = code.trim().toLowerCase();
  if (lower.endsWith('runner_not_found')) {
    return '目标工作站执行器不存在或已解绑，请刷新设备列表后重试';
  }
  if (lower.endsWith('device_not_found')) {
    return '目标工作站不存在或已解绑，请刷新设备列表后重试';
  }
  return '目标会话或工作站不存在，请刷新后重试';
}

export function describeDesktopError(code: string): string {
  return desktopErrors[code] ?? (isBusinessNotFoundCode(code) ? formatBusinessNotFoundMessage(code) : `远端输入失败 (${code})`);
}

async function callRunnerDesktopRpc<T extends Record<string, unknown>>(
  runnerId: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<RunnerDesktopRpcResult<T>> {
  try {
    const path = `/v3/remote/runners/${encodeURIComponent(runnerId)}/desktop`;
    const url = resolveHubApiUrl(path);
    const deadline = AbortSignal.timeout(15_000);
    const reqSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const res = await fetch(
      url,
      withAndroidLoopbackAuth(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: reqSignal,
      }),
    );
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
      ? '该工作站的 osmat-runner 版本较旧，升级本机 Osmat 后即可通过 Runner 通道零配置远控'
      : offline
        ? '目标工作站当前离线或 Runner 通道未就绪，请确认电脑端 Osmat 已运行'
        : rawMessage || (businessNotFound ? formatBusinessNotFoundMessage(errCode) : errCode || `远控请求失败 (HTTP ${res.status})`);
    return {
      ok: false,
      unsupported,
      offline,
      status: res.status,
      ...(errCode ? { errorCode: errCode } : {}),
      error: desktopErrors[errCode] || fallbackMessage,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, error: 'aborted' };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : '网络异常，无法连接远端工作站',
    };
  }
}

export async function fetchRunnerDesktopScreenInfo(
  runnerId: string,
  signal?: AbortSignal,
): Promise<RunnerDesktopRpcResult<RunnerDesktopScreenInfo>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'screen_info' }, signal);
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
): Promise<RunnerDesktopRpcResult<RunnerDesktopWindow[]>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'list_windows' }, signal);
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
): Promise<RunnerDesktopRpcResult<{ focused: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'focus_window', hwnd }, signal);
  if (!res.ok) return { ...res, data: undefined };
  if (res.data?.focused !== true) return { ok: false, error: '工作站未确认窗口焦点' };
  return { ok: true, status: res.status, data: { focused: true } };
}

export async function captureRunnerDesktopFrame(
  runnerId: string,
  opts: { maxWidth?: number; quality?: number; hwnd?: number; lastHash?: string } = {},
  signal?: AbortSignal,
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
): Promise<RunnerDesktopRpcResult<{ applied: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(
    runnerId,
    {
      action: 'input',
      ...input,
    },
    signal,
  );
  if (!res.ok) return { ...res, data: undefined };
  if ((res.data?.dispatched ?? res.data?.applied) !== true) {
    return { ok: false, status: res.status, error: '工作站未确认输入，请核对电脑上的内容' };
  }
  return { ok: true, status: res.status, data: { applied: true } };
}

export async function openRunnerLocalPage(runnerId: string, url: string, signal: AbortSignal) {
  return callRunnerDesktopRpc<{ opened: boolean }>(runnerId, { action: 'open_local_page', url }, signal);
}

export async function writeRunnerDesktopClipboard(
  runnerId: string,
  text: string,
  signal?: AbortSignal,
): Promise<RunnerDesktopRpcResult<{ written: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, {
    action: 'clipboard_set',
    text,
  }, signal);
  if (!res.ok) return { ...res, data: undefined };
  if (res.data?.written !== true) {
    return { ok: false, status: res.status, error: '工作站未确认剪贴板写入' };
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
  const res = await writeRunnerDesktopClipboard(runnerId, text, signal);
  if (!isCurrent() || signal?.aborted || res.error === 'aborted') return null;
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
  const { deadline, reqSignal } = composeTelemetrySignal(signal);
  try {
    const url = resolveHubApiUrl(`/v1/desktop/system-status${force ? '?force=1' : ''}`);
    const res = await fetch(url, withAndroidLoopbackAuth(url, { signal: reqSignal }));
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && data) {
      const snapshot = sanitizeDeviceSystemSnapshot(data, 'osmat-node');
      if (snapshot) return { ok: true, snapshot, receivedAtMs: Date.now() };
    }
    return {
      ok: false,
      snapshot: null,
      unsupported: res.status === 501 || res.status === 404,
      error: (data && typeof data.message === 'string' && data.message) || `无法读取本机状态 (HTTP ${res.status})`,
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
  const { deadline, reqSignal } = composeTelemetrySignal(signal);
  try {
    const path = `/v3/remote/runners/${encodeURIComponent(runnerId)}/system${force ? '?force=1' : ''}`;
    const url = resolveHubApiUrl(path);
    const res = await fetch(url, withAndroidLoopbackAuth(url, { signal: reqSignal }));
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
    const rawMessage = typeof raw?.message === 'string' ? raw.message.trim() : '';
    return {
      ok: false,
      snapshot: null,
      unsupported,
      error: unsupported
        ? '该工作站的 osmat-runner 暂未上报硬件遥测，升级本机 Osmat 后即可实时展示 CPU / 内存 / 磁盘'
        : rawMessage || (businessNotFound ? formatBusinessNotFoundMessage(errCode) : errCode || `查询失败 (HTTP ${res.status})`),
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

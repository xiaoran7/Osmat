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
  unsupported?: boolean;
  error?: string;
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
}

export interface RunnerDesktopRpcResult<T> {
  ok: boolean;
  data?: T;
  unsupported?: boolean;
  offline?: boolean;
  status?: number;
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
};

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
    const errCode = typeof raw?.error === 'string' ? raw.error : '';
    const unsupported =
      res.status === 404 ||
      res.status === 501 ||
      errCode === 'host_rpc_unsupported' ||
      errCode === 'unsupported_platform' ||
      errCode === 'NOT_IMPLEMENTED';
    const offline = res.status === 503 || errCode === 'runner_offline';
    const fallbackMessage = unsupported
      ? '该工作站的 osmat-runner 版本较旧，升级本机 Osmat 后即可通过 Runner 通道零配置远控'
      : offline
        ? '目标工作站当前离线或 Runner 通道未就绪，请确认电脑端 Osmat 已运行'
        : (typeof raw?.message === 'string' && raw.message) || errCode || `远控请求失败 (HTTP ${res.status})`;
    return {
      ok: false,
      unsupported,
      offline,
      status: res.status,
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
): Promise<RunnerDesktopRpcResult<{ focused: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'focus_window', hwnd });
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
): Promise<RunnerDesktopRpcResult<{ applied: boolean }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, {
    action: 'input',
    ...input,
  });
  if (!res.ok) return { ...res, data: undefined };
  if ((res.data?.dispatched ?? res.data?.applied) !== true) {
    return { ok: false, status: res.status, error: '工作站未确认输入，请核对电脑上的内容' };
  }
  return { ok: true, status: res.status, data: { applied: true } };
}

export async function openRunnerLocalPage(runnerId: string, url: string, signal: AbortSignal) {
  return callRunnerDesktopRpc<{ opened: boolean }>(runnerId, { action: 'open_local_page', url }, signal);
}

export async function readRunnerDesktopClipboard(
  runnerId: string,
): Promise<RunnerDesktopRpcResult<{ text: string }>> {
  const res = await callRunnerDesktopRpc<Record<string, unknown>>(runnerId, { action: 'clipboard_get' });
  if (!res.ok) return { ...res, data: undefined };
  return {
    ok: true,
    status: res.status,
    data: { text: typeof res.data?.text === 'string' ? res.data.text : '' },
  };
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
  return { ok: true, status: res.status, data: { written: Boolean(res.data?.written ?? true) } };
}

export const DEFAULT_TELEMETRY_STALE_AFTER_MS = 30_000;

export interface TelemetryFreshness {
  sampledAtMs: number | null;
  ageMs: number | null;
  staleAfterMs: number;
  isStale: boolean;
  cached: boolean;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function optNonNeg(value: unknown): number | null {
  const n = optFinite(value);
  return n !== null && n >= 0 ? n : null;
}

function optPct(value: unknown): number | null {
  const n = optFinite(value);
  return n !== null && n >= 0 ? Math.min(100, n) : null;
}

function round1Pct(used: number, total: number): number {
  return Math.round(Math.max(0, Math.min(100, (used / total) * 100)) * 10) / 10;
}

function normalizeSource(
  raw: unknown,
  fallback: DeviceSystemSnapshot['source'],
): DeviceSystemSnapshot['source'] {
  if (raw === 'osmat-win-driver' || raw === 'osmat-node' || raw === 'agenthub-runner') {
    return raw;
  }
  return fallback;
}

export function normalizeDeviceSystemSnapshot(
  raw: unknown,
  defaultSource: DeviceSystemSnapshot['source'] = 'agenthub-runner',
): DeviceSystemSnapshot | null {
  const root = asObj(raw);
  if (!root || root.ok === false) return null;
  const cpuRaw = asObj(root.cpu);
  if (!cpuRaw) return null;
  const memRaw = asObj(root.memory) ?? {};
  const diskRaw = asObj(root.disk) ?? {};
  const powerRaw = asObj(root.power) ?? {};
  const versionRaw = asObj(root.version) ?? {};

  const memTotal = optNonNeg(memRaw.totalBytes ?? memRaw.total_bytes);
  const hasMem = memTotal !== null && memTotal > 0;
  const memAvailRaw = hasMem ? optNonNeg(memRaw.availableBytes ?? memRaw.available_bytes) : null;
  const memAvail = hasMem && memAvailRaw !== null ? Math.min(memAvailRaw, memTotal) : null;
  const memUsedRaw = hasMem ? optNonNeg(memRaw.usedBytes ?? memRaw.used_bytes) : null;
  const memUsed = hasMem
    ? (memUsedRaw !== null ? Math.min(memUsedRaw, memTotal) : memAvail !== null ? Math.max(0, memTotal - memAvail) : null)
    : null;
  const memPctRaw = hasMem ? optPct(memRaw.usedPct ?? memRaw.used_pct) : null;
  const memPct = hasMem ? (memPctRaw ?? (memUsed !== null ? round1Pct(memUsed, memTotal) : null)) : null;

  const diskTotal = optNonNeg(diskRaw.totalBytes ?? diskRaw.total_bytes);
  const hasDisk = diskTotal !== null && diskTotal > 0;
  const diskFreeRaw = hasDisk ? optNonNeg(diskRaw.freeBytes ?? diskRaw.free_bytes) : null;
  const diskFree = hasDisk && diskFreeRaw !== null ? Math.min(diskFreeRaw, diskTotal) : null;
  const diskUsedRaw = hasDisk ? optNonNeg(diskRaw.usedBytes ?? diskRaw.used_bytes) : null;
  const diskUsed = hasDisk
    ? (diskUsedRaw !== null ? Math.min(diskUsedRaw, diskTotal) : diskFree !== null ? Math.max(0, diskTotal - diskFree) : null)
    : null;
  const diskPctRaw = hasDisk ? optPct(diskRaw.usedPct ?? diskRaw.used_pct) : null;
  const diskPct = hasDisk ? (diskPctRaw ?? (diskUsed !== null ? round1Pct(diskUsed, diskTotal) : null)) : null;

  const rawSampledAt = typeof root.sampledAt === 'string'
    ? root.sampledAt.trim()
    : typeof root.sampled_at === 'string'
      ? root.sampled_at.trim()
      : '';
  const sampledAt = rawSampledAt && Number.isFinite(Date.parse(rawSampledAt)) ? rawSampledAt : '';
  const staleAfterMs = optNonNeg(root.staleAfterMs ?? root.stale_after_ms);
  const cached = typeof root.cached === 'boolean' ? root.cached : undefined;

  const logicalCoresRaw = optFinite(cpuRaw.logicalCores ?? cpuRaw.logical_cores);
  const physicalCoresRaw = optFinite(cpuRaw.physicalCores ?? cpuRaw.physical_cores);
  const versionComp =
    versionRaw.component === 'agenthub-runner' ||
    versionRaw.component === 'osmat-server' ||
    versionRaw.component === 'osmat-desktop'
      ? versionRaw.component
      : defaultSource === 'agenthub-runner'
        ? 'agenthub-runner'
        : 'osmat-server';

  return {
    ok: true,
    source: normalizeSource(root.source, defaultSource),
    hostname: typeof root.hostname === 'string' ? root.hostname : '',
    osName: typeof root.osName === 'string' ? root.osName : (typeof root.os_name === 'string' ? root.os_name : ''),
    osVersion: typeof root.osVersion === 'string' ? root.osVersion : (typeof root.os_version === 'string' ? root.os_version : ''),
    arch: typeof root.arch === 'string' ? root.arch : '',
    activityState:
      root.activityState === 'active' || root.activityState === 'idle'
        ? root.activityState
        : root.activity_state === 'active' || root.activity_state === 'idle'
          ? root.activity_state
          : 'unknown',
    idleSeconds: optNonNeg(root.idleSeconds ?? root.idle_seconds),
    power: {
      source: powerRaw.source === 'ac' || powerRaw.source === 'battery' ? powerRaw.source : 'unknown',
      batteryPct: optPct(powerRaw.batteryPct ?? powerRaw.battery_pct),
      charging: typeof powerRaw.charging === 'boolean' ? powerRaw.charging : null,
    },
    cpu: {
      model: typeof cpuRaw.model === 'string' ? cpuRaw.model : '',
      logicalCores: logicalCoresRaw !== null && logicalCoresRaw >= 1 ? Math.round(logicalCoresRaw) : 1,
      ...(physicalCoresRaw !== null && physicalCoresRaw >= 1 ? { physicalCores: Math.round(physicalCoresRaw) } : {}),
      usagePct: optPct(cpuRaw.usagePct ?? cpuRaw.usage_pct),
    },
    memory: {
      totalBytes: hasMem ? memTotal : null,
      availableBytes: memAvail,
      usedBytes: memUsed,
      usedPct: memPct,
    },
    disk: {
      mount: typeof diskRaw.mount === 'string' ? diskRaw.mount : '',
      totalBytes: hasDisk ? diskTotal : null,
      freeBytes: diskFree,
      usedBytes: diskUsed,
      usedPct: diskPct,
    },
    version: {
      component: versionComp,
      currentVersion:
        typeof versionRaw.currentVersion === 'string'
          ? versionRaw.currentVersion
          : typeof versionRaw.current_version === 'string'
            ? versionRaw.current_version
            : '',
      latestVersion:
        typeof versionRaw.latestVersion === 'string'
          ? versionRaw.latestVersion
          : versionRaw.latestVersion === null
            ? null
            : undefined,
      upToDate: typeof versionRaw.upToDate === 'boolean' ? versionRaw.upToDate : versionRaw.upToDate === null ? null : undefined,
    },
    ...(root.remoteDesktop && typeof root.remoteDesktop === 'object'
      ? { remoteDesktop: root.remoteDesktop as DeviceSystemSnapshot['remoteDesktop'] }
      : {}),
    sampledAt,
    ...(cached !== undefined ? { cached } : {}),
    ...(staleAfterMs !== null && staleAfterMs > 0 ? { staleAfterMs } : {}),
  };
}

export function getTelemetryFreshness(
  snapshot: Pick<DeviceSystemSnapshot, 'sampledAt' | 'cached' | 'staleAfterMs'>,
  nowMs = Date.now(),
): TelemetryFreshness {
  const staleAfterMs =
    typeof snapshot.staleAfterMs === 'number' && Number.isFinite(snapshot.staleAfterMs) && snapshot.staleAfterMs > 0
      ? snapshot.staleAfterMs
      : DEFAULT_TELEMETRY_STALE_AFTER_MS;
  const parsed = snapshot.sampledAt ? Date.parse(snapshot.sampledAt) : Number.NaN;
  const sampledAtMs = Number.isFinite(parsed) ? parsed : null;
  const ageMs = sampledAtMs !== null ? Math.max(0, nowMs - sampledAtMs) : null;
  return {
    sampledAtMs,
    ageMs,
    staleAfterMs,
    isStale: ageMs !== null && ageMs >= staleAfterMs,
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
  try {
    const url = resolveHubApiUrl(`/v1/desktop/system-status${force ? '?force=1' : ''}`);
    const res = await fetch(url, withAndroidLoopbackAuth(url, signal ? { signal } : undefined));
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && data) {
      const normalized = normalizeDeviceSystemSnapshot(data, 'osmat-node');
      if (normalized) {
        return { ok: true, snapshot: normalized };
      }
    }
    return {
      ok: false,
      snapshot: null,
      unsupported: res.status === 501 || res.status === 404,
      error: (data && typeof data.message === 'string' && data.message) || `无法读取本机状态 (HTTP ${res.status})`,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, snapshot: null, error: 'aborted' };
    }
    return {
      ok: false,
      snapshot: null,
      error: err instanceof Error ? err.message : '无法连接本机状态服务',
    };
  }
}

export async function fetchRemoteRunnerSystemStatus(
  runnerId: string,
  force = false,
  signal?: AbortSignal,
): Promise<FetchDeviceTelemetryResult> {
  try {
    const path = `/v3/remote/runners/${encodeURIComponent(runnerId)}/system${force ? '?force=1' : ''}`;
    const url = resolveHubApiUrl(path);
    const res = await fetch(url, withAndroidLoopbackAuth(url, signal ? { signal } : undefined));
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && raw) {
      const normalized = normalizeDeviceSystemSnapshot(raw.system ?? raw, 'agenthub-runner');
      if (normalized) {
        return { ok: true, snapshot: normalized };
      }
    }
    const errCode = typeof raw?.error === 'string' ? raw.error : '';
    const unsupported =
      res.status === 404 ||
      res.status === 501 ||
      errCode === 'host_rpc_unsupported' ||
      errCode === 'unsupported_insights_action' ||
      errCode === 'NOT_IMPLEMENTED';
    return {
      ok: false,
      snapshot: null,
      unsupported,
      error: unsupported
        ? '该工作站的 osmat-runner 暂未上报硬件遥测，升级本机 Osmat 后即可实时展示 CPU / 内存 / 磁盘'
        : (typeof raw?.message === 'string' ? raw.message : errCode || `查询失败 (HTTP ${res.status})`),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, snapshot: null, error: 'aborted' };
    }
    return {
      ok: false,
      snapshot: null,
      error: err instanceof Error ? err.message : '网络异常，无法读取设备状态',
    };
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

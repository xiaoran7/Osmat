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
import { resolveHubApiUrl } from '../state/productApiClient';
import { getDesktopLocalHubOrigin, withAndroidLoopbackAuth } from '../state/productAndroidBridge';
import { invokeTauriCommand, isTauriDesktopHost } from './tauriHostBridge';

export type DesktopTelemetrySource = 'tauri-ipc' | 'http-hub' | 'disconnected';

export function describeWindowGateBadge(win: LiveDesktopWindowInfo): {
  label: string;
  pillClass: string;
} {
  if (win.inSelfSet) return { label: '当前工作台受保护', pillClass: 'pill-muted' };
  if (win.isProtectedBlacklisted || win.normalizedClass === 'ProtectedVaultWindow') {
    return { label: '密码库保护跳过', pillClass: 'pill-danger' };
  }
  if (!win.gateAllowed) return { label: win.blockedReason ?? '系统保护窗口', pillClass: 'pill-muted' };
  if (win.selectedRoute === 'L0_CDP_DOM_Ref') return { label: '浏览器直连', pillClass: 'pill-ok' };
  if (win.selectedRoute === 'L1_UIA_InvokePattern_PrintWindow') {
    return { label: '可免打扰读取', pillClass: 'pill-ok' };
  }
  return { label: '可安全协同', pillClass: 'pill-gold' };
}

export function formatDesktopSourceLabel(source: DesktopTelemetrySource): string {
  if (source === 'tauri-ipc') return '桌面客户端直连';
  if (source === 'http-hub') return '本机服务已连接';
  return '未连接桌面驱动';
}

export interface DesktopSnapshotBundle {
  source: DesktopTelemetrySource;
  hostStatus: DesktopHostDoctorReport | null;
  windows: LiveDesktopWindowInfo[];
}

interface ControlProbe {
  ok: boolean;
  error?: string;
  desktop?: { ok: boolean; error?: string };
  browser?: { ok: boolean; error?: string };
  session?: { state: string; shared?: boolean; tools?: string[] };
}

export async function probeDesktopControl(target?: { runnerId: string; hubSessionId: string } | null): Promise<ControlProbe> {
  const base = isTauriDesktopHost() ? getDesktopLocalHubOrigin() : '';
  const query = target ? '?' + new URLSearchParams({ runnerId: target.runnerId, hubSessionId: target.hubSessionId }) : '';
  const report = await fetchDesktopJson(base + '/v1/desktop/control-status' + query, { method: 'POST' }, 22_000);
  if (report && !Array.isArray(report) && typeof report.ok === 'boolean') {
    return { ...report, ok: report.ok };
  }
  return { ok: false, error: '无法连接本机控制组件，请重试。' };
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

async function fetchDesktopJson(
  path: string,
  init?: RequestInit,
  timeoutMs = 2_400,
): Promise<Record<string, unknown> | unknown[] | null> {
  const url = resolveHubApiUrl(path);
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, withAndroidLoopbackAuth(url, { ...init, signal: ctrl.signal }));
    const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
    if (ctype.includes('application/json')) {
      return (await res.json()) as Record<string, unknown> | unknown[];
    }
  } catch {
    // Unreachable
  } finally {
    window.clearTimeout(timer);
  }
  return null;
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

function unwrapWindowsList(raw: unknown): LiveDesktopWindowInfo[] | null {
  if (Array.isArray(raw)) return raw as LiveDesktopWindowInfo[];
  if (!raw || typeof raw !== 'object') return null;
  const bag = raw as Record<string, unknown>;
  const list = bag.windows ?? bag.items ?? bag.data;
  return Array.isArray(list) ? (list as LiveDesktopWindowInfo[]) : null;
}

export async function fetchDesktopSnapshot(): Promise<DesktopSnapshotBundle> {
  const ipcHost = unwrapHostStatus(
    await tryTauriCandidates(['osmat_desktop_host_status', 'osmat_host_doctor']),
  );
  const ipcWins = unwrapWindowsList(
    await tryTauriCandidates(['osmat_desktop_windows', 'osmat_list_windows']),
  );
  if (ipcHost && ipcWins) {
    return { source: 'tauri-ipc', hostStatus: ipcHost, windows: ipcWins };
  }

  const [httpHostRaw, httpWinsRaw] = await Promise.all([
    fetchDesktopJson('/v1/desktop/host-status'),
    fetchDesktopJson('/v1/desktop/windows'),
  ]);
  const httpHost = unwrapHostStatus(httpHostRaw);
  const httpWins = unwrapWindowsList(httpWinsRaw);
  if (httpHost || httpWins) {
    return {
      source: isTauriDesktopHost() ? 'tauri-ipc' : 'http-hub',
      hostStatus: ipcHost ?? httpHost,
      windows: ipcWins ?? httpWins ?? [],
    };
  }

  return {
    source: 'disconnected',
    hostStatus: ipcHost ?? null,
    windows: ipcWins ?? [],
  };
}

export async function verifyDesktopFloorJob(): Promise<{
  source: DesktopTelemetrySource;
  result: FloorJobVerificationResult | null;
}> {
  const ipc = await tryTauriCandidates<FloorJobVerificationResult>([
    'osmat_verify_floor_job',
    'osmat_floor_job_verify',
  ]);
  if (ipc && typeof ipc.survivingProcessesAfterClose === 'number') {
    return { source: 'tauri-ipc', result: ipc };
  }

  const raw = await fetchDesktopJson(
    '/v1/desktop/floor-job-verify',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    4_000,
  );
  if (raw && !Array.isArray(raw)) {
    const candidate = (raw.result ?? raw.verification ?? raw) as Partial<FloorJobVerificationResult>;
    if (typeof candidate.survivingProcessesAfterClose === 'number') {
      return { source: isTauriDesktopHost() ? 'tauri-ipc' : 'http-hub', result: candidate as FloorJobVerificationResult };
    }
  }

  return { source: 'disconnected', result: null };
}

export async function inspectDesktopWindowUia(
  win: LiveDesktopWindowInfo,
): Promise<DesktopUiaInspectionResult | null> {
  const ipc = await tryTauriCandidates<DesktopUiaInspectionResult>(
    ['osmat_inspect_uia', 'osmat_desktop_inspect_uia'],
    { hwnd: win.hwnd, maxNodes: 12 },
  );
  if (ipc && Array.isArray(ipc.nodes)) return ipc;

  const raw = await fetchDesktopJson('/v1/desktop/inspect-uia', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hwnd: win.hwnd, maxNodes: 12 }),
  });
  if (raw && !Array.isArray(raw)) {
    const candidate = (raw.result ?? raw.inspection ?? raw) as Partial<DesktopUiaInspectionResult>;
    if (Array.isArray(candidate.nodes)) return candidate as DesktopUiaInspectionResult;
  }
  return null;
}

export async function captureDesktopWindowPrint(
  win: LiveDesktopWindowInfo,
): Promise<DesktopPrintWindowResult | null> {
  const ipc = await tryTauriCandidates<DesktopPrintWindowResult>(
    ['osmat_capture_window', 'osmat_print_window'],
    { hwnd: win.hwnd },
  );
  if (ipc && typeof ipc.width === 'number') return ipc;

  const raw = await fetchDesktopJson('/v1/desktop/capture-window', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hwnd: win.hwnd }),
  });
  if (raw && !Array.isArray(raw)) {
    const candidate = (raw.result ?? raw.capture ?? raw) as Partial<DesktopPrintWindowResult>;
    if (typeof candidate.width === 'number') return candidate as DesktopPrintWindowResult;
  }
  return null;
}

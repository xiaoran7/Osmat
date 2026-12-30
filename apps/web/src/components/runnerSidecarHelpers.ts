/**
 * Pure state/fetch/abort helpers for `AgentHubRunnerSidecarCard.tsx`.
 * Extracted to keep both component and helper modules comfortably below the 800-line limit.
 * Author: Tanner
 */
import { getMessages, type OsmatLocale } from '../i18n/messages';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';
import { createBoundedAbort, raceWithAbortSignal } from '../utils/boundedAbort';
import { OSMAT_POWER_RESUMED_EVENT } from '../utils/experienceContinuity';
import type {
  DesktopOsmatRunnerStatus,
  DesktopRunnerActionOutcome,
  DesktopRunnerIpcResult,
} from '../utils/tauriHostBridge';

export { createBoundedAbort, raceWithAbortSignal };

export const RUNNER_STATUS_TIMEOUT_MS = 8_000;
export const RUNNER_ACTION_TIMEOUT_MS = 15_000;

function extractSafeBinaryBasename(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/[\\/]+$/g, '');
  if (!trimmed) return '';
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  const base = segments[segments.length - 1] ?? '';
  if (!base || base === '.' || base === '..' || /^[A-Za-z]:$/.test(base)) return '';
  return base;
}

export function sanitizeRunnerBinaryName(
  binaryName: string | null | undefined,
  binaryPath: string | null | undefined,
): string {
  return extractSafeBinaryBasename(binaryName) || extractSafeBinaryBasename(binaryPath);
}

export function normalizeGatewayUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.host.toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${protocol}//${host}${path}${parsed.search}`.replace(/\/+$/, '');
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

export function isGatewayMismatch(
  boundGateway: string | null | undefined,
  configuredBaseUrl: string | null | undefined,
): boolean {
  const bound = normalizeGatewayUrl(boundGateway);
  const configured = normalizeGatewayUrl(configuredBaseUrl);
  return Boolean(bound && configured && bound !== configured);
}

export function resolveRunnerStateBadge(
  status: DesktopOsmatRunnerStatus | null,
  locale: OsmatLocale = 'zh',
): { cls: string; label: string } {
  const m = getMessages(locale);
  if (status?.portOccupiedByOther) {
    return { cls: 'pill-warn', label: m.ahRunnerPortConflict };
  }
  if (status?.hostNotRunning) {
    return { cls: 'pill-warn', label: m.ahRunnerHostNotRunning };
  }
  if (status?.runnerStarting) {
    return { cls: 'pill-warn', label: m.ahRunnerStarting };
  }
  if (status?.state === 'managed_running') {
    if (status.remoteConnected === false) {
      return { cls: 'pill-warn', label: m.ahRunnerLocalOffline };
    }
    return { cls: 'pill-ok', label: m.ahRunnerManagedRunning };
  }
  if (status?.state === 'external_running') {
    if (status.remoteConnected === false) {
      return { cls: 'pill-warn', label: m.ahRunnerExternalOffline };
    }
    return { cls: 'pill-warn', label: m.ahRunnerExternalRunning };
  }
  if (status?.state === 'stopped') {
    return { cls: 'pill-muted', label: m.ahRunnerStopped };
  }
  return { cls: 'pill-danger', label: m.ahRunnerMissing };
}

export interface RunnerBindActionState {
  forceRebind: boolean;
  idleLabel: string;
  busyLabel: string;
}

export function mergeHubAccountBindingStatus(
  base: DesktopOsmatRunnerStatus,
  hubStatus:
    | Partial<Pick<DesktopOsmatRunnerStatus, 'accountBindingConfirmed' | 'accountBindingMismatch'>>
    | null
    | undefined,
): DesktopOsmatRunnerStatus {
  if (!hubStatus) return base;
  const next: DesktopOsmatRunnerStatus = { ...base };
  if (typeof hubStatus.accountBindingConfirmed === 'boolean') {
    next.accountBindingConfirmed = hubStatus.accountBindingConfirmed;
  }
  if (typeof hubStatus.accountBindingMismatch === 'boolean') {
    next.accountBindingMismatch = hubStatus.accountBindingMismatch;
  }
  return next;
}

export async function enrichTauriRunnerStatusWithHubBinding(
  nativeStatus: DesktopOsmatRunnerStatus,
  options: {
    hasAgentHubAuth: boolean;
    agentHubBaseUrl: string;
    signal: AbortSignal;
  },
): Promise<DesktopOsmatRunnerStatus> {
  if (
    !options.hasAgentHubAuth ||
    !nativeStatus.boundGateway ||
    isGatewayMismatch(nativeStatus.boundGateway, options.agentHubBaseUrl) ||
    typeof nativeStatus.accountBindingMismatch === 'boolean'
  ) {
    return nativeStatus;
  }
  try {
    const hubRes = await fetchWithAndroidLoopbackAuth(
      resolveHubApiUrl('/v1/desktop/osmat-runner/status'),
      { signal: options.signal },
    );
    const hubData = (await raceWithAbortSignal(hubRes.json(), options.signal).catch(() => null)) as {
      runner?: DesktopOsmatRunnerStatus;
    } | null;
    if (hubRes.ok && hubData?.runner) {
      return mergeHubAccountBindingStatus(nativeStatus, hubData.runner);
    }
  } catch {
    // Best-effort account mismatch merge; preserve Tauri IPC status.
  }
  return nativeStatus;
}

export function resolveRunnerBindAction(
  status: DesktopOsmatRunnerStatus | null,
  hasAgentHubAuth: boolean | undefined,
  configuredBaseUrl: string | null | undefined,
  locale: OsmatLocale = 'zh',
): RunnerBindActionState | null {
  if (!hasAgentHubAuth || !status) return null;
  const m = getMessages(locale);
  if (!status.boundGateway) {
    return { forceRebind: false, idleLabel: m.ahRunnerBindIdle, busyLabel: m.ahRunnerBindBusy };
  }
  if (
    isGatewayMismatch(status.boundGateway, configuredBaseUrl) ||
    status.remoteConnected === false ||
    status.accountBindingMismatch === true ||
    status.accountBindingConfirmed === false
  ) {
    return { forceRebind: true, idleLabel: m.ahRunnerRebindIdle, busyLabel: m.ahRunnerRebindBusy };
  }
  return null;
}

export function subscribeWakeRefresh(onResume: () => void): () => void {
  const doc = typeof document !== 'undefined' ? document : null;
  const win = typeof window !== 'undefined' ? window : null;
  const handleResume = () => {
    if (doc && doc.visibilityState !== 'visible') return;
    onResume();
  };
  doc?.addEventListener?.('visibilitychange', handleResume);
  win?.addEventListener?.('online', handleResume);
  win?.addEventListener?.(OSMAT_POWER_RESUMED_EVENT, handleResume);
  return () => {
    doc?.removeEventListener?.('visibilitychange', handleResume);
    win?.removeEventListener?.('online', handleResume);
    win?.removeEventListener?.(OSMAT_POWER_RESUMED_EVENT, handleResume);
  };
}

export function formatLocalClockTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export async function requestAutoBindRunner(
  forceRebind: boolean,
  fetchImpl: typeof fetch = fetch,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{
  ok: boolean;
  statusCode: number;
  status?: DesktopOsmatRunnerStatus;
  message?: string;
  error?: string;
}> {
  const url = resolveHubApiUrl('/v1/desktop/osmat-runner/auto-bind');
  const bound = createBoundedAbort(options?.timeoutMs ?? RUNNER_ACTION_TIMEOUT_MS, options?.signal);
  try {
    const res = await fetchWithAndroidLoopbackAuth(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(forceRebind ? { forceRebind: true } : {}),
        signal: bound.ctrl.signal,
      },
      (targetUrl, init) => fetchImpl(targetUrl, init),
    );
    const data = (await raceWithAbortSignal(res.json(), bound.ctrl.signal).catch((jsonErr) => {
      if (bound.ctrl.signal.aborted || bound.isTimedOut()) throw jsonErr;
      return {};
    })) as {
      ok?: boolean;
      status?: DesktopOsmatRunnerStatus;
      message?: string;
      error?: string;
    };
    return {
      ok: res.ok && data.ok !== false,
      statusCode: res.status,
      status: data.status,
      message: data.message,
      error: data.error,
    };
  } finally {
    bound.cleanup();
  }
}

export interface AutoBindRunnerDeps {
  inTauri: boolean;
  currentStatus: DesktopOsmatRunnerStatus | null;
  workspacePath?: string;
  forceRebind: boolean;
  locale?: OsmatLocale;
  startDesktopRunner: (
    workspacePath?: string,
  ) => Promise<DesktopRunnerIpcResult<DesktopRunnerActionOutcome> | DesktopRunnerActionOutcome | null>;
  requestAutoBind: (forceRebind: boolean) => Promise<Awaited<ReturnType<typeof requestAutoBindRunner>>>;
  setStatus: (status: DesktopOsmatRunnerStatus) => void;
  loadStatus: () => Promise<void>;
  pushToast: (message: string) => void;
}

export async function executeAutoBindRunner(deps: AutoBindRunnerDeps): Promise<boolean> {
  const {
    inTauri,
    currentStatus,
    workspacePath,
    forceRebind,
    locale = 'zh',
    startDesktopRunner,
    requestAutoBind,
    setStatus,
    loadStatus,
    pushToast,
  } = deps;
  const m = getMessages(locale);
  if (inTauri && !currentStatus?.running) {
    const started = await startDesktopRunner(workspacePath);
    if (started && 'data' in started) {
      if (started.data.status) setStatus(started.data.status);
      if (!started.data.ok || !started.data.status.running) {
        pushToast(started.data.message || started.data.error || m.ahRunnerStartFailed);
        return false;
      }
    } else if (started && !started.ok && !('status' in started)) {
      pushToast(m.ahRunnerStartErrToast(started.error || m.ahRunnerDesktopCallErr));
      return false;
    } else {
      if (started?.status) setStatus(started.status);
      if (!started || !started.ok || !started.status.running) {
        pushToast(started?.message || started?.error || m.ahRunnerStartFailed);
        return false;
      }
    }
  }
  const data = await requestAutoBind(forceRebind);
  if (inTauri) {
    await loadStatus();
  } else if (data.status) {
    setStatus(data.status);
  } else {
    await loadStatus();
  }
  pushToast(
    data.message ??
      data.error ??
      (data.ok
        ? forceRebind
          ? m.ahRunnerReboundToast
          : m.ahRunnerBoundToast
        : m.ahRunnerBindHttpFailed(data.statusCode)),
  );
  return data.ok;
}

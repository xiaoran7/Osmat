/**
 * Osmat v2.6.3 — Integrated Desktop `osmat-runner` Lifecycle Control Card (`AgentHubRunnerSidecarCard.tsx`).
 * - Inside Windows Tauri (`isTauriDesktopHost`), talks directly to Rust `runner_runtime` IPC (`FloorJobCage` supervised,
 *   auto-starts with Osmat, supports silent headless-tray login startup & lossless `~/.agenthub/` -> `~/.Osmat/runner/` migration).
 * - In standalone Web/Server mode, falls back cleanly to `/v1/desktop/osmat-runner/{status,start,stop,migrate-legacy}`.
 * - Strictly adopts any already-running external legacy `agenthub-runner` read-only without port collisions.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import '../i18n/registerAgentHubPanelMessages';
import { getMessages, useI18n, type OsmatLocale } from '../i18n/messages';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { WindowsControlPanel } from './WindowsControlPanel';
import {
  getDesktopOsmatRunnerStatusResult,
  isTauriDesktopHost,
  migrateDesktopLegacyRunnerConfig,
  setDesktopLaunchAtLogin,
  setDesktopRunnerAutoStart,
  startDesktopOsmatRunner,
  stopDesktopOsmatRunner,
  takeoverDesktopLegacyRunner,
  type DesktopOsmatRunnerStatus,
  type DesktopRunnerActionOutcome,
  type DesktopRunnerIpcResult,
} from '../utils/tauriHostBridge';
import { IconAlertFence, IconCheck, IconMonitor, IconPlay, IconRefresh, IconStop } from './Icons';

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
  if (isGatewayMismatch(status.boundGateway, configuredBaseUrl) || status.remoteConnected === false) {
    return { forceRebind: true, idleLabel: m.ahRunnerRebindIdle, busyLabel: m.ahRunnerRebindBusy };
  }
  return null;
}

export async function requestAutoBindRunner(
  forceRebind: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  ok: boolean;
  statusCode: number;
  status?: DesktopOsmatRunnerStatus;
  message?: string;
  error?: string;
}> {
  const url = resolveHubApiUrl('/v1/desktop/osmat-runner/auto-bind');
  const res = await fetchImpl(
    url,
    withAndroidLoopbackAuth(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(forceRebind ? { forceRebind: true } : {}),
    }),
  );
  const data = (await res.json().catch(() => ({}))) as {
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

export async function executeAutoBindRunner(deps: AutoBindRunnerDeps): Promise<void> {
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
        return;
      }
    } else if (started && !started.ok && !('status' in started)) {
      pushToast(m.ahRunnerStartErrToast(started.error || m.ahRunnerDesktopCallErr));
      return;
    } else {
      if (started?.status) setStatus(started.status);
      if (!started || !started.ok || !started.status.running) {
        pushToast(started?.message || started?.error || m.ahRunnerStartFailed);
        return;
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
}

const RUNNER_STATUS_TIMEOUT_MS = 8_000;

function formatLocalClockTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

export function AgentHubRunnerSidecarCard({
  store,
  target,
  onInspectLocalHost,
}: {
  store: OsmatProductStore;
  target?: { runnerId: string; hubSessionId: string } | null;
  onInspectLocalHost?: (deviceName: string) => void;
}) {
  const { locale, m } = useI18n();
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [status, setStatus] = useState<DesktopOsmatRunnerStatus | null>(null);
  const [sampledAt, setSampledAt] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const inTauri = isTauriDesktopHost();

  const applyFreshStatus = useCallback((next: DesktopOsmatRunnerStatus) => {
    setStatus(next);
    setSampledAt(Date.now());
    setErrorMsg('');
  }, []);

  const isAndroidStandalone =
    store.connectionMode === 'android-standalone' ||
    (store.hostCapabilities.platform === 'android' && store.connectionMode !== 'server-hub');

  const loadStatus = useCallback(async () => {
    if (isAndroidStandalone) return;
    loadAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    const seq = ++loadSeqRef.current;
    let timedOut = false;
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, RUNNER_STATUS_TIMEOUT_MS);
    setLoading(true);
    try {
      if (inTauri) {
        const nativeRes = await raceWithAbortSignal(getDesktopOsmatRunnerStatusResult(), ctrl.signal);
        if (!mountedRef.current || ctrl.signal.aborted || seq !== loadSeqRef.current) return;
        if (nativeRes.ok) {
          applyFreshStatus(nativeRes.data);
        } else {
          setErrorMsg(m.ahRunnerDesktopStatusErr(nativeRes.error || m.ahRunnerDesktopCallErr));
        }
        return;
      }
      const url = resolveHubApiUrl('/v1/desktop/osmat-runner/status');
      const res = await fetch(url, withAndroidLoopbackAuth(url, { signal: ctrl.signal }));
      const data = (await raceWithAbortSignal(res.json(), ctrl.signal).catch((jsonErr) => {
        if (ctrl.signal.aborted || timedOut) throw jsonErr;
        return null;
      })) as {
        ok?: boolean;
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
      } | null;
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (timedOut) {
        setErrorMsg(m.ahRunnerStatusTimeout);
        return;
      }
      if (ctrl.signal.aborted) return;
      if (res.ok && data?.runner) {
        applyFreshStatus(data.runner);
      } else {
        setErrorMsg(data?.message ?? m.ahRunnerQueryFailed(res.status));
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (ctrl.signal.aborted && !timedOut) return;
      if (timedOut) {
        setErrorMsg(m.ahRunnerStatusTimeout);
        return;
      }
      const raw = err instanceof Error ? err.message : '';
      const isNetErr = /failed to fetch|networkerror|load failed/i.test(raw);
      setErrorMsg(
        isNetErr
          ? m.ahRunnerLocalServiceDisconnected
          : raw || m.ahRunnerLocalServiceUnreachable,
      );
    } finally {
      globalThis.clearTimeout(timer);
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [applyFreshStatus, inTauri, isAndroidStandalone, m]);

  const agentHubAuthFingerprint = store.settings.agentHubAuthFingerprint ?? '';
  const agentHubBaseUrl = store.settings.agentHubBaseUrl ?? '';

  useEffect(() => {
    mountedRef.current = true;
    void loadStatus();
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, [loadStatus, agentHubAuthFingerprint, agentHubBaseUrl]);

  const triggerAction = async (action: 'start' | 'stop') => {
    setActionBusy(true);
    try {
      if (inTauri) {
        const res =
          action === 'start'
            ? await startDesktopOsmatRunner(store.selectedWorkspacePath || undefined)
            : await stopDesktopOsmatRunner();
        if (res.ok) {
          applyFreshStatus(res.data.status);
          store.pushToast(res.data.message);
        } else {
          store.pushToast(
            action === 'start'
              ? m.ahRunnerStartErrToast(res.error || m.ahRunnerDesktopCallErr)
              : m.ahRunnerStopErrToast(res.error || m.ahRunnerDesktopCallErr),
          );
        }
        return;
      }
      const url = resolveHubApiUrl(`/v1/desktop/osmat-runner/${action}`);
      const res = await fetch(
        url,
        withAndroidLoopbackAuth(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspacePath: store.selectedWorkspacePath || undefined }),
        }),
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
        error?: string;
      };
      if (data.runner) applyFreshStatus(data.runner);
      store.pushToast(data.message ?? data.error ?? (res.ok ? m.ahRunnerActionOk : m.ahRunnerActionHttpFailed(res.status)));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(
        action === 'start'
          ? m.ahRunnerStartErrToast(msg || m.ahRunnerLocalUnreachableShort)
          : m.ahRunnerStopErrToast(msg || m.ahRunnerLocalUnreachableShort),
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleAutoBindRunner = async (forceRebind = false) => {
    setActionBusy(true);
    try {
      await executeAutoBindRunner({
        inTauri,
        currentStatus: status,
        workspacePath: store.selectedWorkspacePath || undefined,
        forceRebind,
        locale,
        startDesktopRunner: startDesktopOsmatRunner,
        requestAutoBind: requestAutoBindRunner,
        setStatus: applyFreshStatus,
        loadStatus,
        pushToast: store.pushToast,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(m.ahRunnerBindErrToast(msg || m.ahRunnerLocalUnreachableShort));
    } finally {
      setActionBusy(false);
    }
  };

  const handleMigrateLegacy = async () => {
    setActionBusy(true);
    try {
      if (inTauri) {
        const res = await migrateDesktopLegacyRunnerConfig();
        if (res.ok) {
          applyFreshStatus(res.data.status);
          store.pushToast(res.data.message);
        } else {
          store.pushToast(m.ahRunnerMigrateErrToast(res.error || m.ahRunnerDesktopCallErr));
        }
        return;
      }
      const url = resolveHubApiUrl('/v1/desktop/osmat-runner/migrate-legacy');
      const res = await fetch(url, withAndroidLoopbackAuth(url, { method: 'POST' }));
      const data = (await res.json().catch(() => ({}))) as {
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
      };
      if (data.runner) applyFreshStatus(data.runner);
      store.pushToast(data.message ?? (res.ok ? m.ahRunnerMigratedToast : m.ahRunnerMigrateFailed));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(m.ahRunnerMigrateErrToast(msg || m.ahRunnerLocalUnreachableShort));
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleAutoStart = async (next: boolean) => {
    if (!inTauri || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await setDesktopRunnerAutoStart(next);
      if (res.ok && res.status) {
        applyFreshStatus(res.status);
        const applied = res.status.autoStartWithOsmat !== false;
        store.pushToast(applied ? m.ahRunnerAutoStartOn : m.ahRunnerAutoStartOff);
      } else {
        store.pushToast(m.ahRunnerAutoStartErr(res.error || m.ahRunnerDesktopCallErr));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(m.ahRunnerAutoStartErr(msg || m.ahRunnerDesktopCallErr));
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleLoginAutostart = async (next: boolean) => {
    if (!inTauri || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await setDesktopLaunchAtLogin(next);
      if (res.ok) {
        setStatus((prev) => (prev ? { ...prev, launchAtLogin: res.enabled } : prev));
        store.pushToast(res.enabled ? m.ahRunnerLoginAutostartOn : m.ahRunnerLoginAutostartOff);
      } else {
        store.pushToast(m.ahRunnerLoginAutostartErr(res.error || m.ahRunnerDesktopCallErr));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(m.ahRunnerLoginAutostartErr(msg || m.ahRunnerDesktopCallErr));
    } finally {
      setActionBusy(false);
    }
  };

  const handleTakeoverLegacy = async () => {
    if (!inTauri) return;
    setActionBusy(true);
    try {
      const res = await takeoverDesktopLegacyRunner(true);
      if (res.ok) {
        applyFreshStatus(res.data.status);
        store.pushToast(res.data.message);
      } else {
        store.pushToast(m.ahRunnerTakeoverErr(res.error || m.ahRunnerDesktopCallErr));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(m.ahRunnerTakeoverErr(msg || m.ahRunnerDesktopCallErr));
    } finally {
      setActionBusy(false);
    }
  };

  if (isAndroidStandalone) {
    return (
      <div className="stat-tile" style={{ gap: 6 }}>
        <strong style={{ fontSize: 13 }}>{m.ahRunnerPcOnlyTitle}</strong>
        <span className="muted-text" style={{ fontSize: 12.5 }}>
          {m.ahRunnerPcOnlyDesc}
        </span>
      </div>
    );
  }

  const stateBadge = resolveRunnerStateBadge(status, locale);
  const gatewayMismatch = isGatewayMismatch(status?.boundGateway, store.settings.agentHubBaseUrl);
  const configuredGateway = normalizeGatewayUrl(store.settings.agentHubBaseUrl);
  const bindAction = resolveRunnerBindAction(
    status,
    store.settings.hasAgentHubAuth,
    store.settings.agentHubBaseUrl,
    locale,
  );

  const configSourceText =
    status?.configSource === 'osmat-home'
      ? m.ahRunnerConfigOsmatHome
      : status?.configSource === 'agenthub-legacy'
        ? m.ahRunnerConfigLegacy
        : m.ahRunnerConfigPending;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="stat-tile" style={{ gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13.5 }}>{m.ahRunnerCardTitle}</strong>
            {status ? (
              <span className={`pill ${stateBadge.cls}`}>
                {status.running && stateBadge.cls === 'pill-ok' ? (
                  <IconCheck size={11} />
                ) : stateBadge.cls === 'pill-warn' ? (
                  <IconAlertFence size={11} />
                ) : null}
                <span>{stateBadge.label}</span>
              </span>
            ) : null}
          </div>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadStatus()}>
            <IconRefresh size={13} className={loading ? 'is-spinning' : undefined} />
            <span>{loading ? m.ahRunnerChecking : m.ahRefresh}</span>
          </button>
        </div>

        {errorMsg ? (
          <div
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
              padding: '7px 10px',
              borderRadius: 10,
              border: '1px solid var(--danger-border)',
              background: 'var(--danger-tint)',
              color: 'var(--danger-ink)',
              fontSize: 12.5,
              minWidth: 0,
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
              <IconAlertFence size={13} style={{ flexShrink: 0, marginTop: 2 }} />
              <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{errorMsg}</span>
            </span>
            {status && sampledAt !== null ? (
              <span className="pill pill-warn tabular" style={{ flexShrink: 0 }}>
                {m.ahRunnerCachedSampleAt(formatLocalClockTime(sampledAt))}
              </span>
            ) : null}
          </div>
        ) : sampledAt !== null ? (
          <div className="muted-text tabular" style={{ fontSize: 11.5 }}>
            {m.ahRunnerRecentSampleAt(formatLocalClockTime(sampledAt))}
          </div>
        ) : null}

        {status ? (() => {
          const cleanDeviceName = status.deviceName?.trim() || '';
          const cleanDeviceId = status.deviceId?.trim() || '';
          const nodeLabel = cleanDeviceName
            ? (cleanDeviceId ? `${cleanDeviceName} (${cleanDeviceId.slice(-6)})` : cleanDeviceName)
            : cleanDeviceId;
          return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5, minWidth: 0 }}>
            {nodeLabel ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
                <span className="muted-text" style={{ flexShrink: 0 }}>{m.ahRunnerLocalNodeLabel}</span>
                <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{nodeLabel}</span>
              </div>
            ) : null}
            {status.boundGateway ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
                <span className="muted-text" style={{ flexShrink: 0 }}>{m.ahRunnerBoundGatewayLabel}</span>
                <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{status.boundGateway}</span>
              </div>
            ) : null}
            {gatewayMismatch ? (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, color: 'var(--warn-ink)', fontSize: 12, minWidth: 0 }}>
                <IconAlertFence size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  {m.ahRunnerGatewayMismatch(configuredGateway)}
                </span>
              </div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
              <span className="muted-text" style={{ flexShrink: 0 }}>{m.ahRunnerConfigDirLabel}</span>
              <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{configSourceText}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
              <span className="muted-text" style={{ flexShrink: 0 }}>{m.ahRunnerConsoleUrlLabel}</span>
              <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{status.consoleUrl}</span>
            </div>
            {status.binaryPath ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span className="muted-text">{m.ahRunnerBinaryLabel}</span>
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '68%' }} title={status.binaryPath}>
                  {status.binaryName || status.binaryPath}
                </span>
              </div>
            ) : (
              <div className="muted-text" style={{ fontSize: 12 }}>
                {m.ahRunnerMissingBinaryPrefix}<code>runner/osmat-runner.exe</code>{m.ahRunnerMissingBinaryMid}<code>~/.Osmat/runner/</code>{m.ahRunnerMissingBinarySuffix}
              </div>
            )}
            {status.lastError ? (
              <div style={{ color: 'var(--danger-ink)', fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{status.lastError}</div>
            ) : null}
          </div>
          );
        })() : null}

        {inTauri || store.hostCapabilities.platform === 'windows' ? (
          <WindowsControlPanel
            key={[status?.state, status?.pid, target?.runnerId, target?.hubSessionId].join('/')}
            target={target}
          />
        ) : null}
        {inTauri && status ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, borderTop: '1px solid var(--remote-line)' }}>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, fontSize: 12.5, cursor: 'pointer' }}>
              <span>{m.ahRunnerAutoStartCheckbox}</span>
              <input
                type="checkbox"
                checked={status.autoStartWithOsmat !== false}
                disabled={actionBusy}
                onChange={(e) => void handleToggleAutoStart(e.target.checked)}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, fontSize: 12.5, cursor: 'pointer' }}>
              <span>{m.ahRunnerLoginAutostartCheckbox}</span>
              <input
                type="checkbox"
                checked={Boolean(status.launchAtLogin)}
                disabled={actionBusy}
                onChange={(e) => void handleToggleLoginAutostart(e.target.checked)}
              />
            </label>
          </div>
        ) : null}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {status && !status.running ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy || !status.binaryFound || Boolean(status.portOccupiedByOther)}
              onClick={() => void triggerAction('start')}
            >
              <IconPlay size={13} />
              <span>{actionBusy ? m.ahRunnerStarting : m.ahRunnerStartBtn}</span>
            </button>
          ) : null}
          {status?.managedByOsmat ? (
            <button
              type="button"
              className="btn btn-compact btn-danger"
              disabled={actionBusy}
              onClick={() => void triggerAction('stop')}
            >
              <IconStop size={13} />
              <span>{actionBusy ? m.ahRunnerStopping : m.ahRunnerStopBtn}</span>
            </button>
          ) : null}
          {bindAction && status ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy || (!status.running && !status.binaryFound)}
              onClick={() => void handleAutoBindRunner(bindAction.forceRebind)}
            >
              <span>{actionBusy ? bindAction.busyLabel : bindAction.idleLabel}</span>
            </button>
          ) : null}
          {status?.legacyMigrationAvailable ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy}
              onClick={() => void handleMigrateLegacy()}
            >
              <span>{m.ahRunnerMigrateBtn}</span>
            </button>
          ) : null}
          {inTauri &&
          status?.state === 'external_running' &&
          status.binaryFound &&
          status.runningBinaryKind === 'legacy-agenthub-runner' ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy}
              onClick={() => void handleTakeoverLegacy()}
            >
              <span>{actionBusy ? m.ahRunnerSwitching : m.ahRunnerTakeoverBtn}</span>
            </button>
          ) : null}
          {onInspectLocalHost ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={() => onInspectLocalHost(status?.deviceName || m.ahRunnerLocalWorkstationFallback)}
            >
              <IconMonitor size={13} />
              <span>{m.ahRunnerInspectLocalHost}</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

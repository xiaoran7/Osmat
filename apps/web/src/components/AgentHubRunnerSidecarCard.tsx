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
import { useI18n } from '../i18n/messages';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';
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
} from '../utils/tauriHostBridge';
import { IconAlertFence, IconCheck, IconMonitor, IconPlay, IconRefresh, IconStop } from './Icons';
import { SettingsSwitchRow } from './Primitives';
import {
  createBoundedAbort,
  enrichTauriRunnerStatusWithHubBinding,
  executeAutoBindRunner,
  formatLocalClockTime,
  isGatewayMismatch,
  mergeHubAccountBindingStatus,
  normalizeGatewayUrl,
  raceWithAbortSignal,
  requestAutoBindRunner,
  resolveRunnerBindAction,
  resolveRunnerStateBadge,
  RUNNER_ACTION_TIMEOUT_MS,
  RUNNER_STATUS_TIMEOUT_MS,
  sanitizeRunnerBinaryName,
  subscribeWakeRefresh,
} from './runnerSidecarHelpers';

export {
  executeAutoBindRunner,
  isGatewayMismatch,
  normalizeGatewayUrl,
  requestAutoBindRunner,
  resolveRunnerBindAction,
  resolveRunnerStateBadge,
  type AutoBindRunnerDeps,
  type RunnerBindActionState,
} from './runnerSidecarHelpers';

type RunnerBusyAction = 'start' | 'stop' | 'bind' | 'migrate' | 'takeover' | 'autoStart' | 'loginAutostart' | null;

export function AgentHubRunnerSidecarCard({
  store,
  target,
  onInspectLocalHost,
  onRunnerMutated,
}: {
  store: OsmatProductStore;
  target?: { runnerId: string; hubSessionId: string } | null;
  onInspectLocalHost?: (deviceName: string) => void;
  onRunnerMutated?: () => void | Promise<void>;
}) {
  const { locale, m } = useI18n();
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<RunnerBusyAction>(null);
  const actionBusy = busyAction !== null;
  const [status, setStatus] = useState<DesktopOsmatRunnerStatus | null>(null);
  const [sampledAt, setSampledAt] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const actionAbortsRef = useRef<Set<AbortController>>(new Set());
  const onRunnerMutatedRef = useRef(onRunnerMutated);
  onRunnerMutatedRef.current = onRunnerMutated;
  const notifyRunnerMutated = () => {
    void Promise.resolve(onRunnerMutatedRef.current?.()).catch(() => undefined);
  };
  const inTauri = isTauriDesktopHost();

  const applyFreshStatus = useCallback((next: DesktopOsmatRunnerStatus) => {
    setStatus(next);
    setSampledAt(Date.now());
    setErrorMsg('');
  }, []);

  const isAndroidStandalone =
    store.connectionMode === 'android-standalone' ||
    (store.hostCapabilities.platform === 'android' && store.connectionMode !== 'server-hub');
  const hasAgentHubAuth = Boolean(store.settings.hasAgentHubAuth);
  const agentHubAuthFingerprint = store.settings.agentHubAuthFingerprint ?? '';
  const agentHubBaseUrl = store.settings.agentHubBaseUrl ?? '';

  const applyTauriStatus = useCallback(
    async (next: DesktopOsmatRunnerStatus, signal: AbortSignal, isStillCurrent: () => boolean) => {
      applyFreshStatus(next);
      const merged = await enrichTauriRunnerStatusWithHubBinding(next, {
        hasAgentHubAuth,
        agentHubBaseUrl,
        signal,
      });
      if (mountedRef.current && !signal.aborted && isStillCurrent() && merged !== next) {
        setStatus((prev) => (prev ? mergeHubAccountBindingStatus(prev, merged) : prev));
      }
    },
    [agentHubBaseUrl, applyFreshStatus, hasAgentHubAuth],
  );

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
          await applyTauriStatus(nativeRes.data, ctrl.signal, () => seq === loadSeqRef.current);
        } else {
          setErrorMsg(m.ahRunnerDesktopStatusErr(nativeRes.error || m.ahRunnerDesktopCallErr));
        }
        return;
      }
      const url = resolveHubApiUrl('/v1/desktop/osmat-runner/status');
      const res = await fetchWithAndroidLoopbackAuth(url, { signal: ctrl.signal });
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
  }, [applyFreshStatus, applyTauriStatus, inTauri, isAndroidStandalone, m]);

  useEffect(() => {
    mountedRef.current = true;
    void loadStatus();
    const unsubscribeWake = isAndroidStandalone
      ? undefined
      : subscribeWakeRefresh(() => {
          void loadStatus();
        });
    return () => {
      mountedRef.current = false;
      unsubscribeWake?.();
      loadAbortRef.current?.abort();
      for (const ctrl of actionAbortsRef.current) ctrl.abort();
      actionAbortsRef.current.clear();
    };
  }, [loadStatus, agentHubAuthFingerprint, agentHubBaseUrl, isAndroidStandalone]);

  const invalidatePendingLoad = () => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadSeqRef.current += 1;
    setLoading(false);
    return loadSeqRef.current;
  };

  const beginActionAbort = () => {
    const bound = createBoundedAbort(RUNNER_ACTION_TIMEOUT_MS);
    actionAbortsRef.current.add(bound.ctrl);
    return {
      ...bound,
      cleanup: () => {
        bound.cleanup();
        actionAbortsRef.current.delete(bound.ctrl);
      },
    };
  };

  const triggerAction = async (action: 'start' | 'stop') => {
    const actionSeq = invalidatePendingLoad();
    setBusyAction(action);
    const bound = beginActionAbort();
    try {
      if (inTauri) {
        const res = await raceWithAbortSignal(
          action === 'start'
            ? startDesktopOsmatRunner(store.selectedWorkspacePath || undefined)
            : stopDesktopOsmatRunner(),
          bound.ctrl.signal,
        );
        if (!mountedRef.current || bound.ctrl.signal.aborted) return;
        if (res.ok) {
          store.pushToast(res.data.message);
          if (res.data.ok !== false) notifyRunnerMutated();
          await applyTauriStatus(res.data.status, bound.ctrl.signal, () => actionSeq === loadSeqRef.current);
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
      const res = await fetchWithAndroidLoopbackAuth(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: store.selectedWorkspacePath || undefined }),
        signal: bound.ctrl.signal,
      });
      const data = (await raceWithAbortSignal(res.json(), bound.ctrl.signal).catch((jsonErr) => {
        if (bound.ctrl.signal.aborted || bound.isTimedOut()) throw jsonErr;
        return {};
      })) as {
        ok?: boolean;
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
        error?: string;
      };
      if (!mountedRef.current || bound.ctrl.signal.aborted) return;
      if (data.runner) applyFreshStatus(data.runner);
      store.pushToast(data.message ?? data.error ?? (res.ok ? m.ahRunnerActionOk : m.ahRunnerActionHttpFailed(res.status)));
      if (res.ok && data.ok !== false) notifyRunnerMutated();
    } catch (err) {
      if (!mountedRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      const msg = bound.isTimedOut()
        ? m.ahRunnerStatusTimeout
        : (err instanceof Error ? err.message : String(err));
      store.pushToast(
        action === 'start'
          ? m.ahRunnerStartErrToast(msg || m.ahRunnerLocalUnreachableShort)
          : m.ahRunnerStopErrToast(msg || m.ahRunnerLocalUnreachableShort),
      );
    } finally {
      bound.cleanup();
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleAutoBindRunner = async (forceRebind = false) => {
    invalidatePendingLoad();
    setBusyAction('bind');
    const bound = beginActionAbort();
    try {
      const boundOk = await executeAutoBindRunner({
        inTauri,
        currentStatus: status,
        workspacePath: store.selectedWorkspacePath || undefined,
        forceRebind,
        locale,
        startDesktopRunner: (wp) => raceWithAbortSignal(startDesktopOsmatRunner(wp), bound.ctrl.signal),
        requestAutoBind: (rebind) => requestAutoBindRunner(rebind, fetch, { signal: bound.ctrl.signal }),
        setStatus: (next) => { if (mountedRef.current && !bound.ctrl.signal.aborted) applyFreshStatus(next); },
        loadStatus,
        pushToast: (msg) => { if (mountedRef.current && !bound.ctrl.signal.aborted) store.pushToast(msg); },
      });
      if (boundOk && mountedRef.current && !bound.ctrl.signal.aborted) notifyRunnerMutated();
    } catch (err) {
      if (!mountedRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      const msg = bound.isTimedOut()
        ? m.ahRunnerStatusTimeout
        : (err instanceof Error ? err.message : String(err));
      store.pushToast(m.ahRunnerBindErrToast(msg || m.ahRunnerLocalUnreachableShort));
    } finally {
      bound.cleanup();
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleMigrateLegacy = async () => {
    const actionSeq = invalidatePendingLoad();
    setBusyAction('migrate');
    const bound = beginActionAbort();
    try {
      if (inTauri) {
        const res = await raceWithAbortSignal(migrateDesktopLegacyRunnerConfig(), bound.ctrl.signal);
        if (!mountedRef.current || bound.ctrl.signal.aborted) return;
        if (res.ok) {
          store.pushToast(res.data.message);
          if (res.data.ok !== false) notifyRunnerMutated();
          await applyTauriStatus(res.data.status, bound.ctrl.signal, () => actionSeq === loadSeqRef.current);
        } else {
          store.pushToast(m.ahRunnerMigrateErrToast(res.error || m.ahRunnerDesktopCallErr));
        }
        return;
      }
      const url = resolveHubApiUrl('/v1/desktop/osmat-runner/migrate-legacy');
      const res = await fetchWithAndroidLoopbackAuth(url, { method: 'POST', signal: bound.ctrl.signal });
      const data = (await raceWithAbortSignal(res.json(), bound.ctrl.signal).catch((jsonErr) => {
        if (bound.ctrl.signal.aborted || bound.isTimedOut()) throw jsonErr;
        return {};
      })) as {
        ok?: boolean;
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
      };
      if (!mountedRef.current || bound.ctrl.signal.aborted) return;
      if (data.runner) applyFreshStatus(data.runner);
      store.pushToast(data.message ?? (res.ok ? m.ahRunnerMigratedToast : m.ahRunnerMigrateFailed));
      if (res.ok && data.ok !== false) notifyRunnerMutated();
    } catch (err) {
      if (!mountedRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      const msg = bound.isTimedOut()
        ? m.ahRunnerStatusTimeout
        : (err instanceof Error ? err.message : String(err));
      store.pushToast(m.ahRunnerMigrateErrToast(msg || m.ahRunnerLocalUnreachableShort));
    } finally {
      bound.cleanup();
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleToggleAutoStart = async (next: boolean) => {
    if (!inTauri || actionBusy) return;
    const actionSeq = invalidatePendingLoad();
    setBusyAction('autoStart');
    const bound = beginActionAbort();
    try {
      const res = await raceWithAbortSignal(setDesktopRunnerAutoStart(next), bound.ctrl.signal);
      if (!mountedRef.current || bound.ctrl.signal.aborted) return;
      if (res.ok && res.status) {
        const applied = res.status.autoStartWithOsmat !== false;
        store.pushToast(applied ? m.ahRunnerAutoStartOn : m.ahRunnerAutoStartOff);
        await applyTauriStatus(res.status, bound.ctrl.signal, () => actionSeq === loadSeqRef.current);
      } else {
        store.pushToast(m.ahRunnerAutoStartErr(res.error || m.ahRunnerDesktopCallErr));
      }
    } catch (err) {
      if (!mountedRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      const msg = bound.isTimedOut()
        ? m.ahRunnerStatusTimeout
        : (err instanceof Error ? err.message : String(err));
      store.pushToast(m.ahRunnerAutoStartErr(msg || m.ahRunnerDesktopCallErr));
    } finally {
      bound.cleanup();
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleToggleLoginAutostart = async (next: boolean) => {
    if (!inTauri || actionBusy) return;
    invalidatePendingLoad();
    setBusyAction('loginAutostart');
    const bound = beginActionAbort();
    try {
      const res = await raceWithAbortSignal(setDesktopLaunchAtLogin(next), bound.ctrl.signal);
      if (!mountedRef.current || bound.ctrl.signal.aborted) return;
      if (res.ok) {
        setStatus((prev) => (prev ? { ...prev, launchAtLogin: res.enabled } : prev));
        store.pushToast(res.enabled ? m.ahRunnerLoginAutostartOn : m.ahRunnerLoginAutostartOff);
      } else {
        store.pushToast(m.ahRunnerLoginAutostartErr(res.error || m.ahRunnerDesktopCallErr));
      }
    } catch (err) {
      if (!mountedRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      const msg = bound.isTimedOut()
        ? m.ahRunnerStatusTimeout
        : (err instanceof Error ? err.message : String(err));
      store.pushToast(m.ahRunnerLoginAutostartErr(msg || m.ahRunnerDesktopCallErr));
    } finally {
      bound.cleanup();
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleTakeoverLegacy = async () => {
    if (!inTauri) return;
    const actionSeq = invalidatePendingLoad();
    setBusyAction('takeover');
    const bound = beginActionAbort();
    try {
      const res = await raceWithAbortSignal(takeoverDesktopLegacyRunner(true), bound.ctrl.signal);
      if (!mountedRef.current || bound.ctrl.signal.aborted) return;
      if (res.ok) {
        store.pushToast(res.data.message);
        if (res.data.ok !== false) notifyRunnerMutated();
        await applyTauriStatus(res.data.status, bound.ctrl.signal, () => actionSeq === loadSeqRef.current);
      } else {
        store.pushToast(m.ahRunnerTakeoverErr(res.error || m.ahRunnerDesktopCallErr));
      }
    } catch (err) {
      if (!mountedRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      const msg = bound.isTimedOut()
        ? m.ahRunnerStatusTimeout
        : (err instanceof Error ? err.message : String(err));
      store.pushToast(m.ahRunnerTakeoverErr(msg || m.ahRunnerDesktopCallErr));
    } finally {
      bound.cleanup();
      if (mountedRef.current) setBusyAction(null);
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
  const accountBindingMismatch = Boolean(hasAgentHubAuth && status?.accountBindingMismatch === true);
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
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading || actionBusy} onClick={() => void loadStatus()}>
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
          const binaryLabel = sanitizeRunnerBinaryName(status.binaryName, status.binaryPath);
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
            ) : accountBindingMismatch ? (
              <div
                role="status"
                style={{ display: 'flex', alignItems: 'flex-start', gap: 6, color: 'var(--warn-ink)', fontSize: 12, minWidth: 0 }}
              >
                <IconAlertFence size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  {m.ahRunnerAccountMismatch}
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
            {binaryLabel ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span className="muted-text">{m.ahRunnerBinaryLabel}</span>
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '68%' }} title={binaryLabel}>
                  {binaryLabel}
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
            key={[target?.runnerId, target?.hubSessionId].join('/')}
            target={target}
          />
        ) : null}
        {inTauri && status ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 6, borderTop: '1px solid var(--remote-line)' }}>
            <SettingsSwitchRow
              title={m.ahRunnerAutoStartCheckbox}
              checked={status.autoStartWithOsmat !== false}
              disabled={actionBusy}
              onChange={(next) => void handleToggleAutoStart(next)}
            />
            <SettingsSwitchRow
              title={m.ahRunnerLoginAutostartCheckbox}
              checked={Boolean(status.launchAtLogin)}
              disabled={actionBusy}
              onChange={(next) => void handleToggleLoginAutostart(next)}
            />
          </div>
        ) : null}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {status && !status.running ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={
                actionBusy ||
                Boolean(status.runnerStarting) ||
                !status.binaryFound ||
                Boolean(status.portOccupiedByOther) ||
                Boolean(status.hostNotRunning && !status.managedByOsmat)
              }
              aria-busy={busyAction === 'start' || Boolean(status.runnerStarting) || undefined}
              onClick={() => void triggerAction('start')}
            >
              <IconPlay size={13} />
              <span>{busyAction === 'start' || status.runnerStarting ? m.ahRunnerStarting : m.ahRunnerStartBtn}</span>
            </button>
          ) : null}
          {status?.managedByOsmat ? (
            <button
              type="button"
              className="btn btn-compact btn-danger"
              disabled={actionBusy}
              aria-busy={busyAction === 'stop' || undefined}
              onClick={() => void triggerAction('stop')}
            >
              <IconStop size={13} />
              <span>{busyAction === 'stop' ? m.ahRunnerStopping : m.ahRunnerStopBtn}</span>
            </button>
          ) : null}
          {bindAction && status ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={
                actionBusy ||
                (!status.running && !status.binaryFound) ||
                Boolean(status.portOccupiedByOther) ||
                Boolean(status.hostNotRunning)
              }
              aria-busy={busyAction === 'bind' || undefined}
              onClick={() => void handleAutoBindRunner(bindAction.forceRebind)}
            >
              <span>{busyAction === 'bind' ? bindAction.busyLabel : bindAction.idleLabel}</span>
            </button>
          ) : null}
          {status?.legacyMigrationAvailable ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy}
              aria-busy={busyAction === 'migrate' || undefined}
              onClick={() => void handleMigrateLegacy()}
            >
              <span>{busyAction === 'migrate' ? m.ahRunnerMigrating : m.ahRunnerMigrateBtn}</span>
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
              aria-busy={busyAction === 'takeover' || undefined}
              onClick={() => void handleTakeoverLegacy()}
            >
              <span>{busyAction === 'takeover' ? m.ahRunnerSwitching : m.ahRunnerTakeoverBtn}</span>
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

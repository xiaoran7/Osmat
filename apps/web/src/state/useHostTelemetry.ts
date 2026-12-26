/**
 * Shared workstation hardware telemetry lifecycle hook (`useHostTelemetry.ts`).
 * Manages per-call isolated keyed snapshot state, sequence-fenced AbortController
 * cancellation, local vs. remote RPC dispatch, freshness expiration timers, and
 * visibilitychange / online / power-resume auto-refresh across sidebar and modal views.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import {
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  getTelemetryFreshness,
} from '../lib/remoteDesktopClient';
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT } from '../utils/experienceContinuity';

export interface HostTelemetryMessages {
  runnerNotBound?: string;
  offlinePaused?: string;
  localTimeout?: string;
  localUnavailable?: string;
  remoteTimeout?: string;
  remoteOffline?: string;
  remoteUnavailable?: string;
}

export interface UseHostTelemetryOptions {
  enabled?: boolean;
  deviceKey: string;
  runnerId?: string;
  isLocalHost: boolean;
  online: boolean;
  isEn: boolean;
  onLocalSnapshot?: (snapshot: DeviceSystemSnapshot) => void;
  messages?: HostTelemetryMessages;
}

export interface UseHostTelemetryResult {
  snapshot: DeviceSystemSnapshot | null;
  receivedAtMs: number | null;
  loading: boolean;
  errorMsg: string;
  isStale: boolean;
  showStale: boolean;
  refresh: (force: boolean) => Promise<void>;
}

interface KeyedTelemetrySnapshot {
  deviceKey: string;
  snapshot: DeviceSystemSnapshot;
  receivedAtMs: number;
}

export function useHostTelemetry({
  enabled = true,
  deviceKey,
  runnerId = '',
  isLocalHost,
  online,
  isEn,
  onLocalSnapshot,
  messages,
}: UseHostTelemetryOptions): UseHostTelemetryResult {
  const telemetryKey = enabled ? (isLocalHost ? 'local-host' : deviceKey) : '';
  const fetchRunnerId = isLocalHost ? '' : runnerId;
  const fetchOnline = isLocalHost ? true : online;

  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const prevTargetKeyRef = useRef('');
  const onLocalSnapshotRef = useRef(onLocalSnapshot);
  onLocalSnapshotRef.current = onLocalSnapshot;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const [loading, setLoading] = useState(false);
  const [snapshotEntry, setSnapshotEntry] = useState<KeyedTelemetrySnapshot | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [isStale, setIsStale] = useState(false);

  const activeEntry = snapshotEntry && snapshotEntry.deviceKey === telemetryKey ? snapshotEntry : null;
  const activeSnapshot = activeEntry?.snapshot ?? null;
  const activeReceivedAtMs = activeEntry?.receivedAtMs ?? null;

  const applySnapshot = useCallback(
    (next: DeviceSystemSnapshot | null, atMs: number | null = null, key = '') => {
      if (!next || !key) {
        setSnapshotEntry(null);
        return;
      }
      const receivedAtMs = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
      setSnapshotEntry({ deviceKey: key, snapshot: next, receivedAtMs });
    },
    [],
  );

  const loadSnapshot = useCallback(
    async (force: boolean) => {
      abortRef.current?.abort();
      abortRef.current = null;
      if (!telemetryKey) {
        seqRef.current += 1;
        prevTargetKeyRef.current = '';
        setLoading(false);
        applySnapshot(null);
        setErrorMsg('');
        return;
      }
      if (prevTargetKeyRef.current !== telemetryKey) {
        prevTargetKeyRef.current = telemetryKey;
        applySnapshot(null);
      }
      const copy = messagesRef.current;
      if (!isLocalHost && !fetchRunnerId) {
        seqRef.current += 1;
        setLoading(false);
        applySnapshot(null);
        setErrorMsg(
          copy?.runnerNotBound ??
            (isEn
              ? 'Runner not bound on this workstation. Sign in and start Osmat on that computer first.'
              : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat。'),
        );
        return;
      }
      if (!force && !isLocalHost && !fetchOnline) {
        seqRef.current += 1;
        setLoading(false);
        setErrorMsg(
          copy?.offlinePaused ??
            (isEn
              ? 'Workstation is offline. Confirm Osmat is running on the computer, then retry.'
              : '工作站当前离线，已暂停远端硬件探测，请确认电脑端 Osmat 已运行后重试。'),
        );
        return;
      }
      const seq = ++seqRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      const isStaleReq = () => seqRef.current !== seq || controller.signal.aborted;
      setLoading(true);
      setErrorMsg('');
      try {
        if (isLocalHost) {
          const res = await fetchLocalDesktopSystemStatus(force, controller.signal);
          if (res.aborted || isStaleReq()) return;
          if (res.ok && res.snapshot) {
            applySnapshot(res.snapshot, res.receivedAtMs ?? Date.now(), telemetryKey);
            onLocalSnapshotRef.current?.(res.snapshot);
          } else {
            const latestCopy = messagesRef.current;
            setErrorMsg(
              res.timedOut
                ? (latestCopy?.localTimeout ??
                    (isEn ? 'Host telemetry timed out after 10s. Please retry.' : '读取本机硬件状态超时（10s），请重试。'))
                : (res.error ||
                    (latestCopy?.localUnavailable ?? (isEn ? 'Local host service offline' : '本机控制面暂未连接'))),
            );
          }
          return;
        }
        if (fetchRunnerId) {
          const res = await fetchRemoteRunnerSystemStatus(fetchRunnerId, force, controller.signal);
          if (res.aborted || isStaleReq()) return;
          if (res.ok && res.snapshot) {
            applySnapshot(res.snapshot, res.receivedAtMs ?? Date.now(), telemetryKey);
            return;
          }
          const latestCopy = messagesRef.current;
          setErrorMsg(
            res.timedOut
              ? (latestCopy?.remoteTimeout ??
                  (isEn
                    ? 'Workstation telemetry timed out after 10s. Check connection and retry.'
                    : '读取工作站硬件状态超时（10s），请检查连接后重试。'))
              : (res.error ||
                  (!fetchOnline
                    ? (latestCopy?.remoteOffline ??
                        (isEn
                          ? 'Workstation is offline. Confirm Osmat is running on the remote PC, then retry.'
                          : '该工作站当前离线，请确认远端电脑已运行 Osmat 后重试。'))
                    : (latestCopy?.remoteUnavailable ??
                        (isEn ? 'Telemetry unavailable on this runner' : '该工作站暂未上报实时硬件状态')))),
          );
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (!isStaleReq()) setLoading(false);
      }
    },
    [applySnapshot, fetchOnline, fetchRunnerId, isEn, isLocalHost, telemetryKey],
  );

  useEffect(() => {
    if (!telemetryKey) {
      setIsStale(false);
      return;
    }
    let timer: number | undefined;
    const syncFreshness = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      if (!activeSnapshot) {
        setIsStale(false);
        return false;
      }
      const { ageMs, staleAfterMs, isStale: alreadyStale } = getTelemetryFreshness(
        activeSnapshot,
        Date.now(),
        activeReceivedAtMs,
      );
      if (alreadyStale) {
        setIsStale(true);
        return true;
      }
      setIsStale(false);
      if (ageMs !== null) {
        timer = window.setTimeout(() => setIsStale(true), Math.max(50, staleAfterMs - ageMs));
      }
      return false;
    };
    syncFreshness();
    const doc = typeof document !== 'undefined' ? document : null;
    const win = typeof window !== 'undefined' ? window : null;
    const handleResume = () => {
      if (doc && doc.visibilityState !== 'visible') return;
      const stale = syncFreshness();
      if (
        (stale || Boolean(errorMsg)) &&
        !loading &&
        (isLocalHost || (Boolean(fetchRunnerId) && fetchOnline && isBrowserOnline()))
      ) {
        void loadSnapshot(false);
      }
    };
    doc?.addEventListener?.('visibilitychange', handleResume);
    win?.addEventListener?.('online', handleResume);
    win?.addEventListener?.(OSMAT_POWER_RESUMED_EVENT, handleResume);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      doc?.removeEventListener?.('visibilitychange', handleResume);
      win?.removeEventListener?.('online', handleResume);
      win?.removeEventListener?.(OSMAT_POWER_RESUMED_EVENT, handleResume);
    };
  }, [
    activeReceivedAtMs,
    activeSnapshot,
    errorMsg,
    fetchOnline,
    fetchRunnerId,
    isLocalHost,
    loadSnapshot,
    loading,
    telemetryKey,
  ]);

  useEffect(() => {
    if (!telemetryKey) {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      prevTargetKeyRef.current = '';
      applySnapshot(null);
      setErrorMsg('');
      setLoading(false);
      return;
    }
    void loadSnapshot(false);
    return () => {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [applySnapshot, loadSnapshot, telemetryKey]);

  const showStale = Boolean(activeSnapshot) && (isStale || Boolean(errorMsg) || (!isLocalHost && !fetchOnline));

  return {
    snapshot: activeSnapshot,
    receivedAtMs: activeReceivedAtMs,
    loading,
    errorMsg,
    isStale,
    showStale,
    refresh: loadSnapshot,
  };
}

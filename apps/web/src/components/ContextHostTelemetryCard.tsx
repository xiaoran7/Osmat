/**
 * Osmat — Right Context Sidebar & Modal PC Telemetry & 1-Click Runner Remote Control Card (`ContextHostTelemetryCard.tsx`).
 * Displays live hardware metrics (OS, Activity/Power, CPU, Memory, Disk) for the local PC
 * or online AgentHub workstations and exposes 1-click zero-config Runner-tunneled Remote Control.
 * Zero mock telemetry; strictly on-demand sampling via `/v1/desktop/system-status` or `/v3/remote/runners/:id/system`.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { collectDuplicateRunnerNames, shortRunnerDisambiguator } from '../lib/agenthubRunnerLabels';
import { isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import {
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  formatSampledAtLabel,
  formatStorageBytes,
  getTelemetryFreshness,
} from '../lib/remoteDesktopClient';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { getDesktopOsmatRunnerStatus, isMobilePlatformContext, isTauriDesktopHost } from '../utils/tauriHostBridge';
import {
  IconCpu,
  IconHardDrive,
  IconMemory,
  IconMonitor,
  IconPlug,
  IconRefresh,
  IconSliders,
} from './Icons';

export interface ContextHostTelemetryCardProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  remoteDesktop?: RemoteDesktopStore;
  onOpenAgentHubRunner?: () => void;
  onBeforeNavigate?: () => void;
  variant?: 'compact' | 'spacious';
}

function toNullablePct(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value)))
    : null;
}

function meterTone(pct: number | null): 'ok' | 'warn' | 'danger' | 'unknown' {
  if (pct === null) return 'unknown';
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warn';
  return 'ok';
}

function formatCompactPower(snap: DeviceSystemSnapshot | null, isEn: boolean): string | null {
  if (!snap) return null;
  const { source, batteryPct, charging } = snap.power;
  if (source === 'ac') {
    if (batteryPct !== null && batteryPct < 100 && charging) {
      return isEn ? `Charging ${batteryPct}%` : `充电 ${batteryPct}%`;
    }
    return isEn ? 'AC Power' : '已接电源';
  }
  if (source === 'battery') {
    return batteryPct !== null ? `${batteryPct}%` : (isEn ? 'Battery' : '电池');
  }
  return null;
}

function formatCompactActivity(snap: DeviceSystemSnapshot | null, online: boolean, isEn: boolean): string {
  if (!online) return isEn ? 'Offline' : '离线';
  if (!snap) return isEn ? 'Online' : '在线';
  if (snap.activityState === 'active') return isEn ? 'Active' : '使用中';
  if (snap.activityState === 'idle') {
    const mins = Math.max(1, Math.floor((snap.idleSeconds ?? 300) / 60));
    return isEn ? `Idle ${mins}m` : `空闲 ${mins}m`;
  }
  return isEn ? 'Online' : '在线';
}

function shortCpuLabel(model: string, cores: number, isEn: boolean): string {
  const clean = model
    .replace(/\(R\)|\(TM\)|CPU|Processor|with Radeon Graphics|@.*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const coreText = isEn ? `${cores}T` : `${cores} 线程`;
  if (!clean) return coreText;
  return clean.length > 26 ? `${clean.slice(0, 26).trim()}… · ${coreText}` : `${clean} · ${coreText}`;
}

export type LocalRunnerReadiness = 'ready' | 'bound_unknown' | 'local_only' | 'standby';

export function resolveLocalRunnerReadiness(
  runner: { running?: boolean; boundGateway?: string | null; remoteConnected?: boolean | null } | null | undefined,
): LocalRunnerReadiness {
  if (!runner?.running) return 'standby';
  if (!runner.boundGateway?.trim() || runner.remoteConnected === false) return 'local_only';
  if (runner.remoteConnected === true) return 'ready';
  return 'bound_unknown';
}

export function resolveLocalRunnerReadinessDisplay(
  readiness: LocalRunnerReadiness | null,
  isEn: boolean,
): { dotClass: '' | 'online' | 'warn'; label: string } {
  if (readiness === 'ready') {
    return {
      dotClass: 'online',
      label: isEn ? 'osmat-runner live · ready for phone' : 'osmat-runner 运行中 · 供手机直连',
    };
  }
  if (readiness === 'bound_unknown') {
    return {
      dotClass: 'warn',
      label: isEn ? 'osmat-runner bound · remote status unknown' : 'osmat-runner 已绑定 · 远端状态未知',
    };
  }
  if (readiness === 'local_only') {
    return {
      dotClass: 'warn',
      label: isEn ? 'osmat-runner local · gateway offline' : 'osmat-runner 本地运行 · 未连网关',
    };
  }
  if (readiness === 'standby') {
    return {
      dotClass: '',
      label: isEn ? 'osmat-runner standby' : 'osmat-runner 待启动 · 点击管理',
    };
  }
  return {
    dotClass: '',
    label: isEn ? 'Manage osmat-runner' : '本机执行器 (osmat-runner)',
  };
}

export function buildHostTelemetryTargets(params: {
  canQueryLocalHost: boolean;
  isEn: boolean;
  localHostname?: string;
  localRunnerId?: string;
  runners: ReadonlyArray<{ id: string; deviceName?: string; online: boolean; localDirect?: boolean }>;
  sessions: ReadonlyArray<{ runnerId: string; online: boolean; executionState: string }>;
}): ActiveDeviceDetailTarget[] {
  const { canQueryLocalHost, isEn, localHostname, localRunnerId, runners, sessions } = params;
  const list: ActiveDeviceDetailTarget[] = [];
  const cleanLocalRunnerId = (localRunnerId ?? '').trim();
  const matchedLocalRunner = canQueryLocalHost
    ? runners.find((r) => r.localDirect === true) ??
      (cleanLocalRunnerId ? runners.find((r) => r.id === cleanLocalRunnerId) : null) ??
      null
    : null;

  if (canQueryLocalHost) {
    const runningLocal = matchedLocalRunner
      ? sessions.filter(
          (session) => session.runnerId === matchedLocalRunner.id && isRemoteSessionRunning(session),
        ).length
      : 0;
    if (matchedLocalRunner) {
      list.push({
        deviceKey: matchedLocalRunner.id,
        deviceName: matchedLocalRunner.deviceName || localHostname?.trim() || (isEn ? 'This PC' : '本机电脑'),
        runnerId: matchedLocalRunner.id,
        isLocalHost: true,
        online: true,
        runningTaskCount: runningLocal,
      });
    } else {
      list.push({
        deviceKey: 'local-host',
        deviceName: localHostname?.trim() || (isEn ? 'This PC' : '本机电脑'),
        isLocalHost: true,
        online: true,
        runningTaskCount: runningLocal,
      });
    }
  }

  for (const r of runners) {
    if (matchedLocalRunner && r.id === matchedLocalRunner.id) continue;
    const runningCount = sessions.filter(
      (session) => session.runnerId === r.id && isRemoteSessionRunning(session),
    ).length;
    list.push({
      deviceKey: r.id,
      deviceName: r.deviceName || r.id,
      runnerId: r.id,
      online: r.online,
      runningTaskCount: runningCount,
    });
  }

  const duplicateNames = collectDuplicateRunnerNames(list.map((item) => item.deviceName));
  for (const item of list) {
    const norm = item.deviceName.trim().toLowerCase();
    if (duplicateNames.has(norm)) {
      item.disambiguator = item.isLocalHost
        ? (isEn ? 'Local' : '本机')
        : shortRunnerDisambiguator(item.runnerId ?? item.deviceKey);
    }
  }
  return list;
}

export function ContextHostTelemetryCard({
  store,
  agentHub,
  remoteDesktop,
  onOpenAgentHubRunner,
  onBeforeNavigate,
  variant = 'compact',
}: ContextHostTelemetryCardProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities?.platform, store.connectionMode, false);
  const canQueryLocalHost =
    !showMobileOnly &&
    store.connectionMode !== 'android-standalone' &&
    store.connectionMode !== 'platform-gateway';
  const [localHostname, setLocalHostname] = useState<string>('');
  const [localRunnerId, setLocalRunnerId] = useState<string>('');

  const targets = useMemo<ActiveDeviceDetailTarget[]>(
    () =>
      buildHostTelemetryTargets({
        canQueryLocalHost,
        isEn,
        localHostname,
        localRunnerId,
        runners: agentHub?.runners ?? [],
        sessions: agentHub?.sessions ?? [],
      }),
    [agentHub?.runners, agentHub?.sessions, canQueryLocalHost, isEn, localHostname, localRunnerId],
  );

  const activeRunnerId = agentHub?.activeRunner?.id ?? null;
  const [selectedKey, setSelectedKey] = useState<string>('');

  const effectiveTarget = useMemo<ActiveDeviceDetailTarget | null>(() => {
    if (targets.length === 0) return null;
    if (selectedKey) {
      const found = targets.find((item) => item.deviceKey === selectedKey);
      if (found) return found;
    }
    if (activeRunnerId) {
      const active = targets.find((item) => item.runnerId === activeRunnerId);
      if (active) return active;
    }
    if (canQueryLocalHost) {
      const local = targets.find((item) => item.isLocalHost);
      if (local) return local;
    }
    return targets.find((item) => item.online) ?? targets[0] ?? null;
  }, [activeRunnerId, canQueryLocalHost, selectedKey, targets]);

  useEffect(() => {
    if (activeRunnerId) {
      setSelectedKey(activeRunnerId);
    }
  }, [activeRunnerId]);

  const targetDeviceKey = effectiveTarget?.deviceKey ?? '';
  const targetRunnerId = effectiveTarget?.runnerId ?? '';
  const targetIsLocalHost = Boolean(effectiveTarget?.isLocalHost);
  const targetOnline = Boolean(effectiveTarget?.online);

  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const prevTargetKeyRef = useRef('');
  const [loading, setLoading] = useState(false);
  const [snapshotEntry, setSnapshotEntry] = useState<{
    deviceKey: string;
    snapshot: DeviceSystemSnapshot;
    receivedAtMs: number;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [localRunnerReadiness, setLocalRunnerReadiness] = useState<LocalRunnerReadiness | null>(null);
  const [isStale, setIsStale] = useState(false);
  const activeEntry = snapshotEntry && snapshotEntry.deviceKey === targetDeviceKey ? snapshotEntry : null;
  const activeSnapshot = activeEntry?.snapshot ?? null;
  const activeReceivedAtMs = activeEntry?.receivedAtMs ?? null;

  const applySnapshot = useCallback(
    (next: DeviceSystemSnapshot | null, atMs: number | null = null, deviceKey = '') => {
      if (!next || !deviceKey) {
        setSnapshotEntry(null);
        return;
      }
      const receivedAtMs = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : Date.now();
      setSnapshotEntry({ deviceKey, snapshot: next, receivedAtMs });
    },
    [],
  );

  useEffect(() => {
    return () => {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!canQueryLocalHost) return;
    let alive = true;
    const controller = new AbortController();
    const probeRunner = async () => {
      try {
        if (isTauriDesktopHost()) {
          const native = await getDesktopOsmatRunnerStatus();
          if (alive && native) {
            setLocalRunnerReadiness(resolveLocalRunnerReadiness(native));
            if (native.deviceId?.trim()) setLocalRunnerId(native.deviceId.trim());
            return;
          }
        }
        if (!alive || controller.signal.aborted) return;
        const url = resolveHubApiUrl('/v1/desktop/osmat-runner/status');
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const res = await fetch(url, withAndroidLoopbackAuth(url, { signal }));
        const data = (await res.json().catch(() => null)) as {
          runner?: {
            running?: boolean;
            deviceId?: string | null;
            boundGateway?: string | null;
            remoteConnected?: boolean | null;
          };
        } | null;
        if (alive && !controller.signal.aborted && res.ok && data?.runner) {
          setLocalRunnerReadiness(resolveLocalRunnerReadiness(data.runner));
          if (data.runner.deviceId?.trim()) setLocalRunnerId(data.runner.deviceId.trim());
        }
      } catch {
        /* ignore offline runner probe */
      }
    };
    void probeRunner();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [canQueryLocalHost]);

  const loadSnapshot = useCallback(
    async (force: boolean) => {
      abortRef.current?.abort();
      abortRef.current = null;
      if (!targetDeviceKey) {
        seqRef.current += 1;
        prevTargetKeyRef.current = '';
        setLoading(false);
        applySnapshot(null);
        setErrorMsg('');
        return;
      }
      if (prevTargetKeyRef.current !== targetDeviceKey) {
        prevTargetKeyRef.current = targetDeviceKey;
        applySnapshot(null);
      }
      if (!targetIsLocalHost && !targetRunnerId) {
        seqRef.current += 1;
        setLoading(false);
        applySnapshot(null);
        setErrorMsg(
          isEn
            ? 'Runner not bound on this workstation. Sign in and start Osmat on that computer first.'
            : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat。',
        );
        return;
      }
      if (!force && !targetIsLocalHost && !targetOnline) {
        seqRef.current += 1;
        setLoading(false);
        setErrorMsg(
          isEn
            ? 'Workstation is offline. Confirm Osmat is running on the computer, then retry.'
            : '工作站当前离线，已暂停远端硬件探测，请确认电脑端 Osmat 已运行后重试。',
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
        if (targetIsLocalHost) {
          const res = await fetchLocalDesktopSystemStatus(force, controller.signal);
          if (res.aborted || isStaleReq()) return;
          if (res.ok && res.snapshot) {
            applySnapshot(res.snapshot, res.receivedAtMs ?? Date.now(), targetDeviceKey);
            if (res.snapshot.hostname?.trim()) setLocalHostname(res.snapshot.hostname.trim());
          } else {
            setErrorMsg(
              res.timedOut
                ? (isEn ? 'Host telemetry timed out after 10s. Please retry.' : '读取本机硬件状态超时（10s），请重试。')
                : (res.error || (isEn ? 'Local host service offline' : '本机控制面暂未连接')),
            );
          }
          return;
        }
        if (targetRunnerId) {
          const res = await fetchRemoteRunnerSystemStatus(targetRunnerId, force, controller.signal);
          if (res.aborted || isStaleReq()) return;
          if (res.ok && res.snapshot) {
            applySnapshot(res.snapshot, res.receivedAtMs ?? Date.now(), targetDeviceKey);
            return;
          }
          setErrorMsg(
            res.timedOut
              ? (isEn ? 'Workstation telemetry timed out after 10s. Check connection and retry.' : '读取工作站硬件状态超时（10s），请检查连接后重试。')
              : (res.error ||
                (!targetOnline
                  ? (isEn
                      ? 'Workstation is offline. Confirm Osmat is running on the remote PC, then retry.'
                      : '该工作站当前离线，请确认远端电脑已运行 Osmat 后重试。')
                  : (isEn ? 'Telemetry unavailable on this runner' : '该工作站暂未上报实时硬件状态'))),
          );
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (!isStaleReq()) setLoading(false);
      }
    },
    [applySnapshot, isEn, targetDeviceKey, targetIsLocalHost, targetOnline, targetRunnerId],
  );

  useEffect(() => {
    if (!targetDeviceKey) { setIsStale(false); return; }
    let timer: number | undefined;
    const syncFreshness = () => {
      if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; }
      if (!activeSnapshot) { setIsStale(false); return false; }
      const { ageMs, staleAfterMs, isStale: alreadyStale } = getTelemetryFreshness(activeSnapshot, Date.now(), activeReceivedAtMs);
      if (alreadyStale) { setIsStale(true); return true; }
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
      if (syncFreshness() && (targetIsLocalHost || (Boolean(targetRunnerId) && targetOnline))) {
        void loadSnapshot(false);
      }
    };
    doc?.addEventListener?.('visibilitychange', handleResume);
    win?.addEventListener?.('online', handleResume);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      doc?.removeEventListener?.('visibilitychange', handleResume);
      win?.removeEventListener?.('online', handleResume);
    };
  }, [activeReceivedAtMs, activeSnapshot, loadSnapshot, targetDeviceKey, targetIsLocalHost, targetOnline, targetRunnerId]);

  useEffect(() => {
    void loadSnapshot(false);
    return () => {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadSnapshot]);

  const handleLaunchRemoteDesktop = () => {
    if (!effectiveTarget || !remoteDesktop) return;
    if (!effectiveTarget.runnerId) {
      store.pushToast(isEn ? 'Bind osmat-runner on this computer first' : '该工作站尚未绑定 osmat-runner');
      return;
    }
    if (!effectiveTarget.online) {
      store.pushToast(isEn ? 'Workstation is offline' : '该工作站当前离线，请确认电脑端 Osmat 已运行');
      return;
    }
    onBeforeNavigate?.();
    remoteDesktop.openRemoteDesktop({
      ...effectiveTarget,
      deviceName:
        effectiveTarget.isLocalHost && activeSnapshot?.hostname ? activeSnapshot.hostname : effectiveTarget.deviceName,
    });
  };

  const handleOpenDeviceDetail = () => {
    if (!effectiveTarget || !remoteDesktop) return;
    onBeforeNavigate?.();
    remoteDesktop.openDeviceDetail({
      ...effectiveTarget,
      deviceName:
        effectiveTarget.isLocalHost && activeSnapshot?.hostname ? activeSnapshot.hostname : effectiveTarget.deviceName,
    });
  };

  const isViewingSelfLocalPc = Boolean(effectiveTarget?.isLocalHost && canQueryLocalHost);
  const displayName =
    effectiveTarget?.isLocalHost && !effectiveTarget.runnerId && activeSnapshot?.hostname
      ? activeSnapshot.hostname
      : (effectiveTarget?.deviceName ?? (isEn ? 'Workstation' : '电脑工作站'));
  const powerLabel = formatCompactPower(activeSnapshot, isEn);
  const activityLabel = formatCompactActivity(activeSnapshot, Boolean(effectiveTarget?.online), isEn);
  const cpuPct = toNullablePct(activeSnapshot?.cpu.usagePct);
  const memPct = toNullablePct(activeSnapshot?.memory.usedPct);
  const diskPct = toNullablePct(activeSnapshot?.disk.usedPct);
  const sampledAtText = activeSnapshot ? formatSampledAtLabel(activeSnapshot.sampledAt) : '--';
  const showStale = Boolean(activeSnapshot) && (isStale || Boolean(errorMsg) || (!targetIsLocalHost && !targetOnline));
  const unavailableText = isEn ? 'Unavailable' : '暂不可用';
  const canRetryProbe = targetIsLocalHost || Boolean(targetRunnerId);
  const sectionHeading =
    isViewingSelfLocalPc && targets.length <= 1
      ? (isEn ? 'This PC' : '本机电脑状态')
      : (isEn ? 'PC & Remote Control' : '电脑与远程操控');
  const { dotClass: localRunnerDotClass, label: localRunnerLabel } = resolveLocalRunnerReadinessDisplay(
    localRunnerReadiness,
    isEn,
  );

  return (
    <section
      className={`ctx-overview-section ctx-host-section${variant === 'spacious' ? ' is-spacious' : ''}`}
      aria-label={sectionHeading}
    >
      <div className="ctx-section-head">
        <span className="ctx-section-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <IconMonitor size={14} />
          <span>{sectionHeading}</span>
        </span>
        {effectiveTarget && canRetryProbe ? (
          <button
            type="button"
            className="ctx-host-refresh-btn"
            aria-label={isEn ? 'Refresh host telemetry' : '刷新电脑硬件信息'}
            title={isEn ? 'Refresh host telemetry' : '刷新电脑硬件信息'}
            disabled={loading}
            onClick={() => void loadSnapshot(true)}
          >
            <IconRefresh size={13} className={loading ? 'is-spinning' : undefined} />
          </button>
        ) : null}
      </div>

      {targets.length > 1 ? (
        <div className="ctx-host-switcher" role="group" aria-label={isEn ? 'Select computer' : '选择电脑'}>
          {targets.map((item) => {
            const active = effectiveTarget?.deviceKey === item.deviceKey;
            const fullTitle = item.disambiguator ? `${item.deviceName} (${item.disambiguator})` : item.deviceName;
            return (
              <button
                key={item.deviceKey}
                type="button"
                className={`ctx-host-chip${active ? ' active' : ''}`}
                aria-pressed={active}
                title={fullTitle}
                onClick={() => setSelectedKey(item.deviceKey)}
              >
                <span className={`remote-status-dot ${item.online ? 'online' : ''}`} />
                <span className="ctx-host-chip-label">{item.deviceName}</span>
                {item.disambiguator ? (
                  <span className={`ctx-host-chip-suffix${item.isLocalHost ? '' : ' mono'}`}>{item.disambiguator}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {!effectiveTarget ? (
        <div className="ctx-host-card">
          <p className="ctx-section-caption">
            {isEn
              ? 'Connect an AgentHub workstation in Settings to inspect PC hardware and open Remote Control.'
              : '绑定电脑工作站后，可在此实时查看硬件负载并一键进入远程操控。'}
          </p>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            onClick={() => {
              onBeforeNavigate?.();
              store.setSettingsOpen(true);
            }}
          >
            <IconSliders size={13} />
            <span>{isEn ? 'Bind Workstation' : '前往绑定工作站'}</span>
          </button>
        </div>
      ) : (
        <div className="ctx-host-card">
          <div className="ctx-host-head">
            <div className="ctx-host-identity">
              <span className={`remote-status-dot ${effectiveTarget.online ? 'online' : ''}`} />
              <strong
                className="ctx-host-name"
                title={effectiveTarget.disambiguator ? `${displayName} (${effectiveTarget.disambiguator})` : displayName}
              >
                {displayName}
              </strong>
              {effectiveTarget.isLocalHost ? (
                <span className="ctx-host-tag">{isEn ? 'Local' : '本机'}</span>
              ) : effectiveTarget.disambiguator ? (
                <span className="ctx-host-tag mono">{effectiveTarget.disambiguator}</span>
              ) : null}
            </div>
            <div className="ctx-host-badges">
              <span className="ctx-host-badge">{activityLabel}</span>
              {powerLabel ? (
                <span className="ctx-host-badge">
                  <IconPlug size={11} />
                  <span>{powerLabel}</span>
                </span>
              ) : null}
            </div>
          </div>

          {activeSnapshot ? (
            <>
              <div className="ctx-host-os-line">
                <span>{activeSnapshot.osName}{activeSnapshot.osVersion ? ` · ${activeSnapshot.osVersion}` : ''}</span>
                <span className="mono">{activeSnapshot.arch}</span>
              </div>
              {activeSnapshot.cpu.model || activeSnapshot.cpu.logicalCores > 0 ? (
                <div className="ctx-host-cpu-model" title={activeSnapshot.cpu.model}>
                  {shortCpuLabel(activeSnapshot.cpu.model, activeSnapshot.cpu.logicalCores, isEn)}
                </div>
              ) : null}

              {errorMsg ? (
                <div className="ctx-host-error" role="alert" style={{ borderColor: 'var(--danger-border)' }}>
                  <p className="ctx-section-caption ctx-host-error-msg">{errorMsg}</p>
                  {canRetryProbe ? (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle ctx-host-retry-btn"
                      disabled={loading}
                      onClick={() => void loadSnapshot(true)}
                    >
                      <IconRefresh size={12} className={loading ? 'is-spinning' : undefined} />
                      <span>{isEn ? 'Retry' : '重试'}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="ctx-host-meters">
                <div className="ctx-host-meter-row">
                  <div className="ctx-host-meter-head">
                    <span className="ctx-host-meter-label"><IconCpu size={12} /><span>CPU</span></span>
                    <span className="ctx-host-meter-val tabular">{cpuPct !== null ? `${cpuPct}%` : unavailableText}</span>
                  </div>
                  <div className="ctx-host-bar">
                    <div className={`ctx-host-bar-fill tone-${meterTone(cpuPct)}`} style={{ transform: `scaleX(${cpuPct !== null && cpuPct > 0 ? Math.max(0.02, Math.min(1, cpuPct / 100)) : 0})` }} />
                  </div>
                </div>

                <div className="ctx-host-meter-row">
                  <div className="ctx-host-meter-head">
                    <span className="ctx-host-meter-label"><IconMemory size={12} /><span>{isEn ? 'RAM' : '内存'}</span></span>
                    <span className="ctx-host-meter-val tabular">
                      {activeSnapshot.memory.totalBytes !== null
                        ? `${formatStorageBytes(activeSnapshot.memory.usedBytes)} / ${formatStorageBytes(activeSnapshot.memory.totalBytes)}${memPct !== null ? ` (${memPct}%)` : ''}`
                        : unavailableText}
                    </span>
                  </div>
                  <div className="ctx-host-bar">
                    <div className={`ctx-host-bar-fill tone-${meterTone(memPct)}`} style={{ transform: `scaleX(${memPct !== null && memPct > 0 ? Math.max(0.02, Math.min(1, memPct / 100)) : 0})` }} />
                  </div>
                </div>

                <div className="ctx-host-meter-row">
                  <div className="ctx-host-meter-head">
                    <span className="ctx-host-meter-label">
                      <IconHardDrive size={12} />
                      <span>{isEn ? 'Disk' : '磁盘'}{activeSnapshot.disk.mount ? ` ${activeSnapshot.disk.mount}` : ''}</span>
                    </span>
                    <span className="ctx-host-meter-val tabular">
                      {activeSnapshot.disk.totalBytes !== null
                        ? `${isEn ? `${formatStorageBytes(activeSnapshot.disk.freeBytes)} free` : `余 ${formatStorageBytes(activeSnapshot.disk.freeBytes)}`}${diskPct !== null ? ` (${diskPct}%)` : ''}`
                        : unavailableText}
                    </span>
                  </div>
                  <div className="ctx-host-bar">
                    <div className={`ctx-host-bar-fill tone-${meterTone(diskPct)}`} style={{ transform: `scaleX(${diskPct !== null && diskPct > 0 ? Math.max(0.02, Math.min(1, diskPct / 100)) : 0})` }} />
                  </div>
                </div>
              </div>

              {activeSnapshot.sampledAt || activeSnapshot.cached || showStale ? (
                <div className="ctx-host-freshness" role="status">
                  <time className="tabular" dateTime={activeSnapshot.sampledAt || undefined} title={activeSnapshot.sampledAt || undefined}>
                    {isEn ? `Sampled ${sampledAtText}` : `采样 ${sampledAtText}`}
                  </time>
                  <span className="ctx-host-freshness-meta">
                    {activeSnapshot.cached ? <span className="ctx-host-fresh-pill">{isEn ? 'Cached' : '缓存'}</span> : null}
                    {showStale ? (
                      <button
                        type="button"
                        className="ctx-host-fresh-pill is-stale"
                        disabled={loading}
                        onClick={() => void loadSnapshot(true)}
                        title={isEn ? 'Snapshot stale — click to refresh' : '采样已过期，点击立即刷新'}
                      >
                        {isEn ? 'Stale' : '已过期'}
                      </button>
                    ) : null}
                  </span>
                </div>
              ) : null}
            </>
          ) : loading ? (
            <div className="ctx-host-skeleton" aria-busy="true">
              <div className="osmat-skeleton-card" style={{ height: 14, width: '68%' }} />
              <div className="osmat-skeleton-card" style={{ height: 28 }} />
              <div className="osmat-skeleton-card" style={{ height: 28 }} />
            </div>
          ) : (
            <div className="ctx-host-error" role={errorMsg || !effectiveTarget.online ? 'alert' : undefined}>
              <p className="ctx-section-caption ctx-host-error-msg">
                {errorMsg ||
                  (!targetIsLocalHost && !targetRunnerId
                    ? (isEn
                        ? 'Runner not bound on this workstation. Sign in and start Osmat on that computer first.'
                        : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat。')
                    : !effectiveTarget.online
                      ? (isEn
                          ? 'Workstation is offline. Confirm Osmat is running on the remote PC, then retry.'
                          : '该工作站当前离线，请确认远端电脑已运行 Osmat 后重试。')
                      : (isEn ? 'Click retry to read live hardware metrics.' : '点击重试即可读取电脑实时 CPU / 内存 / 磁盘信息。'))}
              </p>
              {canRetryProbe ? (
                <button
                  type="button"
                  className="btn btn-compact btn-subtle ctx-host-retry-btn"
                  disabled={loading}
                  onClick={() => void loadSnapshot(true)}
                >
                  <IconRefresh size={12} />
                  <span>{isEn ? 'Retry' : '重试'}</span>
                </button>
              ) : null}
            </div>
          )}

          <div className="ctx-host-actions">
            {!isViewingSelfLocalPc ? (
              <button
                type="button"
                className="btn btn-compact btn-primary ctx-host-rd-btn"
                disabled={!remoteDesktop || !effectiveTarget.runnerId || !effectiveTarget.online}
                onClick={handleLaunchRemoteDesktop}
              >
                <IconMonitor size={13} />
                <span>{isEn ? 'Remote Control' : '远程操控'}</span>
              </button>
            ) : null}
            {effectiveTarget.isLocalHost && store.hostCapabilities.platform === 'windows' ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle ctx-host-rd-btn"
                onClick={() => {
                  onBeforeNavigate?.();
                  store.openContextSidebar('devices');
                }}
              >
                <span>{isEn ? 'Windows UIA' : '窗口巡检'}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={!remoteDesktop}
              onClick={handleOpenDeviceDetail}
            >
              <span>{isEn ? 'Details' : '设备详情'}</span>
            </button>
          </div>

          {canQueryLocalHost && onOpenAgentHubRunner ? (
            <button
              type="button"
              className="ctx-host-runner-link"
              onClick={onOpenAgentHubRunner}
            >
              <span>
                <span className={`remote-status-dot${localRunnerDotClass ? ` ${localRunnerDotClass}` : ''}`} />
                <span title={localRunnerLabel}>{localRunnerLabel}</span>
              </span>
              <span className="ctx-host-runner-arrow">›</span>
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

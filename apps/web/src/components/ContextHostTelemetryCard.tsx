/**
 * Osmat — Right Context Sidebar & Modal PC Telemetry & 1-Click Runner Remote Control Card (`ContextHostTelemetryCard.tsx`).
 * Displays live hardware metrics (OS, Activity/Power, CPU, Memory, Disk) for the local PC
 * or online AgentHub workstations and exposes 1-click zero-config Runner-tunneled Remote Control.
 * Zero mock telemetry; strictly on-demand sampling via `/v1/desktop/system-status` or `/v3/remote/runners/:id/system`.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { formatSampledAtLabel, formatStorageBytes } from '../lib/remoteDesktopClient';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { useHostTelemetry } from '../state/useHostTelemetry';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { getDesktopOsmatRunnerStatus, isMobilePlatformContext, isTauriDesktopHost } from '../utils/tauriHostBridge';
import {
  buildHostTelemetryTargets,
  formatCompactActivity,
  formatCompactPower,
  meterTone,
  resolveEffectiveHostTelemetryTarget,
  resolveHostTelemetryOnline,
  resolveLocalRunnerReadiness,
  resolveLocalRunnerReadinessDisplay,
  shortCpuLabel,
  toNullablePct,
  type LocalRunnerReadiness,
} from './contextHostTelemetryHelpers';
import { createBoundedAbort, raceWithAbortSignal, subscribeWakeRefresh } from './runnerSidecarHelpers';
import {
  IconCpu,
  IconHardDrive,
  IconMemory,
  IconMonitor,
  IconPlug,
  IconRefresh,
  IconSliders,
} from './Icons';

export {
  buildHostTelemetryTargets,
  resolveLocalRunnerReadiness,
  resolveLocalRunnerReadinessDisplay,
  type LocalRunnerReadiness,
};

const LOCAL_RUNNER_PROBE_TIMEOUT_MS = 10_000;

export interface ContextHostTelemetryCardProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  remoteDesktop?: RemoteDesktopStore;
  onOpenAgentHubRunner?: () => void;
  onBeforeNavigate?: () => void;
  onBindWorkstation?: () => void;
  variant?: 'compact' | 'spacious' | 'drawer';
  refreshSignal?: number;
}

export function ContextHostTelemetryCard({
  store,
  agentHub,
  remoteDesktop,
  onOpenAgentHubRunner,
  onBeforeNavigate,
  onBindWorkstation,
  variant = 'compact',
  refreshSignal = 0,
}: ContextHostTelemetryCardProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities?.platform, store.connectionMode, false);
  const canQueryLocalHost =
    !showMobileOnly &&
    store.connectionMode !== 'android-standalone' &&
    store.connectionMode !== 'platform-gateway' &&
    store.connectionMode !== 'browser-local';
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

  const effectiveTarget = useMemo<ActiveDeviceDetailTarget | null>(
    () =>
      resolveEffectiveHostTelemetryTarget({
        targets,
        selectedKey,
        activeRunnerId,
        canQueryLocalHost,
      }),
    [activeRunnerId, canQueryLocalHost, selectedKey, targets],
  );

  useEffect(() => {
    if (activeRunnerId) {
      setSelectedKey(activeRunnerId);
    }
  }, [activeRunnerId]);

  const targetDeviceKey = effectiveTarget?.deviceKey ?? '';
  const targetRunnerId = effectiveTarget?.runnerId ?? '';
  const targetIsLocalHost = Boolean(effectiveTarget?.isLocalHost);
  const targetOnline = Boolean(effectiveTarget?.online);
  const [localRunnerReadiness, setLocalRunnerReadiness] = useState<LocalRunnerReadiness | null>(null);

  const {
    snapshot: activeSnapshot,
    loading,
    errorMsg,
    showStale,
    refresh: loadSnapshot,
  } = useHostTelemetry({
    enabled: Boolean(effectiveTarget),
    deviceKey: targetDeviceKey,
    runnerId: targetRunnerId,
    isLocalHost: targetIsLocalHost,
    online: targetOnline,
    isEn,
    onLocalSnapshot: (snapshot) => {
      const nextHostname = snapshot.hostname?.trim();
      if (nextHostname) {
        setLocalHostname(nextHostname);
        if (canQueryLocalHost) {
          remoteDesktop?.setLocalHostname?.(nextHostname);
        }
      }
    },
  });

  const syncLocalHostname = remoteDesktop?.setLocalHostname;
  useEffect(() => {
    if (!syncLocalHostname) return;
    if (!canQueryLocalHost) {
      syncLocalHostname('');
    } else if (localHostname) {
      syncLocalHostname(localHostname);
    }
  }, [canQueryLocalHost, localHostname, syncLocalHostname]);

  const mountedRef = useRef(true);
  const runnerProbeSeqRef = useRef(0);
  const runnerProbeAbortRef = useRef<AbortController | null>(null);

  const probeLocalRunner = useCallback(async () => {
    if (!canQueryLocalHost) return;
    runnerProbeAbortRef.current?.abort();
    const bound = createBoundedAbort(LOCAL_RUNNER_PROBE_TIMEOUT_MS);
    runnerProbeAbortRef.current = bound.ctrl;
    const seq = ++runnerProbeSeqRef.current;
    const signal =
      typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.any([bound.ctrl.signal, AbortSignal.timeout(LOCAL_RUNNER_PROBE_TIMEOUT_MS)])
        : bound.ctrl.signal;
    try {
      if (isTauriDesktopHost()) {
        const native = await raceWithAbortSignal(getDesktopOsmatRunnerStatus(), signal);
        if (!mountedRef.current || signal.aborted || seq !== runnerProbeSeqRef.current) return;
        if (native) {
          setLocalRunnerReadiness(resolveLocalRunnerReadiness(native));
          setLocalRunnerId(native.deviceId?.trim() ?? '');
          return;
        }
      }
      if (!mountedRef.current || signal.aborted || seq !== runnerProbeSeqRef.current) return;
      const url = resolveHubApiUrl('/v1/desktop/osmat-runner/status');
      const res = await fetchWithAndroidLoopbackAuth(url, { signal });
      const data = (await raceWithAbortSignal(res.json(), signal).catch((jsonErr) => {
        if (signal.aborted || bound.isTimedOut()) throw jsonErr;
        return null;
      })) as {
        runner?: {
          running?: boolean;
          deviceId?: string | null;
          boundGateway?: string | null;
          remoteConnected?: boolean | null;
        };
      } | null;
      if (!mountedRef.current || signal.aborted || seq !== runnerProbeSeqRef.current) return;
      if (res.ok && data?.runner) {
        setLocalRunnerReadiness(resolveLocalRunnerReadiness(data.runner));
        setLocalRunnerId(data.runner.deviceId?.trim() ?? '');
      } else {
        setLocalRunnerReadiness(null);
        setLocalRunnerId('');
      }
    } catch {
      if (
        mountedRef.current &&
        seq === runnerProbeSeqRef.current &&
        (!bound.ctrl.signal.aborted || bound.isTimedOut())
      ) {
        setLocalRunnerReadiness(null);
        setLocalRunnerId('');
      }
    } finally {
      bound.cleanup();
      if (runnerProbeAbortRef.current === bound.ctrl) {
        runnerProbeAbortRef.current = null;
      }
    }
  }, [canQueryLocalHost]);

  const agentHubAuthFingerprint = store.settings?.agentHubAuthFingerprint ?? '';
  const agentHubBaseUrl = store.settings?.agentHubBaseUrl ?? '';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runnerProbeSeqRef.current += 1;
      runnerProbeAbortRef.current?.abort();
      runnerProbeAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!canQueryLocalHost) {
      runnerProbeSeqRef.current += 1;
      runnerProbeAbortRef.current?.abort();
      runnerProbeAbortRef.current = null;
      setLocalRunnerReadiness(null);
      setLocalRunnerId('');
      return;
    }
    void probeLocalRunner();
    return subscribeWakeRefresh(() => {
      void probeLocalRunner();
    });
  }, [canQueryLocalHost, agentHubAuthFingerprint, agentHubBaseUrl, probeLocalRunner]);

  const prevRunnersRef = useRef(agentHub?.runners);
  useEffect(() => {
    const nextRunners = agentHub?.runners;
    if (prevRunnersRef.current === nextRunners) return;
    prevRunnersRef.current = nextRunners;
    if (!canQueryLocalHost || localRunnerId || !nextRunners?.length) return;
    void probeLocalRunner();
  }, [agentHub?.runners, canQueryLocalHost, localRunnerId, probeLocalRunner]);

  const prevRefreshSignalRef = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal === prevRefreshSignalRef.current) return;
    prevRefreshSignalRef.current = refreshSignal;
    if (refreshSignal <= 0) return;
    void loadSnapshot(true);
    if (canQueryLocalHost) void probeLocalRunner();
  }, [canQueryLocalHost, loadSnapshot, probeLocalRunner, refreshSignal]);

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
  const snapshotFreshness = { stale: showStale, hasError: Boolean(errorMsg) };
  const telemetryOnline = resolveHostTelemetryOnline(effectiveTarget, activeSnapshot, snapshotFreshness);
  const powerLabel = formatCompactPower(activeSnapshot, isEn);
  const activityLabel = formatCompactActivity(activeSnapshot, telemetryOnline, isEn);
  const cpuPct = toNullablePct(activeSnapshot?.cpu.usagePct);
  const memPct = toNullablePct(activeSnapshot?.memory.usedPct);
  const diskPct = toNullablePct(activeSnapshot?.disk.usedPct);
  const cpuLabel = activeSnapshot ? shortCpuLabel(activeSnapshot.cpu.model, activeSnapshot.cpu.logicalCores, isEn) : '';
  const sampledAtText = activeSnapshot ? formatSampledAtLabel(activeSnapshot.sampledAt) : '--';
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
      className={`ctx-host-section${variant === 'spacious' ? ' is-spacious' : variant === 'drawer' ? ' is-drawer' : ''}`}
      aria-label={sectionHeading}
    >
      {variant !== 'drawer' ? (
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
              onClick={() => {
                void loadSnapshot(true);
                if (canQueryLocalHost) void probeLocalRunner();
              }}
            >
              <IconRefresh size={13} className={loading ? 'is-spinning' : undefined} />
            </button>
          ) : null}
        </div>
      ) : null}

      {targets.length > 1 ? (
        <div className="ctx-host-switcher" role="group" aria-label={isEn ? 'Select computer' : '选择电脑'}>
          {targets.map((item) => {
            const active = effectiveTarget?.deviceKey === item.deviceKey;
            const chipOnline = resolveHostTelemetryOnline(
              item,
              active ? activeSnapshot : null,
              active ? snapshotFreshness : { stale: false, hasError: false },
            );
            const fullTitle = item.disambiguator ? `${item.deviceName} (${item.disambiguator})` : item.deviceName;
            return (
              <button
                key={item.deviceKey}
                type="button"
                className={`ctx-host-chip${active ? ' active' : ''}`}
                aria-pressed={active}
                title={fullTitle}
                onClick={() => setSelectedKey(item.isLocalHost ? 'local-host' : item.deviceKey)}
              >
                <span className={`remote-status-dot ${chipOnline ? 'online' : ''}`} />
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
            {onBindWorkstation
              ? (isEn
                ? 'Bind an Osmat workstation in Settings to inspect PC hardware and open Remote Control.'
                : '前往设置绑定 Osmat 电脑工作站后，可在此查看硬件负载并开启远程操控。')
              : (isEn
                ? 'Generate a binding code above or sign in on Osmat Desktop to inspect PC hardware and open Remote Control.'
                : '在上方生成绑定码，或在电脑端 Osmat 直接登录账号，即可查看硬件负载并开启远程操控。')}
          </p>
          {onBindWorkstation && <button
            type="button"
            className="btn btn-compact btn-subtle"
            onClick={() => {
              onBeforeNavigate?.();
              onBindWorkstation();
            }}
          >
            <IconSliders size={13} />
            <span>{isEn ? 'Bind Workstation' : '前往绑定工作站'}</span>
          </button>}
        </div>
      ) : (
        <div className="ctx-host-card">
          <div className="ctx-host-head">
            <div className="ctx-host-identity">
              <span className={`remote-status-dot ${telemetryOnline ? 'online' : ''}`} />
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
              {cpuLabel ? (
                <div className="ctx-host-cpu-model" title={activeSnapshot.cpu.model || cpuLabel}>
                  {cpuLabel}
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

              {activeSnapshot.source || activeSnapshot.sampledAt || activeSnapshot.cached || showStale ? (
                <div className="ctx-host-freshness" role="status">
                  <span className="ctx-host-freshness-left">
                    {activeSnapshot.source ? <span className="mono">{activeSnapshot.source}</span> : null}
                    {activeSnapshot.source && activeSnapshot.sampledAt ? <span aria-hidden="true">·</span> : null}
                    {activeSnapshot.sampledAt ? (
                      <time className="tabular" dateTime={activeSnapshot.sampledAt} title={activeSnapshot.sampledAt}>
                        {isEn ? `Sampled ${sampledAtText}` : `采样 ${sampledAtText}`}
                      </time>
                    ) : null}
                  </span>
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
            <div className="ctx-host-error" role={errorMsg || (!targetIsLocalHost && !effectiveTarget.online) ? 'alert' : undefined}>
              <p className="ctx-section-caption ctx-host-error-msg">
                {errorMsg ||
                  (!targetIsLocalHost && !targetRunnerId
                    ? (isEn
                        ? 'Runner not bound on this workstation. Sign in and start Osmat on that computer first.'
                        : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat。')
                    : !targetIsLocalHost && !effectiveTarget.online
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

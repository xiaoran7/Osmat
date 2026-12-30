/**
 * Workstation Device Detail Bottom Sheet / Modal (`DeviceDetailSheet.tsx`).
 * Displays live OS version, activity & AC power status, CPU / Memory / Disk meters,
 * running tasks shortcut, version status, and 1-click zero-config Runner-tunneled Remote Control.
 * Uses native `<dialog closedby="any">` with click-outside fallback and Android back-stack support.
 * Author: Tanner
 */
import { useId, useRef } from 'react';
import '../styles/device-remote.css';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import { formatSampledAtLabel, formatStorageBytes } from '../lib/remoteDesktopClient';
import { useHostTelemetry } from '../state/useHostTelemetry';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { resolveHostTelemetryOnline } from './contextHostTelemetryHelpers';
import {
  IconAlertFence,
  IconCheck,
  IconClose,
  IconCpu,
  IconHardDrive,
  IconMemory,
  IconMonitor,
  IconPlug,
  IconRefresh,
} from './Icons';

export interface DeviceDetailSheetProps {
  target: ActiveDeviceDetailTarget | null;
  remoteDesktop: RemoteDesktopStore;
  isEn: boolean;
  onClose: () => void;
  onViewTasks: (target: ActiveDeviceDetailTarget) => void;
  onToast: (msg: string) => void;
}

function toNullablePct(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value)))
    : null;
}

function formatActivityLabel(snap: DeviceSystemSnapshot | null, online: boolean, isEn: boolean): string {
  if (!online) return isEn ? 'Offline' : '离线';
  if (!snap) return isEn ? 'Online' : '在线';
  if (snap.activityState === 'active') return isEn ? 'In Use' : '正在使用';
  if (snap.activityState === 'idle') {
    if (typeof snap.idleSeconds === 'number' && Number.isFinite(snap.idleSeconds) && snap.idleSeconds >= 0) {
      const mins = Math.max(1, Math.floor(snap.idleSeconds / 60));
      return isEn ? `Idle ${mins}m` : `空闲 ${mins} 分钟`;
    }
    return isEn ? 'Idle' : '空闲';
  }
  return isEn ? 'Online' : '在线';
}

function formatPowerLabel(snap: DeviceSystemSnapshot | null, isEn: boolean): string | null {
  if (!snap?.power) return null;
  const { source, batteryPct, charging } = snap.power;
  const hasBatteryPct = typeof batteryPct === 'number' && Number.isFinite(batteryPct);
  if (source === 'ac') {
    if (hasBatteryPct && batteryPct < 100 && charging) {
      return isEn ? `Charging ${batteryPct}%` : `充电中 ${batteryPct}%`;
    }
    return isEn ? 'Plugged in' : '已接电源';
  }
  if (source === 'battery') {
    return hasBatteryPct
      ? (isEn ? `Battery ${batteryPct}%` : `电池 ${batteryPct}%`)
      : (isEn ? 'On Battery' : '电池供电');
  }
  return null;
}

export function DeviceDetailSheet({
  target,
  remoteDesktop,
  isEn,
  onClose,
  onViewTasks,
  onToast,
}: DeviceDetailSheetProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const hasTarget = Boolean(target);

  const {
    snapshot: activeSnapshot,
    loading,
    errorMsg,
    showStale,
    refresh: loadTelemetry,
  } = useHostTelemetry({
    enabled: hasTarget,
    deviceKey: target?.deviceKey ?? '',
    runnerId: target?.runnerId ?? '',
    isLocalHost: Boolean(target?.isLocalHost),
    online: Boolean(target?.online),
    isEn,
    messages: {
      runnerNotBound: isEn
        ? 'This workstation is not bound to osmat-runner yet. Sign in and start Osmat on that computer first.'
        : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat。',
      offlinePaused: isEn
        ? 'Workstation is currently offline. Confirm Osmat is running on the computer, then retry.'
        : '工作站当前离线，已暂停远端硬件探测，请确认电脑端 Osmat 已运行后重试。',
      localTimeout: isEn ? 'Local telemetry timed out after 10s. Please retry.' : '读取本机硬件状态超时（10s），请重试。',
      localUnavailable: isEn ? 'Unable to read local host status' : '无法读取本机状态',
      remoteUnavailable: isEn ? 'Host telemetry unavailable' : '暂未获取到该工作站的硬件状态',
    },
  });

  useNativeModalDialog(dialogRef, hasTarget, onClose);

  if (!target) {
    return (
      <dialog
        ref={dialogRef}
        className="dev-detail-dialog"
        aria-labelledby={titleId}
        {...({ closedby: 'any' } as Record<string, unknown>)}
      />
    );
  }

  const telemetryOnline = resolveHostTelemetryOnline(target, activeSnapshot, {
    stale: showStale,
    hasError: Boolean(errorMsg),
  });
  const powerLabel = formatPowerLabel(activeSnapshot, isEn);
  const activityLabel = formatActivityLabel(activeSnapshot, telemetryOnline, isEn);
  const osSubtitle = activeSnapshot
    ? `${activeSnapshot.osName}${activeSnapshot.osVersion ? ` · ${activeSnapshot.osVersion}` : ''}`
    : (target.isLocalHost ? (isEn ? 'Local Workstation' : '本机工作站') : (isEn ? 'AgentHub Workstation' : 'AgentHub 远端工作站'));

  const cpuPct = toNullablePct(activeSnapshot?.cpu.usagePct);
  const memPct = toNullablePct(activeSnapshot?.memory.usedPct);
  const diskPct = toNullablePct(activeSnapshot?.disk.usedPct);
  const sampledAtText = activeSnapshot ? formatSampledAtLabel(activeSnapshot.sampledAt) : '--';
  const unavailableText = isEn ? 'Unavailable' : '暂不可用';
  const canLaunchRemote = Boolean(target.runnerId && target.online);
  const canRetryProbe = Boolean(target.isLocalHost || target.runnerId);

  const handleOpenRemoteDesktop = () => {
    if (!target.runnerId) {
      onToast(isEn ? 'Bind osmat-runner on this computer first' : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat');
      return;
    }
    if (!target.online) {
      onToast(isEn ? 'Workstation is currently offline' : '该工作站当前离线，请确认电脑端 Osmat 已运行');
      return;
    }
    remoteDesktop.openRemoteDesktop(target);
  };

  return (
    <dialog
      ref={dialogRef}
      className="dev-detail-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, unknown>)}
    >
      <div className="dev-detail-sheet">
        <div className="dev-detail-handle" aria-hidden="true" />
        <div className="dev-detail-scroll">
          {/* 1. Device Identity Header */}
          <header className="dev-detail-header">
            <div className="dev-detail-head-left">
              <div className="dev-detail-avatar" aria-hidden="true">
                <IconMonitor size={24} />
                <span className={`dev-detail-avatar-dot${telemetryOnline ? ' is-online' : ''}`} />
              </div>
              <div className="dev-detail-title-col">
                <div className="dev-detail-title-row">
                  <h2 id={titleId} className="dev-detail-title">{target.deviceName}</h2>
                  {target.isLocalHost ? (
                    <span className="dev-detail-tag">{isEn ? 'Local' : '本机'}</span>
                  ) : target.disambiguator ? (
                    <span className="dev-detail-tag mono">{target.disambiguator}</span>
                  ) : null}
                </div>
                <div className="dev-detail-sub">{osSubtitle}</div>
                <div className="dev-detail-meta-row">
                  <span>{activityLabel}</span>
                  {powerLabel ? (
                    <span className="dev-detail-meta-item">
                      <IconPlug size={13} />
                      <span>{powerLabel}</span>
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              aria-label={isEn ? 'Close device details' : '关闭设备详情'}
              onClick={onClose}
            >
              <IconClose size={15} />
            </button>
          </header>

          {/* 2. Dual Primary Action Pills */}
          <div className="dev-detail-cta-row">
            <button
              type="button"
              className="dev-detail-cta is-primary"
              onClick={() => {
                onClose();
                onViewTasks(target);
              }}
            >
              <span>{isEn ? 'View Tasks' : '查看任务'}</span>
            </button>
            <button
              type="button"
              className="dev-detail-cta is-secondary"
              disabled={!canLaunchRemote}
              onClick={handleOpenRemoteDesktop}
            >
              <span>{isEn ? 'Remote Control' : '远程操控'}</span>
            </button>
          </div>

          {/* 3. Live Hardware Telemetry */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }} aria-label={isEn ? 'Live Status' : '实时状态'}>
            <div className="dev-detail-sec-head">
              <span className="dev-detail-sec-label">{isEn ? 'Live Status' : '实时状态'}</span>
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={loading || !canRetryProbe}
                onClick={() => void loadTelemetry(true)}
              >
                <IconRefresh size={13} className={loading ? 'is-spinning' : undefined} />
                <span>{loading ? (isEn ? 'Sampling…' : '刷新中…') : (isEn ? 'Refresh' : '刷新')}</span>
              </button>
            </div>

            {activeSnapshot ? (
              <div className="dev-telemetry-freshness" role="status">
                <span className="dev-telemetry-source mono">{activeSnapshot.source}</span>
                <span className="dev-telemetry-dot" aria-hidden="true">·</span>
                <time className="tabular" dateTime={activeSnapshot.sampledAt || undefined} title={activeSnapshot.sampledAt || undefined}>
                  {isEn ? `Sampled ${sampledAtText}` : `采样 ${sampledAtText}`}
                </time>
                {activeSnapshot.cached ? <span className="dev-telemetry-pill">{isEn ? 'Cached' : '缓存'}</span> : null}
                {showStale ? <span className="dev-telemetry-pill is-stale">{isEn ? 'Stale' : '已过期'}</span> : null}
              </div>
            ) : null}

            {activeSnapshot && errorMsg ? (
              <div
                className="dev-metric-card"
                role="alert"
                style={{ padding: '10px 12px', gap: 8, borderColor: 'var(--danger-border)' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: '1 1 180px', fontSize: 12.5, lineHeight: 1.45 }}>
                    <IconAlertFence size={14} />
                    <span className="muted-text" style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                      {errorMsg}
                    </span>
                  </div>
                  {canRetryProbe ? (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={loading}
                      onClick={() => void loadTelemetry(true)}
                    >
                      <IconRefresh size={12} className={loading ? 'is-spinning' : undefined} />
                      <span>{isEn ? 'Retry' : '重试'}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {loading && !activeSnapshot ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-busy="true">
                <div className="osmat-skeleton-card" style={{ height: 112 }} />
                <div className="dev-metric-grid">
                  <div className="osmat-skeleton-card" style={{ height: 108 }} />
                  <div className="osmat-skeleton-card" style={{ height: 108 }} />
                </div>
              </div>
            ) : activeSnapshot ? (
              <>
                <article className="dev-metric-card">
                  <div className="dev-metric-top">
                    <div style={{ minWidth: 0 }}>
                      <span className="dev-metric-label">
                        <IconCpu size={14} />
                        <span>CPU</span>
                      </span>
                      <div className="dev-metric-model" title={activeSnapshot.cpu.model}>{activeSnapshot.cpu.model}</div>
                    </div>
                    <div className="dev-metric-big">{cpuPct !== null ? `${cpuPct}%` : '--'}</div>
                  </div>
                  <progress
                    className={`dev-meter${cpuPct === null ? ' is-unknown' : cpuPct >= 80 ? ' is-warn' : cpuPct >= 60 ? ' is-high' : ''}`}
                    max={100}
                    value={cpuPct ?? 0}
                    aria-label={isEn ? 'CPU usage percentage' : 'CPU 使用率'}
                    aria-valuetext={cpuPct !== null ? `${cpuPct}%` : unavailableText}
                  />
                  <div className="dev-metric-foot">
                    <span>
                      {activeSnapshot.cpu.logicalCores !== null
                        ? `${activeSnapshot.cpu.logicalCores} ${isEn ? 'cores' : '核'}`
                        : (isEn ? 'Cores unavailable' : '核心数暂不可用')}
                      {cpuPct === null ? ` · ${unavailableText}` : ''}
                    </span>
                    <span className="dev-task-pill">
                      <span className="dev-task-pill-dot" />
                      <span>
                        {target.runningTaskCount} {isEn ? 'tasks running' : '个任务运行中'}
                      </span>
                    </span>
                  </div>
                </article>

                <div className="dev-metric-grid">
                  <article className="dev-metric-card">
                    <span className="dev-metric-label">
                      <IconMemory size={14} />
                      <span>{isEn ? 'Memory' : '内存'}</span>
                    </span>
                    <div>
                      <span className="dev-metric-big">{formatStorageBytes(activeSnapshot.memory.availableBytes)}</span>
                      <span className="dev-metric-big-unit">
                        {activeSnapshot.memory.availableBytes !== null ? (isEn ? 'free' : '可用') : unavailableText}
                      </span>
                    </div>
                    <progress
                      className={`dev-meter${memPct === null ? ' is-unknown' : memPct >= 85 ? ' is-warn' : ''}`}
                      max={100}
                      value={memPct ?? 0}
                      aria-label={isEn ? 'Memory usage percentage' : '内存占用率'}
                      aria-valuetext={memPct !== null ? `${memPct}%` : unavailableText}
                    />
                    <div className="dev-metric-foot">
                      <span>
                        {activeSnapshot.memory.totalBytes !== null
                          ? `${isEn ? 'Total' : '共'} ${formatStorageBytes(activeSnapshot.memory.totalBytes)} · ${isEn ? 'Used' : '已用'} ${memPct !== null ? `${memPct}%` : '--'}`
                          : (isEn ? 'Memory probe unavailable' : '内存指标暂不可用')}
                      </span>
                    </div>
                  </article>

                  <article className="dev-metric-card">
                    <span className="dev-metric-label">
                      <IconHardDrive size={14} />
                      <span>{isEn ? 'Disk' : '磁盘'}</span>
                    </span>
                    <div>
                      <span className="dev-metric-big">{formatStorageBytes(activeSnapshot.disk.freeBytes)}</span>
                      <span className="dev-metric-big-unit">
                        {activeSnapshot.disk.freeBytes !== null ? (isEn ? 'left' : '剩余') : unavailableText}
                      </span>
                    </div>
                    <progress
                      className={`dev-meter${diskPct === null ? ' is-unknown' : diskPct >= 88 ? ' is-warn' : ''}`}
                      max={100}
                      value={diskPct ?? 0}
                      aria-label={isEn ? 'Disk usage percentage' : '磁盘占用率'}
                      aria-valuetext={diskPct !== null ? `${diskPct}%` : unavailableText}
                    />
                    <div className="dev-metric-foot">
                      <span>
                        {activeSnapshot.disk.totalBytes !== null
                          ? `${isEn ? 'Total' : '共'} ${formatStorageBytes(activeSnapshot.disk.totalBytes)} · ${isEn ? 'Used' : '已用'} ${diskPct !== null ? `${diskPct}%` : '--'}`
                          : (isEn ? 'Disk probe unavailable' : '磁盘指标暂不可用')}
                      </span>
                    </div>
                  </article>
                </div>
              </>
            ) : (
              <div className="dev-metric-card" style={{ gap: 8 }} role={errorMsg || !target.online || !canRetryProbe ? 'alert' : undefined}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 500 }}>
                    <IconAlertFence size={15} />
                    <span>
                      {!target.isLocalHost && !target.runnerId
                        ? (isEn ? 'Runner not bound' : '尚未绑定执行器')
                        : !target.isLocalHost && !target.online
                          ? (isEn ? 'Workstation is offline' : '工作站当前离线')
                          : errorMsg
                            ? (isEn ? 'Failed to read hardware telemetry' : '读取硬件状态失败')
                            : (isEn ? 'Hardware telemetry unavailable' : '暂未获取到实时硬件指标')}
                    </span>
                  </div>
                  {canRetryProbe ? (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={loading}
                      onClick={() => void loadTelemetry(true)}
                    >
                      <IconRefresh size={12} className={loading ? 'is-spinning' : undefined} />
                      <span>{isEn ? 'Retry' : '重试'}</span>
                    </button>
                  ) : null}
                </div>
                <span className="muted-text" style={{ fontSize: 12.5, lineHeight: 1.55, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  {errorMsg ||
                    (!target.isLocalHost && !target.runnerId
                      ? (isEn
                          ? 'This workstation is not bound to osmat-runner yet. Sign in and start Osmat on that computer first.'
                          : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat。')
                      : !target.isLocalHost && !target.online
                        ? (isEn
                            ? 'Confirm Osmat is running on the remote PC, then retry.'
                            : '请确认远端电脑已运行 Osmat 后手动重试。')
                        : (isEn
                            ? 'Telemetry has not been reported yet. Retry after confirming osmat-runner is up to date.'
                            : '工作站暂未上报实时硬件指标，请确认 osmat-runner 已就绪后重试。'))}
                </span>
              </div>
            )}
          </section>

          {/* 4. System, Version & Runner-Tunneled Remote Control Status */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-label={isEn ? 'System & Remote Control' : '系统与远控'}>
            <span className="dev-detail-sec-label">{isEn ? 'System & Version' : '系统与版本'}</span>
            <div className="dev-sys-list">
              <div className="dev-sys-row">
                <strong>
                  {activeSnapshot?.version.component === 'agenthub-runner'
                    ? (isEn ? 'osmat-runner version' : 'osmat-runner 版本')
                    : (isEn ? 'Osmat version' : 'Osmat 版本')}
                </strong>
                <span className="dev-sys-val">
                  {activeSnapshot?.version.upToDate === true ? (
                    <span className="dev-sys-ok-icon" aria-hidden="true"><IconCheck size={14} /></span>
                  ) : null}
                  <span>
                    {activeSnapshot?.version.currentVersion
                      ? `${activeSnapshot.version.currentVersion}${
                          activeSnapshot.version.upToDate === false && activeSnapshot.version.latestVersion
                            ? (isEn ? ` · Update ${activeSnapshot.version.latestVersion}` : ` · 可更新 ${activeSnapshot.version.latestVersion}`)
                            : activeSnapshot.version.upToDate === true
                              ? (isEn ? ' · Up to date' : ' · 已是最新版本')
                              : ''
                        }`
                      : (isEn ? 'Unavailable' : '待采集')}
                  </span>
                </span>
              </div>
              <div className="dev-sys-row">
                <strong>{isEn ? 'Remote Control' : '远程操控'}</strong>
                <span className="dev-sys-val">
                  {canLaunchRemote ? (
                    <span className="dev-sys-ok-icon" aria-hidden="true"><IconCheck size={14} /></span>
                  ) : null}
                  <span>
                    {canLaunchRemote
                      ? (isEn ? 'Public · Runner Auth' : '公网直连 · 复用 Runner 认证')
                      : target.runnerId
                        ? (isEn ? 'Runner Offline' : target.isLocalHost ? '远端通道离线' : '工作站当前离线')
                        : (isEn ? 'Runner Not Bound' : '未绑定 osmat-runner')}
                  </span>
                </span>
              </div>
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
}

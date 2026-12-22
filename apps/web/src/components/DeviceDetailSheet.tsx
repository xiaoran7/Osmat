/**
 * Workstation Device Detail Bottom Sheet / Modal (`DeviceDetailSheet.tsx`).
 * Displays live OS version, activity & AC power status, CPU / Memory / Disk meters,
 * running tasks shortcut, version status, and 1-click zero-config Runner-tunneled Remote Control.
 * Uses native `<dialog closedby="any">` with click-outside fallback and Android back-stack support.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import '../styles/device-remote.css';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import {
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  formatStorageBytes,
} from '../lib/remoteDesktopClient';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../state/useRemoteDesktopStore';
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
import { registerOverlayBackHandler } from './Primitives';

export interface DeviceDetailSheetProps {
  target: ActiveDeviceDetailTarget | null;
  remoteDesktop: RemoteDesktopStore;
  isEn: boolean;
  onClose: () => void;
  onViewTasks: (target: ActiveDeviceDetailTarget) => void;
  onToast: (msg: string) => void;
}

function formatActivityLabel(snap: DeviceSystemSnapshot | null, online: boolean, isEn: boolean): string {
  if (!online) return isEn ? 'Offline' : '离线';
  if (!snap) return isEn ? 'Online' : '在线';
  if (snap.activityState === 'active') return isEn ? 'In Use' : '正在使用';
  if (snap.activityState === 'idle') {
    const mins = Math.max(1, Math.floor((snap.idleSeconds ?? 300) / 60));
    return isEn ? `Idle ${mins}m` : `空闲 ${mins} 分钟`;
  }
  return isEn ? 'Online' : '在线';
}

function formatPowerLabel(snap: DeviceSystemSnapshot | null, isEn: boolean): string | null {
  if (!snap) return null;
  const { source, batteryPct, charging } = snap.power;
  if (source === 'ac') {
    if (batteryPct !== null && batteryPct < 100 && charging) {
      return isEn ? `Charging ${batteryPct}%` : `充电中 ${batteryPct}%`;
    }
    return isEn ? 'Plugged in' : '已接电源';
  }
  if (source === 'battery') {
    return batteryPct !== null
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
  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const prevTargetKeyRef = useRef('');
  const [loading, setLoading] = useState(false);
  const [snapshot, setSnapshot] = useState<DeviceSystemSnapshot | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  const hasTarget = Boolean(target);
  const targetDeviceKey = target?.deviceKey ?? '';
  const targetRunnerId = target?.runnerId ?? '';
  const targetIsLocalHost = Boolean(target?.isLocalHost);
  const targetOnline = Boolean(target?.online);
  const targetDeviceName = target?.deviceName ?? '';

  useEffect(() => {
    return () => {
      loadSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const loadTelemetry = useCallback(
    async (force: boolean) => {
      abortRef.current?.abort();
      abortRef.current = null;
      if (!hasTarget) {
        loadSeqRef.current += 1;
        prevTargetKeyRef.current = '';
        setLoading(false);
        return;
      }
      if (prevTargetKeyRef.current !== targetDeviceKey) {
        prevTargetKeyRef.current = targetDeviceKey;
        setSnapshot(null);
      }
      if (!targetIsLocalHost && !targetRunnerId) {
        loadSeqRef.current += 1;
        setLoading(false);
        setSnapshot(null);
        setErrorMsg(
          isEn
            ? 'This workstation is not bound to osmat-runner yet. Sign in and start Osmat on that computer first.'
            : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat 后重试。',
        );
        return;
      }
      if (!targetIsLocalHost && !targetOnline) {
        loadSeqRef.current += 1;
        setLoading(false);
        setSnapshot(null);
        setErrorMsg(
          isEn
            ? 'Workstation is currently offline. Confirm Osmat is running on the computer, then retry.'
            : '工作站当前离线，已暂停远端硬件探测，请确认电脑端 Osmat 已运行后重试。',
        );
        return;
      }
      const reqSeq = ++loadSeqRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      const isStale = () => loadSeqRef.current !== reqSeq || controller.signal.aborted;
      setLoading(true);
      setErrorMsg('');
      try {
        if (targetIsLocalHost) {
          const localRes = await fetchLocalDesktopSystemStatus(force, controller.signal);
          if (localRes.aborted || isStale()) return;
          if (localRes.ok && localRes.snapshot) {
            setSnapshot(localRes.snapshot);
          } else {
            setSnapshot(null);
            setErrorMsg(
              localRes.timedOut
                ? (isEn ? 'Local telemetry timed out after 10s. Please retry.' : '读取本机硬件状态超时（10s），请重试。')
                : (localRes.error || (isEn ? 'Unable to read local host status' : '无法读取本机状态')),
            );
          }
          return;
        }
        if (targetRunnerId) {
          const remoteRes = await fetchRemoteRunnerSystemStatus(targetRunnerId, force, controller.signal);
          if (remoteRes.aborted || isStale()) return;
          if (remoteRes.ok && remoteRes.snapshot) {
            setSnapshot(remoteRes.snapshot);
            return;
          }
          if (remoteRes.timedOut) {
            setSnapshot(null);
            setErrorMsg(
              isEn
                ? 'Workstation telemetry timed out after 10s. Check connection and retry.'
                : '读取工作站硬件状态超时（10s），请检查连接后重试。',
            );
            return;
          }
          const isAndroidWebView =
            typeof window !== 'undefined' &&
            Boolean((window as unknown as { OsmatAndroidBridge?: unknown }).OsmatAndroidBridge);
          if (!isAndroidWebView) {
            const localProbe = await fetchLocalDesktopSystemStatus(force, controller.signal);
            if (localProbe.aborted || isStale()) return;
            if (
              localProbe.ok &&
              localProbe.snapshot &&
              localProbe.snapshot.hostname.toLowerCase() === targetDeviceName.trim().toLowerCase()
            ) {
              setSnapshot(localProbe.snapshot);
              return;
            }
          }
          setSnapshot(null);
          setErrorMsg(remoteRes.error || (isEn ? 'Host telemetry unavailable' : '暂未获取到该工作站的硬件状态'));
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (!isStale()) setLoading(false);
      }
    },
    [hasTarget, isEn, targetDeviceKey, targetDeviceName, targetIsLocalHost, targetOnline, targetRunnerId],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (hasTarget) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [hasTarget]);

  useEffect(() => {
    if (!hasTarget) {
      loadSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      prevTargetKeyRef.current = '';
      setSnapshot(null);
      setErrorMsg('');
      setLoading(false);
      return;
    }
    void loadTelemetry(false);
    return () => {
      loadSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [hasTarget, loadTelemetry]);

  useEffect(() => {
    if (!target) return;
    return registerOverlayBackHandler(() => onClose());
  }, [onClose, target]);

  // Mandatory fallback for browsers without `<dialog closedby="any">` support (Safari).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !target) return;
    if ('closedBy' in HTMLDialogElement.prototype) return;
    let pointerDownOutside = false;
    const isOutside = (clientX: number, clientY: number) => {
      const rect = dialog.getBoundingClientRect();
      return (
        clientY < rect.top ||
        clientY > rect.top + rect.height ||
        clientX < rect.left ||
        clientX > rect.left + rect.width
      );
    };
    const onPointerDown = (event: PointerEvent) => {
      pointerDownOutside = event.target === dialog && isOutside(event.clientX, event.clientY);
    };
    const onBackdropClick = (event: MouseEvent) => {
      const shouldClose =
        pointerDownOutside && event.target === dialog && isOutside(event.clientX, event.clientY);
      pointerDownOutside = false;
      if (shouldClose) dialog.close();
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('click', onBackdropClick);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('click', onBackdropClick);
    };
  }, [target]);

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

  const powerLabel = formatPowerLabel(snapshot, isEn);
  const activityLabel = formatActivityLabel(snapshot, target.online, isEn);
  const osSubtitle = snapshot
    ? `${snapshot.osName}${snapshot.osVersion ? ` · ${snapshot.osVersion}` : ''}`
    : (target.isLocalHost ? (isEn ? 'Local Workstation' : '本机工作站') : (isEn ? 'AgentHub Workstation' : 'AgentHub 远端工作站'));

  const cpuPct = Math.round(snapshot?.cpu.usagePct ?? 0);
  const memPct = Math.round(snapshot?.memory.usedPct ?? 0);
  const diskPct = Math.round(snapshot?.disk.usedPct ?? 0);
  const canLaunchRemote = Boolean(target.runnerId && target.online);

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
      onClose={onClose}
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
                <span className={`dev-detail-avatar-dot${target.online ? ' is-online' : ''}`} />
              </div>
              <div className="dev-detail-title-col">
                <h2 id={titleId} className="dev-detail-title">{target.deviceName}</h2>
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
                disabled={loading}
                onClick={() => void loadTelemetry(true)}
              >
                <IconRefresh size={13} className={loading ? 'is-spinning' : undefined} />
                <span>{loading ? (isEn ? 'Sampling…' : '刷新中…') : (isEn ? 'Refresh' : '刷新')}</span>
              </button>
            </div>

            {loading && !snapshot ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-busy="true">
                <div className="osmat-skeleton-card" style={{ height: 112 }} />
                <div className="dev-metric-grid">
                  <div className="osmat-skeleton-card" style={{ height: 108 }} />
                  <div className="osmat-skeleton-card" style={{ height: 108 }} />
                </div>
              </div>
            ) : snapshot ? (
              <>
                <article className="dev-metric-card">
                  <div className="dev-metric-top">
                    <div style={{ minWidth: 0 }}>
                      <span className="dev-metric-label">
                        <IconCpu size={14} />
                        <span>CPU</span>
                      </span>
                      <div className="dev-metric-model" title={snapshot.cpu.model}>{snapshot.cpu.model}</div>
                    </div>
                    <div className="dev-metric-big">{cpuPct}%</div>
                  </div>
                  <progress
                    className={`dev-meter${cpuPct >= 80 ? ' is-warn' : cpuPct >= 60 ? ' is-high' : ''}`}
                    max={100}
                    value={cpuPct}
                    aria-label={isEn ? 'CPU usage percentage' : 'CPU 使用率'}
                  />
                  <div className="dev-metric-foot">
                    <span>{snapshot.cpu.logicalCores} {isEn ? 'cores' : '核'}</span>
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
                      <span className="dev-metric-big">{formatStorageBytes(snapshot.memory.availableBytes)}</span>
                      <span className="dev-metric-big-unit">{isEn ? 'free' : '可用'}</span>
                    </div>
                    <progress
                      className={`dev-meter${memPct >= 85 ? ' is-warn' : ''}`}
                      max={100}
                      value={memPct}
                      aria-label={isEn ? 'Memory usage percentage' : '内存占用率'}
                    />
                    <div className="dev-metric-foot">
                      <span>
                        {isEn ? 'Total' : '共'} {formatStorageBytes(snapshot.memory.totalBytes)} · {isEn ? 'Used' : '已用'} {memPct}%
                      </span>
                    </div>
                  </article>

                  <article className="dev-metric-card">
                    <span className="dev-metric-label">
                      <IconHardDrive size={14} />
                      <span>{isEn ? 'Disk' : '磁盘'}</span>
                    </span>
                    <div>
                      <span className="dev-metric-big">{formatStorageBytes(snapshot.disk.freeBytes)}</span>
                      <span className="dev-metric-big-unit">{isEn ? 'left' : '剩余'}</span>
                    </div>
                    <progress
                      className={`dev-meter${diskPct >= 88 ? ' is-warn' : ''}`}
                      max={100}
                      value={diskPct}
                      aria-label={isEn ? 'Disk usage percentage' : '磁盘占用率'}
                    />
                    <div className="dev-metric-foot">
                      <span>
                        {isEn ? 'Total' : '共'} {formatStorageBytes(snapshot.disk.totalBytes)} · {isEn ? 'Used' : '已用'} {diskPct}%
                      </span>
                    </div>
                  </article>
                </div>
              </>
            ) : (
              <div className="dev-metric-card" style={{ gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 500 }}>
                    <IconAlertFence size={15} />
                    <span>
                      {!target.isLocalHost && !target.runnerId
                        ? (isEn ? 'Runner not bound' : '尚未绑定执行器')
                        : !target.isLocalHost && !target.online
                          ? (isEn ? 'Workstation offline' : '工作站当前离线')
                          : (isEn ? 'Hardware telemetry not reported yet' : '暂未获取到实时硬件指标')}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={loading}
                    onClick={() => void loadTelemetry(true)}
                  >
                    <IconRefresh size={12} />
                    <span>{isEn ? 'Retry' : '重试'}</span>
                  </button>
                </div>
                <span className="muted-text" style={{ fontSize: 12.5, lineHeight: 1.55, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  {errorMsg ||
                    (!target.isLocalHost && !target.runnerId
                      ? (isEn
                          ? 'This workstation is not bound to osmat-runner yet. Sign in and start Osmat on that computer first.'
                          : '该工作站尚未绑定 osmat-runner，请先在电脑端登录并启动 Osmat 后重试。')
                      : !target.isLocalHost && !target.online
                        ? (isEn
                            ? 'Workstation is currently offline. Confirm Osmat is running on the computer, then retry.'
                            : '工作站当前离线，已暂停远端硬件探测，请确认电脑端 Osmat 已运行后重试。')
                        : (isEn
                            ? 'Workstation is online; upgrade osmat-runner to display live CPU / RAM / Disk.'
                            : '工作站在线，升级本机 osmat-runner 后即可实时展示 CPU / 内存 / 磁盘。'))}
                </span>
              </div>
            )}
          </section>

          {/* 4. System, Version & Runner-Tunneled Remote Control Status */}
          <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }} aria-label={isEn ? 'System & Remote Control' : '系统与远控'}>
            <span className="dev-detail-sec-label">{isEn ? 'System & Version' : '系统与版本'}</span>
            <div className="dev-sys-list">
              <div className="dev-sys-row">
                <strong>{snapshot?.version.component === 'agenthub-runner' ? 'osmat-runner 版本' : 'Osmat 版本'}</strong>
                <span className="dev-sys-val">
                  {snapshot?.version.upToDate === true ? (
                    <span className="dev-sys-ok-icon" aria-hidden="true"><IconCheck size={14} /></span>
                  ) : null}
                  <span>
                    {snapshot?.version.currentVersion
                      ? `${snapshot.version.currentVersion}${
                          snapshot.version.upToDate === false && snapshot.version.latestVersion
                            ? (isEn ? ` · Update ${snapshot.version.latestVersion}` : ` · 可更新 ${snapshot.version.latestVersion}`)
                            : snapshot.version.upToDate === true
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
                        ? (isEn ? 'Runner Offline' : '工作站当前离线')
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

/**
 * Osmat v2.1.1 — Windows Desktop Window Collaboration & Live UIA Inspector Card (Zero Hardcoded Fallbacks).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  DesktopHostDoctorReport,
  DesktopPrintWindowResult,
  DesktopUiaInspectionResult,
  FloorJobVerificationResult,
  LiveDesktopWindowInfo,
} from '@osmat/protocol';
import {
  captureDesktopWindowPrint,
  describeWindowGateBadge,
  fetchDesktopSnapshot,
  formatDesktopSourceLabel,
  inspectDesktopWindowUia,
  verifyDesktopFloorJob,
  type DesktopTelemetrySource,
} from '../utils/desktopDriverClient';
import {
  IconAlertFence, IconCheck, IconLayers, IconMonitor, IconPlay, IconRefresh, IconShieldKey,
} from './Icons';
import { HelpTip } from './Primitives';

type ActiveReceipt =
  | { kind: 'uia'; hwnd: number; exeName: string; data: DesktopUiaInspectionResult }
  | { kind: 'capture'; hwnd: number; exeName: string; data: DesktopPrintWindowResult };

function formatLocalClockTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function WindowsLiveDriverCard({ hostPlatform }: { hostPlatform?: string } = {}) {
  const isNonWindowsHost = Boolean(hostPlatform && hostPlatform !== 'win32' && hostPlatform !== 'windows' && hostPlatform !== 'browser');
  const captionId = useId().replace(/:/g, '');
  const [source, setSource] = useState<DesktopTelemetrySource>('disconnected');
  const [hostStatus, setHostStatus] = useState<DesktopHostDoctorReport | null>(null);
  const [windows, setWindows] = useState<LiveDesktopWindowInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(!isNonWindowsHost);
  const [sampledAt, setSampledAt] = useState<number | null>(null);
  const [refreshError, setRefreshError] = useState<string>('');
  const [driverUnavailable, setDriverUnavailable] = useState<boolean>(false);
  const [floorBusy, setFloorBusy] = useState<boolean>(false);
  const [floorReceipt, setFloorReceipt] = useState<FloorJobVerificationResult | null>(null);
  const [busyHwnd, setBusyHwnd] = useState<number | null>(null);
  const [receipt, setReceipt] = useState<ActiveReceipt | null>(null);
  const mountedRef = useRef<boolean>(true);
  const reqSeqRef = useRef<number>(0);
  const snapshotAbortRef = useRef<AbortController | null>(null);
  const floorSeqRef = useRef<number>(0);
  const floorAbortRef = useRef<AbortController | null>(null);
  const windowActionSeqRef = useRef<number>(0);
  const windowActionAbortRef = useRef<AbortController | null>(null);

  const refreshSnapshot = useCallback(async () => {
    snapshotAbortRef.current?.abort();
    const ctrl = new AbortController();
    snapshotAbortRef.current = ctrl;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const bundle = await fetchDesktopSnapshot(ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || bundle.aborted || seq !== reqSeqRef.current) {
        return;
      }
      const unavailable = bundle.hostStatus?.driverAvailable === false;
      const disconnected = bundle.source === 'disconnected' || unavailable;
      setSource(bundle.source);
      setDriverUnavailable(unavailable);
      if (disconnected) {
        const reason = unavailable
          ? (bundle.hostStatus?.error && !/crates\/win-driver|osmat-win-driver/i.test(bundle.hostStatus.error)
              ? bundle.hostStatus.error
              : '桌面协同组件暂未就绪，已保留上次读取的窗口与回执。')
          : (bundle.error || '本机桌面驱动暂未连接，已保留上次读取的窗口与回执。');
        setRefreshError(reason);
        setHostStatus((prev) => prev ?? bundle.hostStatus);
      } else {
        setRefreshError('');
        setSampledAt(Date.now());
        setHostStatus(bundle.hostStatus);
        setWindows(bundle.windows);
        setReceipt((prev) => {
          if (!prev) return null;
          return bundle.windows.some((w) => w.hwnd === prev.hwnd) ? prev : null;
        });
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!isNonWindowsHost) {
      void refreshSnapshot();
    }
    return () => {
      mountedRef.current = false;
      snapshotAbortRef.current?.abort();
      floorAbortRef.current?.abort();
      windowActionAbortRef.current?.abort();
    };
  }, [isNonWindowsHost, refreshSnapshot]);

  const handleFloorJobVerify = async () => {
    floorAbortRef.current?.abort();
    const ctrl = new AbortController();
    floorAbortRef.current = ctrl;
    const seq = ++floorSeqRef.current;
    setFloorBusy(true);
    try {
      const outcome = await verifyDesktopFloorJob(ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || seq !== floorSeqRef.current) return;
      setFloorReceipt(outcome.result);
    } finally {
      if (mountedRef.current && seq === floorSeqRef.current) {
        setFloorBusy(false);
      }
    }
  };

  const handleInspectUia = async (win: LiveDesktopWindowInfo) => {
    windowActionAbortRef.current?.abort();
    const ctrl = new AbortController();
    windowActionAbortRef.current = ctrl;
    const seq = ++windowActionSeqRef.current;
    setBusyHwnd(win.hwnd);
    try {
      const data = await inspectDesktopWindowUia(win, ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || seq !== windowActionSeqRef.current) return;
      setReceipt({ kind: 'uia', hwnd: win.hwnd, exeName: win.exeName, data });
    } finally {
      if (mountedRef.current && seq === windowActionSeqRef.current) {
        setBusyHwnd(null);
      }
    }
  };

  const handleCaptureWindow = async (win: LiveDesktopWindowInfo) => {
    windowActionAbortRef.current?.abort();
    const ctrl = new AbortController();
    windowActionAbortRef.current = ctrl;
    const seq = ++windowActionSeqRef.current;
    setBusyHwnd(win.hwnd);
    try {
      const data = await captureDesktopWindowPrint(win, ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || seq !== windowActionSeqRef.current) return;
      setReceipt({ kind: 'capture', hwnd: win.hwnd, exeName: win.exeName, data });
    } finally {
      if (mountedRef.current && seq === windowActionSeqRef.current) {
        setBusyHwnd(null);
      }
    }
  };

  const isStatusError = source === 'disconnected' || driverUnavailable || hostStatus?.driverAvailable === false;
  const hasCachedDiagnostics = sampledAt !== null || windows.length > 0 || receipt !== null || floorReceipt !== null;

  return (
    <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }} aria-label="Windows 桌面窗口协同">
      <div className="card-header-row" style={{ marginBottom: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <IconMonitor size={17} />
          <h2 className="section-title">桌面窗口协同</h2>
          <HelpTip
            label="免打扰桌面协同说明"
            content="后台读取可见窗口的控件结构与截图，不抢占鼠标键盘焦点；密码管理软件与自身终端自动跳过保护。"
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className={`pill ${isStatusError ? 'pill-danger' : 'pill-ok'}`}>
            <span className="pulse-dot" />
            <span>
              {driverUnavailable || hostStatus?.driverAvailable === false
                ? '桌面组件未就绪'
                : formatDesktopSourceLabel(source)}
            </span>
          </span>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void refreshSnapshot()}>
            <IconRefresh size={14} />
            <span>{loading ? '扫描中…' : '刷新窗口'}</span>
          </button>
        </div>
      </div>

      {refreshError && hasCachedDiagnostics ? (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
            padding: '8px 10px',
            borderRadius: 10,
            border: '1px solid var(--danger-border)',
            background: 'var(--danger-tint)',
            color: 'var(--danger-ink)',
            fontSize: '0.8rem',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, overflowWrap: 'anywhere' }}>
            <IconAlertFence size={13} style={{ flexShrink: 0 }} />
            <span>{refreshError}</span>
          </span>
          {sampledAt !== null ? (
            <span className="pill pill-warn tabular" style={{ flexShrink: 0 }}>
              缓存采样 {formatLocalClockTime(sampledAt)}
            </span>
          ) : null}
        </div>
      ) : sampledAt !== null ? (
        <div className="muted-text tabular" style={{ fontSize: '0.75rem' }}>
          最近采样 {formatLocalClockTime(sampledAt)}
        </div>
      ) : null}

      {windows.length === 0 ? (
        <div className="muted-text" style={{ fontSize: 13 }}>
          {hostStatus && !hostStatus.driverAvailable
            ? (hostStatus.error && !/crates\/win-driver|osmat-win-driver/i.test(hostStatus.error)
                ? hostStatus.error
                : '桌面协同组件尚未就绪，请使用完整版 Windows 桌面客户端或重启应用后再试。')
            : isNonWindowsHost
              ? `当前服务端运行在 ${hostPlatform} 平台，桌面 UIA 窗口巡检仅在 Windows 桌面宿主上可用。`
              : source === 'disconnected'
                ? '当前未连接本机桌面驱动，启动桌面端或本机服务后即可枚举实时桌面窗口。'
                : '当前未检出可协同的可见桌面窗口。'}
        </div>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-labelledby={captionId}
          className="table-scroll-region"
          style={{ maxBlockSize: 320, backgroundColor: 'var(--bg-card)' }}
        >
          <table className="clean-table win-driver-table">
            <caption id={captionId} style={{ padding: '8px 12px', textAlign: 'left', fontSize: '0.775rem', color: 'var(--remote-muted)' }}>
              实时顶层窗口（{windows.length} 个）
            </caption>
            <thead>
              <tr>
                <th scope="col">应用</th>
                <th scope="col">窗口标题</th>
                <th scope="col">状态</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {windows.map((win) => {
                const gate = describeWindowGateBadge(win);
                const rowBusy = busyHwnd === win.hwnd;
                return (
                  <tr key={win.hwnd}>
                    <th scope="row" className="mono" style={{ fontSize: '0.78rem' }}>
                      <span className="single-line-cell">{win.exeName}</span>
                    </th>
                    <td><span className="single-line-cell" title={win.title}>{win.title}</span></td>
                    <td>
                      <span className={`pill ${gate.pillClass}`}>
                        {win.gateAllowed ? <IconCheck size={12} /> : <IconAlertFence size={12} />}
                        <span>{gate.label}</span>
                      </span>
                    </td>
                    <td>
                      {win.gateAllowed ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          <button type="button" className="btn btn-compact btn-subtle" disabled={rowBusy} onClick={() => void handleInspectUia(win)}>
                            <IconLayers size={13} />
                            <span>读取元素</span>
                          </button>
                          <button type="button" className="btn btn-compact btn-subtle" disabled={rowBusy} onClick={() => void handleCaptureWindow(win)}>
                            <IconMonitor size={13} />
                            <span>截图</span>
                          </button>
                        </div>
                      ) : (
                        <span className="muted-text" style={{ fontSize: '0.75rem' }}>受保护</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {receipt ? (
        <div className="stat-tile" style={{ gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontWeight: 600, fontSize: '0.85rem' }}>
              {receipt.kind === 'uia' ? `窗口元素 · ${receipt.exeName}` : `后台截图 · ${receipt.exeName}`}
            </span>
            {receipt.data.ok === true ? (
              <span className={`pill ${receipt.data.foregroundUnchanged ? 'pill-ok' : 'pill-danger'}`}>
                {receipt.data.foregroundUnchanged ? <IconCheck size={12} /> : <IconAlertFence size={12} />}
                <span>{receipt.data.foregroundUnchanged ? '未打断当前焦点' : '焦点已变更'}</span>
              </span>
            ) : (
              <span className="pill pill-danger">
                <IconAlertFence size={12} />
                <span>{receipt.kind === 'uia' ? '读取失败' : '截图失败'}</span>
              </span>
            )}
          </div>

          {receipt.data.ok !== true ? (
            <div
              role="alert"
              className="mono"
              style={{
                fontSize: '0.8rem',
                color: 'var(--danger-ink)',
                paddingTop: 6,
                borderTop: '1px solid var(--remote-line)',
                overflowWrap: 'anywhere',
              }}
            >
              {receipt.data.error || (receipt.kind === 'uia' ? '窗口元素读取失败' : '后台截图失败')}
            </div>
          ) : receipt.kind === 'uia' ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {receipt.data.nodes.map((node, idx) => (
                <div key={node.refId} className="uia-node-chip">
                  <code className="pill pill-indigo">{node.refId.startsWith('@e') ? node.refId : `@e${idx + 1}`}</code>
                  <span style={{ fontWeight: 500 }}>{node.name || node.automationId || node.controlType}</span>
                  {node.isPassword ? <span className="pill pill-gold">密码已掩码</span> : null}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: '0.8125rem' }}>
              <span className="pill pill-indigo tabular mono">{receipt.data.width} × {receipt.data.height} px</span>
              <span className="pill tabular mono">{(receipt.data.bytesWritten / 1024).toFixed(1)} KB</span>
              <code className="single-line-cell muted-text">{receipt.data.outputPath}</code>
            </div>
          )}
        </div>
      ) : null}

      {hostStatus ? (
        <details className="workspace-disclosure">
          <summary className="workspace-summary" style={{ fontSize: '0.84rem', fontWeight: 500, color: 'var(--remote-secondary)' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <IconShieldKey size={14} />
              <span>桌面进程清理自检</span>
            </span>
            <span className="pill tabular">权限：{hostStatus.integrityLevel}</span>
          </summary>
          <div className="workspace-body">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <span className="pill pill-ok">{hostStatus.dpiAwareness}</span>
                <span className="pill tabular">自身进程：{hostStatus.selfSetPids.length} 项</span>
                {floorReceipt ? (
                  floorReceipt.ok === true ? (
                    <span className={`pill tabular ${floorReceipt.survivingProcessesAfterClose === 0 ? 'pill-ok' : 'pill-danger'}`}>
                      残留子进程：{floorReceipt.survivingProcessesAfterClose}
                    </span>
                  ) : (
                    <span className="pill pill-danger">
                      <IconAlertFence size={12} />
                      <span>检验失败</span>
                    </span>
                  )
                ) : null}
              </div>
              <button type="button" className="btn btn-compact btn-subtle" disabled={floorBusy} onClick={() => void handleFloorJobVerify()}>
                <IconPlay size={13} />
                <span>{floorBusy ? '正在检验…' : '检验零残留'}</span>
              </button>
            </div>
            {floorReceipt && floorReceipt.ok !== true ? (
              <div
                role="alert"
                className="mono"
                style={{ fontSize: '0.8rem', color: 'var(--danger-ink)', overflowWrap: 'anywhere' }}
              >
                {floorReceipt.detail || '桌面进程清理自检失败'}
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
    </section>
  );
}

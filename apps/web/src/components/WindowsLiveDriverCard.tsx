/**
 * Osmat v2.1.1 — Windows Desktop Window Collaboration & Live UIA Inspector Card (Zero Hardcoded Fallbacks).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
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
  const { locale, m } = useI18n();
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
    <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }} aria-label={m.winCardAria}>
      <div className="card-header-row" style={{ marginBottom: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <IconMonitor size={17} />
          <h2 className="section-title">{m.winCardTitle}</h2>
          <HelpTip
            label={m.winHelpLabel}
            content={m.winHelpContent}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className={`pill ${isStatusError ? 'pill-danger' : 'pill-ok'}`}>
            <span className="pulse-dot" />
            <span>
              {driverUnavailable || hostStatus?.driverAvailable === false
                ? m.winDriverNotReady
                : formatDesktopSourceLabel(source, locale)}
            </span>
          </span>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void refreshSnapshot()}>
            <IconRefresh size={14} />
            <span>{loading ? m.winScanning : m.winRefreshWindows}</span>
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
          {driverUnavailable || (hostStatus && !hostStatus.driverAvailable)
            ? (hostStatus?.error && !/crates\/win-driver|osmat-win-driver/i.test(hostStatus.error)
                ? hostStatus.error
                : m.winDriverNotReadyDetail)
            : isNonWindowsHost
              ? m.winNonWindowsDetail(hostPlatform ?? '')
              : source === 'disconnected'
                ? m.winDisconnectedDetail
                : m.winNoWindowsDetail}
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
              {m.winTableCaption(windows.length)}
            </caption>
            <thead>
              <tr>
                <th scope="col">{m.winColApp}</th>
                <th scope="col">{m.winColTitle}</th>
                <th scope="col">{m.winColStatus}</th>
                <th scope="col">{m.winColAction}</th>
              </tr>
            </thead>
            <tbody>
              {windows.map((win) => {
                const gate = describeWindowGateBadge(win, locale);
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
                            <span>{m.winInspectBtn}</span>
                          </button>
                          <button type="button" className="btn btn-compact btn-subtle" disabled={rowBusy} onClick={() => void handleCaptureWindow(win)}>
                            <IconMonitor size={13} />
                            <span>{m.winCaptureBtn}</span>
                          </button>
                        </div>
                      ) : (
                        <span className="muted-text" style={{ fontSize: '0.75rem' }}>{m.winProtectedLabel}</span>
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
              {receipt.kind === 'uia' ? m.winReceiptUiaTitle(receipt.exeName) : m.winReceiptCaptureTitle(receipt.exeName)}
            </span>
            {receipt.data.ok === true ? (
              <span className={`pill ${receipt.data.foregroundUnchanged ? 'pill-ok' : 'pill-danger'}`}>
                {receipt.data.foregroundUnchanged ? <IconCheck size={12} /> : <IconAlertFence size={12} />}
                <span>{receipt.data.foregroundUnchanged ? m.winFocusUnchanged : m.winFocusChanged}</span>
              </span>
            ) : (
              <span className="pill pill-danger">
                <IconAlertFence size={12} />
                <span>{receipt.kind === 'uia' ? m.winUiaFailed : m.winCaptureFailed}</span>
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
              {receipt.data.error || (receipt.kind === 'uia' ? m.winUiaErrorFallback : m.winCaptureErrorFallback)}
            </div>
          ) : receipt.kind === 'uia' ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {receipt.data.nodes.map((node, idx) => (
                <div key={node.refId} className="uia-node-chip">
                  <code className="pill pill-indigo">{node.refId.startsWith('@e') ? node.refId : `@e${idx + 1}`}</code>
                  <span style={{ fontWeight: 500 }}>{node.name || node.automationId || node.controlType}</span>
                  {node.isPassword ? <span className="pill pill-gold">{m.winPasswordMasked}</span> : null}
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
              <span>{m.winFloorSelfCheckTitle}</span>
            </span>
            <span className="pill tabular">{m.winIntegrityPrefix}{hostStatus.integrityLevel}</span>
          </summary>
          <div className="workspace-body">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <span className="pill pill-ok">{hostStatus.dpiAwareness}</span>
                <span className="pill tabular">{m.winSelfSetPids(hostStatus.selfSetPids.length)}</span>
                {floorReceipt ? (
                  floorReceipt.ok === true ? (
                    <span className={`pill tabular ${floorReceipt.survivingProcessesAfterClose === 0 ? 'pill-ok' : 'pill-danger'}`}>
                      {m.winSurvivingProcs(floorReceipt.survivingProcessesAfterClose)}
                    </span>
                  ) : (
                    <span className="pill pill-danger">
                      <IconAlertFence size={12} />
                      <span>{m.winVerifyFailed}</span>
                    </span>
                  )
                ) : null}
              </div>
              <button type="button" className="btn btn-compact btn-subtle" disabled={floorBusy} onClick={() => void handleFloorJobVerify()}>
                <IconPlay size={13} />
                <span>{floorBusy ? m.winVerifying : m.winVerifyZeroOrphan}</span>
              </button>
            </div>
            {floorReceipt && floorReceipt.ok !== true ? (
              <div
                role="alert"
                className="mono"
                style={{ fontSize: '0.8rem', color: 'var(--danger-ink)', overflowWrap: 'anywhere' }}
              >
                {floorReceipt.detail || m.winFloorCheckFailedFallback}
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
    </section>
  );
}

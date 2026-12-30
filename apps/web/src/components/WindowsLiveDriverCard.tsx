/**
 * Osmat v2.1.1 — Windows Desktop Window Collaboration & Live UIA Inspector Card (Zero Hardcoded Fallbacks).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import '../i18n/registerDevicesTerminalMessages';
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

export function sanitizeCaptureOutputName(outputPath: string): string {
  const trimmed = outputPath.trim().replace(/[\\/]+$/g, '');
  if (!trimmed) return '';
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  const base = segments[segments.length - 1] ?? '';
  if (!base || base === '.' || base === '..' || /^[A-Za-z]:$/.test(base)) return '';
  return base;
}

export function WindowsLiveDriverCard({ hostPlatform, open = true }: { hostPlatform?: string; open?: boolean } = {}) {
  const { locale, m } = useI18n();
  const isNonWindowsHost = Boolean(hostPlatform && hostPlatform !== 'win32' && hostPlatform !== 'windows' && hostPlatform !== 'browser');
  const captionId = useId().replace(/:/g, '');
  const [source, setSource] = useState<DesktopTelemetrySource>('disconnected');
  const [hostStatus, setHostStatus] = useState<DesktopHostDoctorReport | null>(null);
  const [windows, setWindows] = useState<LiveDesktopWindowInfo[]>([]);
  const [windowsError, setWindowsError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(open && !isNonWindowsHost);
  const [sampledAt, setSampledAt] = useState<number | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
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
  const activeHwndsRef = useRef<Set<number>>(new Set());
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const refreshSnapshot = useCallback(async () => {
    snapshotAbortRef.current?.abort();
    const ctrl = new AbortController();
    snapshotAbortRef.current = ctrl;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const bundle = await fetchDesktopSnapshot(ctrl.signal, localeRef.current);
      if (!mountedRef.current || ctrl.signal.aborted || bundle.aborted || seq !== reqSeqRef.current) {
        return;
      }
      const unavailable = bundle.hostStatus?.driverAvailable === false;
      const disconnected = bundle.source === 'disconnected' || unavailable;
      const listFailed = bundle.windowsOk === false;
      setSource(bundle.source);
      setDriverUnavailable(unavailable);
      if (disconnected) {
        windowActionSeqRef.current += 1;
        windowActionAbortRef.current?.abort();
        windowActionAbortRef.current = null;
        floorSeqRef.current += 1;
        floorAbortRef.current?.abort();
        floorAbortRef.current = null;
        setBusyHwnd(null);
        setFloorBusy(false);
        const customReason = unavailable
          && bundle.hostStatus?.error
          && !/crates\/win-driver|osmat-win-driver/i.test(bundle.hostStatus.error)
          ? bundle.hostStatus.error
          : '';
        setRefreshError(customReason);
        setWindowsError(null);
        setHostStatus((prev) => prev ?? bundle.hostStatus);
      } else if (listFailed) {
        activeHwndsRef.current = new Set();
        windowActionSeqRef.current += 1;
        windowActionAbortRef.current?.abort();
        setBusyHwnd(null);
        setRefreshError(null);
        setHostStatus(bundle.hostStatus);
        setWindows([]);
        setWindowsError(bundle.windowsError?.trim() ?? '');
        setReceipt(null);
      } else {
        const nextHwnds = new Set(bundle.windows.map((w) => w.hwnd));
        activeHwndsRef.current = nextHwnds;
        setBusyHwnd((prev) => (prev !== null && nextHwnds.has(prev) ? prev : null));
        setRefreshError(null);
        setWindowsError(null);
        setSampledAt(Date.now());
        setHostStatus(bundle.hostStatus);
        setWindows(bundle.windows);
        setReceipt((prev) => (prev && nextHwnds.has(prev.hwnd) ? prev : null));
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const abortAllInFlight = useCallback(() => {
    snapshotAbortRef.current?.abort();
    snapshotAbortRef.current = null;
    floorAbortRef.current?.abort();
    floorAbortRef.current = null;
    windowActionAbortRef.current?.abort();
    windowActionAbortRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!open) {
      reqSeqRef.current += 1;
      floorSeqRef.current += 1;
      windowActionSeqRef.current += 1;
      abortAllInFlight();
      setLoading(false);
      setFloorBusy(false);
      setBusyHwnd(null);
    } else if (!isNonWindowsHost) {
      void refreshSnapshot();
    }
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      floorSeqRef.current += 1;
      windowActionSeqRef.current += 1;
      abortAllInFlight();
    };
  }, [abortAllInFlight, isNonWindowsHost, open, refreshSnapshot]);

  const handleFloorJobVerify = async () => {
    floorAbortRef.current?.abort();
    const ctrl = new AbortController();
    floorAbortRef.current = ctrl;
    const seq = ++floorSeqRef.current;
    setFloorBusy(true);
    try {
      const outcome = await verifyDesktopFloorJob(ctrl.signal, locale);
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
      const data = await inspectDesktopWindowUia(win, ctrl.signal, locale);
      if (
        !mountedRef.current ||
        ctrl.signal.aborted ||
        seq !== windowActionSeqRef.current ||
        !activeHwndsRef.current.has(win.hwnd)
      ) {
        return;
      }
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
      const data = await captureDesktopWindowPrint(win, ctrl.signal, locale);
      if (
        !mountedRef.current ||
        ctrl.signal.aborted ||
        seq !== windowActionSeqRef.current ||
        !activeHwndsRef.current.has(win.hwnd)
      ) {
        return;
      }
      setReceipt({ kind: 'capture', hwnd: win.hwnd, exeName: win.exeName, data });
    } finally {
      if (mountedRef.current && seq === windowActionSeqRef.current) {
        setBusyHwnd(null);
      }
    }
  };

  const windowsErrorText = windowsError === null ? null : (windowsError || m.winListFailedFallback);
  const refreshErrorText =
    refreshError === null
      ? ''
      : (refreshError || (driverUnavailable ? m.winDriverNotReadyCached : m.winDisconnectedCached));
  const isDriverDisconnected = source === 'disconnected' || driverUnavailable;
  const isStatusError =
    isDriverDisconnected ||
    hostStatus?.driverAvailable === false ||
    Boolean(windowsErrorText);
  const hasCachedDiagnostics = sampledAt !== null || windows.length > 0 || receipt !== null || floorReceipt !== null;
  const activeReceipt =
    receipt && !windowsErrorText && windows.some((w) => w.hwnd === receipt.hwnd) ? receipt : null;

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
                : windowsErrorText
                  ? (windowsErrorText.includes('DESKTOP_LOCKED')
                      ? m.winDesktopLocked
                      : windowsErrorText.includes('DESKTOP_DISCONNECTED')
                        ? m.winDesktopDisconnected
                        : m.winScanBlocked)
                  : formatDesktopSourceLabel(source, locale)}
            </span>
          </span>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void refreshSnapshot()}>
            <IconRefresh size={14} />
            <span>{loading ? m.winScanning : m.winRefreshWindows}</span>
          </button>
        </div>
      </div>

      {refreshErrorText && hasCachedDiagnostics ? (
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
            <span>{refreshErrorText}</span>
          </span>
          {sampledAt !== null ? (
            <span className="pill pill-warn tabular" style={{ flexShrink: 0 }}>
              {m.winCachedSampleAt(formatLocalClockTime(sampledAt))}
            </span>
          ) : null}
        </div>
      ) : sampledAt !== null ? (
        <div className="muted-text tabular" style={{ fontSize: '0.75rem' }}>
          {m.winRecentSampleAt(formatLocalClockTime(sampledAt))}
        </div>
      ) : null}

      {windows.length === 0 ? (
        driverUnavailable || (hostStatus && !hostStatus.driverAvailable) ? (
          <div className="muted-text" style={{ fontSize: 13 }}>
            {hostStatus?.error && !/crates\/win-driver|osmat-win-driver/i.test(hostStatus.error)
              ? hostStatus.error
              : m.winDriverNotReadyDetail}
          </div>
        ) : isNonWindowsHost ? (
          <div className="muted-text" style={{ fontSize: 13 }}>
            {m.winNonWindowsDetail(hostPlatform ?? '')}
          </div>
        ) : source === 'disconnected' ? (
          <div className="muted-text" style={{ fontSize: 13 }}>
            {m.winDisconnectedDetail}
          </div>
        ) : windowsErrorText ? (
          <div
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 6,
              fontSize: 13,
              color: 'var(--danger-ink)',
              overflowWrap: 'anywhere',
            }}
          >
            <IconAlertFence size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{windowsErrorText}</span>
          </div>
        ) : (
          <div className="muted-text" style={{ fontSize: 13 }}>
            {m.winNoWindowsDetail}
          </div>
        )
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
                          <button type="button" className="btn btn-compact btn-subtle" disabled={rowBusy || isDriverDisconnected} onClick={() => void handleInspectUia(win)}>
                            <IconLayers size={13} />
                            <span>{m.winInspectBtn}</span>
                          </button>
                          <button type="button" className="btn btn-compact btn-subtle" disabled={rowBusy || isDriverDisconnected} onClick={() => void handleCaptureWindow(win)}>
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

      {activeReceipt ? (
        <div className="stat-tile" style={{ gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontWeight: 600, fontSize: '0.85rem' }}>
              {activeReceipt.kind === 'uia'
                ? m.winReceiptUiaTitle(activeReceipt.exeName)
                : m.winReceiptCaptureTitle(activeReceipt.exeName)}
            </span>
            {activeReceipt.data.ok === true ? (
              <span className={`pill ${activeReceipt.data.foregroundUnchanged ? 'pill-ok' : 'pill-danger'}`}>
                {activeReceipt.data.foregroundUnchanged ? <IconCheck size={12} /> : <IconAlertFence size={12} />}
                <span>{activeReceipt.data.foregroundUnchanged ? m.winFocusUnchanged : m.winFocusChanged}</span>
              </span>
            ) : (
              <span className="pill pill-danger">
                <IconAlertFence size={12} />
                <span>{activeReceipt.kind === 'uia' ? m.winUiaFailed : m.winCaptureFailed}</span>
              </span>
            )}
          </div>

          {activeReceipt.data.ok !== true ? (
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
              {activeReceipt.data.error || (activeReceipt.kind === 'uia' ? m.winUiaErrorFallback : m.winCaptureErrorFallback)}
            </div>
          ) : activeReceipt.kind === 'uia' ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {activeReceipt.data.nodes.map((node, idx) => (
                <div key={node.refId} className="uia-node-chip">
                  <code className="pill pill-indigo">{node.refId.startsWith('@e') ? node.refId : `@e${idx + 1}`}</code>
                  <span style={{ fontWeight: 500 }}>{node.name || node.automationId || node.controlType}</span>
                  {node.isPassword ? <span className="pill pill-gold">{m.winPasswordMasked}</span> : null}
                </div>
              ))}
            </div>
          ) : (() => {
            const captureFileName = sanitizeCaptureOutputName(activeReceipt.data.outputPath);
            return (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: '0.8125rem' }}>
                <span className="pill pill-indigo tabular mono">{activeReceipt.data.width} × {activeReceipt.data.height} px</span>
                <span className="pill tabular mono">{(activeReceipt.data.bytesWritten / 1024).toFixed(1)} KB</span>
                {captureFileName ? <code className="single-line-cell muted-text">{captureFileName}</code> : null}
              </div>
            );
          })()}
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
                <span className={`pill ${isDriverDisconnected ? 'pill-warn' : 'pill-ok'}`}>{hostStatus.dpiAwareness}</span>
                <span className="pill tabular">{m.winSelfSetPids(hostStatus.selfSetPids.length)}</span>
                {floorReceipt ? (
                  floorReceipt.ok === true ? (
                    <span className={`pill tabular ${floorReceipt.survivingProcessesAfterClose === 0 ? (isDriverDisconnected ? 'pill-warn' : 'pill-ok') : 'pill-danger'}`}>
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
              <button type="button" className="btn btn-compact btn-subtle" disabled={floorBusy || isDriverDisconnected} onClick={() => void handleFloorJobVerify()}>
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

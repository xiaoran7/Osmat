/**
 * Osmat v2.0.0 — Live Phone Screen Observer, MediaSession Controls, Windows UIA & Nodes (`DevicesAndNodesPage.tsx`).
 * - Live Android UI hierarchy observer (`#1..#60`), CashierHardFence indicator, screenshot preview & 1-click `tap #id`
 * - Zero-intrusion MediaSession transport controls (`previous` / `play_pause` / `next`)
 * - Embedded Windows Desktop 11-Stage Gate & UIA Probe + Android Edge Dual-Package APK Audit
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { AgentHubRemoteCard } from './AgentHubRemoteCard';
import { AndroidApkAuditCard } from './AndroidApkAuditCard';
import {
  IconAlertFence,
  IconCartFence,
  IconCheck,
  IconMusic,
  IconPhone,
  IconPlay,
  IconRefresh,
} from './Icons';
import { HelpTip } from './Primitives';
import { WindowsLiveDriverCard } from './WindowsLiveDriverCard';

interface NormalizedUiNode {
  id: number;
  label: string;
  role: string;
  boundsText: string;
  clickable: boolean;
  editable: boolean;
}

interface NormalizedObserveView {
  foregroundPackage: string;
  displayId: number;
  resolution?: string;
  fenceBlocked: boolean;
  fenceDetail?: string;
  screenshotDataUrl?: string;
  statusMessage?: string;
  elements: NormalizedUiNode[];
}

function normalizeObservePayload(
  raw: Record<string, unknown> | null,
  copy: { noTextNode: string; unknownFgPkg: string },
): NormalizedObserveView | null {
  if (!raw) return null;
  const screenObj = (raw.screen && typeof raw.screen === 'object' ? (raw.screen as Record<string, unknown>) : null);
  const pkg = String(
    screenObj?.packageName ?? screenObj?.package ?? raw.foregroundPackage ?? raw.packageName ?? '',
  ).trim();
  const displayId = Number(screenObj?.displayId ?? raw.displayId ?? 0);
  const width = Number(screenObj?.width ?? 0);
  const height = Number(screenObj?.height ?? 0);
  const resolution = width > 0 && height > 0 ? `${width} × ${height}` : undefined;

  const fenceBlocked = Boolean(
    raw.fenceBlocked ||
      raw.cashierDetected ||
      raw.cashierBlocked ||
      raw.code === 'CASHIER_HARD_FENCE_BLOCKED',
  );
  const fenceDetail =
    typeof raw.detail === 'string' && raw.detail.trim()
      ? raw.detail.trim()
      : typeof raw.hint === 'string' && raw.hint.trim()
        ? raw.hint.trim()
        : undefined;

  const b64 = typeof raw.screenshotBase64 === 'string' && raw.screenshotBase64.trim() ? raw.screenshotBase64.trim() : '';
  const mime = typeof raw.screenshotMime === 'string' && raw.screenshotMime.trim() ? raw.screenshotMime.trim() : 'image/jpeg';
  const screenshotDataUrl = b64 ? (b64.startsWith('data:') ? b64 : `data:${mime};base64,${b64}`) : undefined;

  const rawList = Array.isArray(screenObj?.elements)
    ? (screenObj.elements as Array<Record<string, unknown>>)
    : Array.isArray(raw.elements)
      ? (raw.elements as Array<Record<string, unknown>>)
      : [];

  const elements: NormalizedUiNode[] = rawList.slice(0, 60).map((item, idx) => {
    const id = Number(item.id ?? item.index ?? idx + 1);
    const text = String(item.text ?? '').trim();
    const desc = String(item.desc ?? '').trim();
    const fallbackLabel = String(item.label ?? '').trim();
    const label = text || desc || fallbackLabel || copy.noTextNode;
    const role = String(item.cls ?? item.role ?? 'View').trim();
    let boundsText = '';
    if (Array.isArray(item.bounds) && item.bounds.length === 4) {
      boundsText = `[${item.bounds[0]},${item.bounds[1]}][${item.bounds[2]},${item.bounds[3]}]`;
    } else if (typeof item.bounds === 'string') {
      boundsText = item.bounds;
    }
    return {
      id,
      label,
      role,
      boundsText,
      clickable: Boolean(item.clickable),
      editable: Boolean(item.editable),
    };
  });

  const statusMessage =
    typeof raw.statusBanner === 'string'
      ? raw.statusBanner
      : typeof raw.message === 'string'
        ? raw.message
        : typeof raw.detail === 'string'
          ? raw.detail
          : typeof raw.hint === 'string'
            ? raw.hint
            : undefined;

  return {
    foregroundPackage: pkg || copy.unknownFgPkg,
    displayId: Number.isFinite(displayId) ? displayId : 0,
    ...(resolution ? { resolution } : {}),
    fenceBlocked,
    ...(fenceDetail ? { fenceDetail } : {}),
    ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    ...(statusMessage ? { statusMessage } : {}),
    elements,
  };
}

export interface DevicesAndNodesPageProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
}

export function DevicesAndNodesPage({ store, agentHub }: DevicesAndNodesPageProps) {
  const { m } = useI18n();
  const captionId = useId().replace(/:/g, '');
  const isWindowsDesktop = store.hostCapabilities.platform === 'windows' && store.connectionMode !== 'android-standalone';
  const isAndroidMobileFrontend =
    store.hostCapabilities.platform === 'android' || store.connectionMode === 'android-standalone';
  const showAndroidScreenSection =
    !isAndroidMobileFrontend && (store.hostCapabilities.adbDevicesCount ?? 0) > 0;
  const [rawObserve, setRawObserve] = useState<Record<string, unknown> | null>(null);
  const [winDisclosureOpen, setWinDisclosureOpen] = useState<boolean>(isWindowsDesktop);
  const [winDisclosureOpened, setWinDisclosureOpened] = useState<boolean>(isWindowsDesktop);
  const winDisclosureUserToggledRef = useRef<boolean>(false);
  useEffect(() => {
    if (isWindowsDesktop && !winDisclosureUserToggledRef.current) {
      setWinDisclosureOpen(true);
      setWinDisclosureOpened(true);
    }
  }, [isWindowsDesktop]);
  const [apkDisclosureOpen, setApkDisclosureOpen] = useState<boolean>(false);
  const [apkDisclosureOpened, setApkDisclosureOpened] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [mediaReceipt, setMediaReceipt] = useState<string>('');

  const observed = useMemo(
    () => normalizeObservePayload(rawObserve, { noTextNode: m.devNoTextNode, unknownFgPkg: m.devUnknownFgPkg }),
    [rawObserve, m.devNoTextNode, m.devUnknownFgPkg],
  );

  const runScreenOp = async (key: string, fn: () => Promise<Record<string, unknown>>) => {
    setBusyAction(key);
    try {
      const res = await fn();
      setRawObserve((prev) => {
        if (res.screen || Array.isArray(res.elements) || res.fenceBlocked || res.code === 'CASHIER_HARD_FENCE_BLOCKED') {
          return {
            ...(prev?.screenshotBase64 && !res.screenshotBase64 ? { screenshotBase64: prev.screenshotBase64, screenshotMime: prev.screenshotMime } : {}),
            ...res,
          };
        }
        return prev ? { ...prev, statusBanner: res.message ?? res.detail ?? res.hint ?? prev.statusBanner } : res;
      });
      if (res.ok === false) {
        const msg = String(res.detail ?? res.message ?? res.hint ?? res.error ?? m.devScreenOpFailed);
        store.pushToast(msg);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleObserve = () =>
    runScreenOp('observe', () => store.invokeShizukuAction('observe', { includeScreenshot: true }));

  const handleKeyNav = (keyCmd: 'key back' | 'key home', label: string) =>
    runScreenOp(keyCmd, async () => {
      const res = await store.invokeShizukuAction('act', { actions: [keyCmd], includeScreenshot: true });
      if (res.ok) store.pushToast(m.devKeySent(label));
      return res;
    });

  const handleTapElement = (nodeId: number) =>
    runScreenOp(`tap-${nodeId}`, async () => {
      const res = await store.invokeShizukuAction('act', {
        actions: [`tap #${nodeId}`],
        includeScreenshot: true,
      });
      if (res.ok) store.pushToast(m.devTappedNode(nodeId));
      return res;
    });

  const handleMedia = async (action: 'previous' | 'play_pause' | 'next', label: string) => {
    setBusyAction(`media-${action}`);
    try {
      const res = await store.invokeMediaAction(action);
      const ok = res.ok !== false;
      const detail = String(res.trackTitle ?? res.detail ?? res.message ?? (ok ? m.devMediaExecuted(label) : m.devMediaNoActiveSession));
      setMediaReceipt(detail);
      store.pushToast(ok ? m.devMediaToastOk(label) : detail);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="content-wide-1160" style={{ paddingBottom: 28 }}>
      {/* 0. Direct External AgentHub Gateway Insights, Runner Sidecar & Quick Stage Jumper */}
      <AgentHubRemoteCard store={store} agentHub={agentHub} />

      {/* 1. Live Android Screen Observer & Media Transport Console (Android host or ADB-connected Desktop) */}
      {showAndroidScreenSection ? (
      <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }} aria-label={m.devAndroidSectionTitle}>
        <div className="card-header-row" style={{ marginBottom: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <IconPhone size={16} />
            <h2 className="section-title">{m.devAndroidSectionTitle}</h2>
            <HelpTip
              label={m.devScreenHelpLabel}
              content={m.devScreenHelpContent}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              disabled={busyAction !== null}
              onClick={() => void handleObserve()}
            >
              <IconRefresh size={13} />
              <span>{busyAction === 'observe' ? m.devReading : m.devRefreshPhoneScreen}</span>
            </button>
            <button
              type="button"
              className="btn btn-compact"
              disabled={busyAction !== null}
              onClick={() => void handleKeyNav('key back', m.devKeyBack)}
            >
              {m.devKeyBack}
            </button>
            <button
              type="button"
              className="btn btn-compact"
              disabled={busyAction !== null}
              onClick={() => void handleKeyNav('key home', m.devKeyHome)}
            >
              {m.devKeyHome}
            </button>
          </div>
        </div>

        {/* MediaSession Transport Bar */}
        <div
          className="stat-tile"
          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: '0.875rem' }}>
            <IconMusic size={15} />
            <strong>{m.devMediaTitle}</strong>
            {mediaReceipt ? <span className="muted-text">· {mediaReceipt}</span> : null}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-compact btn-subtle" disabled={busyAction !== null} onClick={() => void handleMedia('previous', m.devMediaPrev)}>
              {m.devMediaPrev}
            </button>
            <button type="button" className="btn btn-compact btn-primary" disabled={busyAction !== null} onClick={() => void handleMedia('play_pause', m.devMediaPlayPause)}>
              <IconPlay size={12} />
              <span>{m.devMediaPlayPause}</span>
            </button>
            <button type="button" className="btn btn-compact btn-subtle" disabled={busyAction !== null} onClick={() => void handleMedia('next', m.devMediaNext)}>
              {m.devMediaNext}
            </button>
          </div>
        </div>

        {observed?.fenceBlocked ? (
          <div className="gate-callout gate-callout-danger" role="alert">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <IconCartFence size={16} />
              <strong>{m.devFenceBlockedAlert}</strong>
            </div>
          </div>
        ) : null}

        {observed?.statusMessage && observed.elements.length === 0 ? (
          <div className="muted-text">{observed.statusMessage}</div>
        ) : null}

        {!observed ? (
          <div className="muted-text" style={{ padding: '8px 2px' }}>
            {m.devObserveHint}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {observed.screenshotDataUrl ? (
              <div className="stat-tile" style={{ alignItems: 'center', gap: 8 }}>
                <img
                  src={observed.screenshotDataUrl}
                  alt={m.devScreenshotAlt}
                  style={{ width: '100%', maxHeight: 360, objectFit: 'contain', borderRadius: 12, border: '1px solid var(--remote-line)' }}
                />
                <span className="muted-text" style={{ fontSize: 12.5 }}>
                  {m.devForegroundApp(observed.foregroundPackage)}
                </span>
              </div>
            ) : null}

            {observed.elements.length > 0 ? (
              <details className="workspace-disclosure" open>
                <summary className="workspace-summary">
                  <strong style={{ fontSize: 14 }}>{m.devInteractiveControls(observed.elements.length)}</strong>
                  <span className="pill">{observed.foregroundPackage}</span>
                </summary>
                <div className="workspace-body" style={{ padding: 0 }}>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={captionId}
                    className="table-scroll-region"
                    style={{ maxBlockSize: 320, border: 0, borderRadius: 0 }}
                  >
                    <table className="clean-table">
                      <caption id={captionId} className="visually-hidden">{m.devControlsTableCaption}</caption>
                      <thead>
                        <tr>
                          <th scope="col">{m.devColIndex}</th>
                          <th scope="col">{m.devColLabel}</th>
                          <th scope="col">{m.devColAction}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {observed.elements.map((el) => (
                          <tr key={el.id}>
                            <th scope="row" className="mono tabular">
                              <span className="pill pill-indigo">#{el.id}</span>
                            </th>
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                                <span style={{ fontWeight: 500 }}>{el.label}</span>
                                {el.editable ? <span className="pill pill-gold">{m.devInputBadge}</span> : null}
                              </div>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="btn btn-compact btn-subtle"
                                disabled={busyAction !== null || observed.fenceBlocked}
                                onClick={() => void handleTapElement(el.id)}
                              >
                                {observed.fenceBlocked ? (
                                  <>
                                    <IconAlertFence size={12} />
                                    <span>{m.devPausedBadge}</span>
                                  </>
                                ) : (
                                  <span>{m.devTapBtn}</span>
                                )}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </details>
            ) : null}
          </div>
        )}
      </section>
      ) : null}

      {/* 2. Progressive Disclosure for Desktop Window Inspection & APK Diagnostics (Desktop Only) */}
      {store.hostCapabilities.platform !== 'android' && store.connectionMode !== 'android-standalone' ? (
        <>
          <details
            className="workspace-disclosure"
            open={winDisclosureOpen}
            onToggle={(e) => {
              const nextOpen = e.currentTarget.open;
              if (nextOpen !== winDisclosureOpen) winDisclosureUserToggledRef.current = true;
              setWinDisclosureOpen(nextOpen);
              if (nextOpen) setWinDisclosureOpened(true);
            }}
          >
            <summary className="workspace-summary">
              <strong style={{ fontSize: 14.5 }}>{m.devWinInspectTitle}</strong>
              <span className="pill">{isWindowsDesktop ? m.devReadyBadge : m.devExpandOnDemand}</span>
            </summary>
            <div className="workspace-body" style={{ padding: 14 }}>
              {winDisclosureOpened ? <WindowsLiveDriverCard hostPlatform={store.hostCapabilities.platform} /> : null}
            </div>
          </details>

          <details
            className="workspace-disclosure"
            open={apkDisclosureOpen}
            onToggle={(e) => {
              const nextOpen = e.currentTarget.open;
              setApkDisclosureOpen(nextOpen);
              if (nextOpen) setApkDisclosureOpened(true);
            }}
          >
            <summary className="workspace-summary">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <IconPhone size={16} />
                <strong style={{ fontSize: 14.5 }}>{m.devApkDiagnosticsTitle}</strong>
              </span>
              <span className="pill">{m.devExpandOnDemand}</span>
            </summary>
            <div className="workspace-body" style={{ padding: 14 }}>
              {apkDisclosureOpened ? <AndroidApkAuditCard open={apkDisclosureOpen} /> : null}
            </div>
          </details>
        </>
      ) : null}
    </div>
  );
}

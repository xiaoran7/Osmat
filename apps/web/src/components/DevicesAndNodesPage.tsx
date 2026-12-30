/**
 * Osmat v2.0.0 — Live Phone Screen Observer, MediaSession Controls, Windows UIA & Nodes (`DevicesAndNodesPage.tsx`).
 * - Live Android UI hierarchy observer (`#1..#60`), CashierHardFence indicator, screenshot preview & 1-click `tap #id`
 * - Zero-intrusion MediaSession transport controls (`previous` / `play_pause` / `next`)
 * - Embedded Windows Desktop 11-Stage Gate & UIA Probe + Android Edge Dual-Package APK Audit
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { MobileScenarioId } from '@osmat/protocol';
import {
  beginTapTrace, compileTapTrace, confirmedTap, importNavigationSkill, readTapSurface, resolveReplayTap,
  type NavigationSkill, type TapTrace,
} from '../lib/mobileTapTrace';
import { copyTextUniversal } from '../utils/clipboardCopy';
import { resolveShizukuViewState } from '../state/androidShizukuControl';
import '../i18n/registerDevicesTerminalMessages';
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
  screenshotStale: boolean;
  screenshotSampledAt?: number;
  observedAt?: number;
  statusMessage?: string;
  elements: NormalizedUiNode[];
}

function formatLocalClockTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function isFenceBlockedPayload(raw: Record<string, unknown>): boolean {
  return Boolean(
    raw.fenceBlocked ||
      raw.cashierDetected ||
      raw.cashierBlocked ||
      raw.code === 'CASHIER_HARD_FENCE_BLOCKED',
  );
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

  const fenceBlocked = isFenceBlockedPayload(raw);
  const fenceDetail =
    typeof raw.detail === 'string' && raw.detail.trim()
      ? raw.detail.trim()
      : typeof raw.hint === 'string' && raw.hint.trim()
        ? raw.hint.trim()
        : undefined;

  const b64 = !fenceBlocked && typeof raw.screenshotBase64 === 'string' && raw.screenshotBase64.trim()
    ? raw.screenshotBase64.trim()
    : '';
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

  const screenshotStale = !fenceBlocked && Boolean(raw._screenshotStale);
  const screenshotSampledAt = typeof raw._screenshotSampledAt === 'number' ? raw._screenshotSampledAt : undefined;
  const observedAt = typeof raw._observedAt === 'number' ? raw._observedAt : undefined;

  return {
    foregroundPackage: pkg || copy.unknownFgPkg,
    displayId: Number.isFinite(displayId) ? displayId : 0,
    ...(resolution ? { resolution } : {}),
    fenceBlocked,
    ...(fenceDetail ? { fenceDetail } : {}),
    ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    screenshotStale,
    ...(screenshotSampledAt !== undefined ? { screenshotSampledAt } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(statusMessage ? { statusMessage } : {}),
    elements,
  };
}

export interface DevicesAndNodesPageProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
}

export function DevicesAndNodesPage({ store, agentHub }: DevicesAndNodesPageProps) {
  const { m, locale } = useI18n();
  const isEn = locale === 'en';
  const captionId = useId().replace(/:/g, '');
  const isWindowsDesktop = store.hostCapabilities.platform === 'windows' && store.connectionMode !== 'android-standalone';
  const isAndroidMobileFrontend =
    store.hostCapabilities.platform === 'android' || store.connectionMode === 'android-standalone';
  const shizuku = resolveShizukuViewState(store.hostCapabilities.shizuku, store.androidStatus?.shizuku);
  const showAndroidScreenSection = isAndroidMobileFrontend
    ? shizuku.ready && shizuku.armed : (store.hostCapabilities.adbDevicesCount ?? 0) > 0;
  const [rawObserve, setRawObserve] = useState<Record<string, unknown> | null>(null);
  const [scenario, setScenario] = useState<MobileScenarioId>('music_switch');
  const [trace, setTrace] = useState<TapTrace | null>(null);
  const [replay, setReplay] = useState<{ skill: NavigationSkill; index: number } | null>(null);
  const [importText, setImportText] = useState<string | null>(null);
  const surface = useMemo(() => readTapSurface(rawObserve), [rawObserve]);
  const replayNode = replay && resolveReplayTap(replay.skill, replay.index, surface);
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
  const [screenBusyAction, setScreenBusyAction] = useState<string | null>(null);
  const [mediaBusyAction, setMediaBusyAction] = useState<string | null>(null);
  const [mediaReceipt, setMediaReceipt] = useState<string>('');
  const [screenError, setScreenError] = useState<string>('');
  const [mediaError, setMediaError] = useState<string>('');
  const mountedRef = useRef<boolean>(true);
  const screenSeqRef = useRef<number>(0);
  const mediaSeqRef = useRef<number>(0);

  useEffect(() => {
    if (showAndroidScreenSection) return;
    screenSeqRef.current += 1;
    mediaSeqRef.current += 1;
    setTrace(null);
    setReplay(null);
    setImportText(null);
    setRawObserve(null);
    setScreenBusyAction(null);
    setMediaBusyAction(null);
    setScreenError('');
    setMediaError('');
    setMediaReceipt('');
  }, [showAndroidScreenSection]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const observed = useMemo(
    () => normalizeObservePayload(rawObserve, { noTextNode: m.devNoTextNode, unknownFgPkg: m.devUnknownFgPkg }),
    [rawObserve, m.devNoTextNode, m.devUnknownFgPkg],
  );

  const runScreenOp = async (
    key: string,
    fn: () => Promise<Record<string, unknown>>,
    onSuccess?: (res: Record<string, unknown>) => void,
  ) => {
    const seq = ++screenSeqRef.current;
    setScreenBusyAction(key);
    setScreenError('');
    try {
      const res = await fn();
      if (!mountedRef.current || seq !== screenSeqRef.current) return;
      const now = Date.now();
      setRawObserve((prev) => {
        const fenced = isFenceBlockedPayload(res);
        const hasNewShot = typeof res.screenshotBase64 === 'string' && res.screenshotBase64.trim().length > 0;
        if ((res.screen && typeof res.screen === 'object') || Array.isArray(res.elements) || hasNewShot || fenced) {
          const hasPrevShot = typeof prev?.screenshotBase64 === 'string' && prev.screenshotBase64.trim().length > 0;
          if (!fenced && !hasNewShot && hasPrevShot) {
            return {
              ...res,
              screenshotBase64: prev.screenshotBase64,
              screenshotMime: prev.screenshotMime,
              _screenshotStale: true,
              _screenshotSampledAt: prev._screenshotSampledAt ?? prev._observedAt,
              _observedAt: now,
            };
          }
          return {
            ...res,
            _screenshotStale: false,
            _screenshotSampledAt: !fenced && hasNewShot ? now : undefined,
            _observedAt: now,
          };
        }
        return prev ? { ...prev, statusBanner: res.message ?? res.detail ?? res.hint ?? prev.statusBanner } : null;
      });
      if (res.ok === false) {
        setTrace(null);
        setReplay(null);
        const msg = String(res.detail ?? res.message ?? res.hint ?? res.error ?? m.devScreenOpFailed);
        setScreenError(msg);
        store.pushToast(msg);
        return;
      }
      onSuccess?.(res);
    } catch (err) {
      if (!mountedRef.current || seq !== screenSeqRef.current) return;
      setTrace(null);
      setReplay(null);
      const msg = err instanceof Error && err.message.trim()
        ? err.message.trim()
        : m.devScreenIpcFailed;
      setScreenError(msg);
      store.pushToast(msg);
    } finally {
      if (mountedRef.current && seq === screenSeqRef.current) {
        setScreenBusyAction(null);
      }
    }
  };

  const handleObserve = () =>
    runScreenOp('observe', () => store.invokeShizukuAction('observe', {
      includeScreenshot: true, ...(isAndroidMobileFrontend ? { displayMode: 'main_screen' } : {}),
    }));

  const handleKeyNav = (keyCmd: 'key back' | 'key home', label: string) =>
    runScreenOp(
      keyCmd,
      () => store.invokeShizukuAction('act', { actions: [keyCmd], includeScreenshot: true }),
      (res) => {
        if (res.ok) store.pushToast(m.devKeySent(label));
      },
    );

  const handleTapElement = (nodeId: number, replaying = false) => {
    const node = surface?.nodes.find(item => item.id === nodeId);
    const drift = isEn ? 'Screen or receipt changed. Refresh before continuing.' : '界面或回执不匹配，已停止，请重新读屏。';
    return runScreenOp(
      `tap-${nodeId}`,
      async () => {
        if (trace && (!node || !surface || trace.events.length >= 24 || trace.displayId !== surface.displayId ||
            trace.packageName !== surface.packageName || trace.width !== surface.width || trace.height !== surface.height)) {
          throw new Error(drift);
        }
        if (replaying && (!replayNode || replayNode.id !== nodeId)) throw new Error(drift);
        return store.invokeShizukuAction('act', {
          actions: [`tap #${nodeId}`],
          includeScreenshot: true,
          ...((trace || replaying) && node && surface ? {
            expectedTap: { displayId: surface.displayId, packageName: surface.packageName, ...node },
          } : {}),
        });
      },
      (res) => {
        if (!res.ok) return;
        if (trace || replaying) {
          const event = node && surface && confirmedTap(surface, node, res);
          if (!event) throw new Error(drift);
          if (trace) setTrace({ ...trace, events: [...trace.events, event] });
          if (replay && replaying) setReplay({ ...replay, index: replay.index + 1 });
        }
        store.pushToast(m.devTappedNode(nodeId));
      },
    );
  };

  const handleMedia = async (action: 'previous' | 'play_pause' | 'next', label: string) => {
    const seq = ++mediaSeqRef.current;
    setMediaBusyAction(`media-${action}`);
    setMediaError('');
    try {
      const res = await store.invokeMediaAction(action);
      if (!mountedRef.current || seq !== mediaSeqRef.current) return;
      const ok = res.ok !== false;
      const errorCode = typeof res.error === 'string' ? res.error.trim() : '';
      if (!ok && errorCode && errorCode !== 'NO_ACTIVE_MEDIA_SESSION') {
        const rawDetail =
          (typeof res.detail === 'string' && res.detail.trim()) ||
          (typeof res.message === 'string' && res.message.trim()) ||
          (typeof res.hint === 'string' && res.hint.trim()) ||
          '';
        const msg =
          errorCode === 'android_loopback_unreachable'
            ? m.devMediaAndroidOnly
            : rawDetail ||
              (errorCode === 'request_failed'
                ? m.devMediaFailed(label)
                : `${m.devMediaFailed(label)} (${errorCode})`);
        setMediaError(msg);
        store.pushToast(msg);
        return;
      }
      const detail = String(res.trackTitle ?? res.detail ?? res.message ?? (ok ? m.devMediaExecuted(label) : m.devMediaNoActiveSession));
      setMediaReceipt(detail);
      store.pushToast(ok ? m.devMediaToastOk(label) : detail);
    } catch (err) {
      if (!mountedRef.current || seq !== mediaSeqRef.current) return;
      const msg = err instanceof Error && err.message.trim()
        ? err.message.trim()
        : m.devMediaFailed(label);
      setMediaError(msg);
      store.pushToast(msg);
    } finally {
      if (mountedRef.current && seq === mediaSeqRef.current) {
        setMediaBusyAction(null);
      }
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
              disabled={screenBusyAction !== null}
              onClick={() => void handleObserve()}
            >
              <IconRefresh size={13} />
              <span>{screenBusyAction === 'observe' ? m.devReading : m.devRefreshPhoneScreen}</span>
            </button>
            <button
              type="button"
              className="btn btn-compact"
              disabled={screenBusyAction !== null || Boolean(trace)}
              onClick={() => void handleKeyNav('key back', m.devKeyBack)}
            >
              {m.devKeyBack}
            </button>
            <button
              type="button"
              className="btn btn-compact"
              disabled={screenBusyAction !== null || Boolean(trace)}
              onClick={() => void handleKeyNav('key home', m.devKeyHome)}
            >
              {m.devKeyHome}
            </button>
          </div>
        </div>

        {(surface || trace || replay) && <div className="stat-tile" style={{ gap: 10 }}>
          <strong>{isEn ? 'Phone · navigation skill' : '手机导航技能'}</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
            {!trace && !replay && surface && importText === null && <>
              <select aria-label={isEn ? 'Scenario' : '场景'} value={scenario}
                onChange={event => setScenario(event.target.value as MobileScenarioId)}>
                <option value="music_switch">{isEn ? 'Music' : '音乐'}</option>
                <option value="course_watch">{isEn ? 'Courses' : '课程'}</option>
                <option value="smart_shopping">{isEn ? 'Shopping' : '购物'}</option>
              </select>
              <button className="btn" type="button" disabled={!!screenBusyAction || !surface.nodes.length}
                onClick={() => setTrace(beginTapTrace(surface, scenario))}>{isEn ? 'Record taps' : '录制导航点击'}</button>
              <button type="button" className="btn btn-subtle" disabled={!!screenBusyAction || !surface.nodes.length}
                onClick={() => setImportText('')}>{isEn ? 'Import skill' : '导入技能'}</button>
            </>}
            {importText !== null && <>
              <textarea rows={2} maxLength={4096} value={importText} spellCheck={false}
                aria-label={isEn ? 'Navigation skill' : '导航技能内容'}
                placeholder={isEn ? 'Paste a navigation skill' : '粘贴导航技能'}
                onChange={event => setImportText(event.target.value)} />
              <button type="button" className="btn" disabled={!surface || !importText.trim() || !!screenBusyAction}
                onClick={() => {
                  const skill = surface && importNavigationSkill(importText, surface);
                  if (!skill) return store.pushToast(isEn ? 'Invalid skill or screen mismatch' : '技能格式无效或当前界面不匹配');
                  setReplay({ skill, index: 0 });
                  setImportText(null);
                }}>{isEn ? 'Check starting screen' : '核对起始界面'}</button>
            </>}
            {trace && <button className="btn" type="button" disabled={!!screenBusyAction || !trace.events.length}
              onClick={() => {
                try {
                  setReplay({ skill: compileTapTrace(trace), index: 0 });
                } catch {
                  store.pushToast(isEn ? 'Unsupported navigation steps' : '包含不支持的导航步骤');
                }
                setTrace(null);
              }}>
              {isEn ? 'Create skill' : '生成技能'} · {trace.events.length}/24
            </button>}
            {replay && (replay.index < replay.skill.anchors.length
              ? <button className="btn" type="button" disabled={!!screenBusyAction || !replayNode}
                  onClick={() => replayNode && void handleTapElement(replayNode.id, true)}>
                  {replay.index + 1}/{replay.skill.anchors.length} · {replayNode
                    ? `${isEn ? 'Tap' : '点击'} ${replayNode.label}` : isEn ? 'Return to matching screen' : '请回到录制界面并读屏'}
                </button>
              : <span role="status">{isEn ? 'Replay complete' : '回放完成'}</span>)}
            {replay && <button type="button" className="btn btn-subtle" disabled={!!screenBusyAction}
              onClick={async () => {
                const copied = await copyTextUniversal(JSON.stringify(replay.skill));
                store.pushToast(copied ? (isEn ? 'Skill copied' : '技能已复制') : (isEn ? 'Copy failed' : '复制失败'));
              }}>{isEn ? 'Copy skill' : '复制技能'}</button>}
            {(trace || replay || importText !== null) && <button type="button" className="btn btn-subtle" disabled={!!screenBusyAction}
              onClick={() => { setTrace(null); setReplay(null); setImportText(null); }}>{isEn ? 'Discard' : '清除'}</button>}
          </div>
          <span className="muted-text">{isEn ? 'Only the app ID, orientation and navigation targets are copied. Confirm each tap.' : '仅复制包名、屏幕方向与导航位置。每步点击均需确认。'}</span>
        </div>}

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
            <button type="button" className="btn btn-compact btn-subtle" disabled={mediaBusyAction !== null} onClick={() => void handleMedia('previous', m.devMediaPrev)}>
              {m.devMediaPrev}
            </button>
            <button type="button" className="btn btn-compact btn-primary" disabled={mediaBusyAction !== null} onClick={() => void handleMedia('play_pause', m.devMediaPlayPause)}>
              <IconPlay size={12} />
              <span>{m.devMediaPlayPause}</span>
            </button>
            <button type="button" className="btn btn-compact btn-subtle" disabled={mediaBusyAction !== null} onClick={() => void handleMedia('next', m.devMediaNext)}>
              {m.devMediaNext}
            </button>
          </div>
        </div>

        {mediaError ? (
          <div className="gate-callout gate-callout-danger" role="alert" style={{ fontSize: 12.5 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--danger-ink)' }}>
              <IconAlertFence size={14} style={{ flexShrink: 0 }} />
              <span style={{ overflowWrap: 'anywhere' }}>{mediaError}</span>
            </div>
          </div>
        ) : null}

        {screenError ? (
          <div className="gate-callout gate-callout-danger" role="alert" style={{ fontSize: 12.5 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--danger-ink)' }}>
              <IconAlertFence size={14} style={{ flexShrink: 0 }} />
              <span style={{ overflowWrap: 'anywhere' }}>{screenError}</span>
            </div>
          </div>
        ) : null}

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
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <span className="muted-text" style={{ fontSize: 12.5 }}>
                    {m.devForegroundApp(observed.foregroundPackage)}
                  </span>
                  {observed.observedAt !== undefined ? (
                    <span className="muted-text tabular" style={{ fontSize: 12 }}>
                      {m.devObservedAt(formatLocalClockTime(observed.observedAt))}
                    </span>
                  ) : null}
                  {observed.screenshotStale ? (
                    <span className="pill pill-warn" role="status">
                      <IconAlertFence size={12} />
                      <span className="tabular">
                        {m.devScreenshotStaleBadge(
                          observed.screenshotSampledAt !== undefined
                            ? formatLocalClockTime(observed.screenshotSampledAt)
                            : undefined,
                        )}
                      </span>
                    </span>
                  ) : null}
                </div>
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
                                disabled={screenBusyAction !== null || observed.fenceBlocked ||
                                  Boolean(trace && (trace.events.length >= 24 || !surface?.nodes.some(node => node.id === el.id)))}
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
              {winDisclosureOpened ? <WindowsLiveDriverCard hostPlatform={store.hostCapabilities.platform} open={winDisclosureOpen} /> : null}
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

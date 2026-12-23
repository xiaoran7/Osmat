/**
 * Osmat v2.0.0 — Live Phone Screen Observer, MediaSession Controls, Windows UIA & Nodes (`DevicesAndNodesPage.tsx`).
 * - Live Android UI hierarchy observer (`#1..#60`), CashierHardFence indicator, screenshot preview & 1-click `tap #id`
 * - Zero-intrusion MediaSession transport controls (`previous` / `play_pause` / `next`)
 * - Embedded Windows Desktop 11-Stage Gate & UIA Probe + Android Edge Dual-Package APK Audit
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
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
import { HelpTip, LiveStatusRegion, StatusBanner } from './Primitives';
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

function normalizeObservePayload(raw: Record<string, unknown> | null): NormalizedObserveView | null {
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
    const label = text || desc || fallbackLabel || '(无文本节点)';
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
    foregroundPackage: pkg || '未识别前台包名',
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
  const [apkDisclosureOpened, setApkDisclosureOpened] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [mediaReceipt, setMediaReceipt] = useState<string>('');

  const observed = useMemo(() => normalizeObservePayload(rawObserve), [rawObserve]);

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
      if (res.ok === false && !res.fenceBlocked && res.code !== 'CASHIER_HARD_FENCE_BLOCKED') {
        const msg = String(res.detail ?? res.message ?? res.hint ?? res.error ?? '控屏指令未完成');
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
      if (res.ok) store.pushToast(`已发送${label}`);
      return res;
    });

  const handleTapElement = (nodeId: number) =>
    runScreenOp(`tap-${nodeId}`, async () => {
      const res = await store.invokeShizukuAction('act', {
        actions: [`tap #${nodeId}`],
        includeScreenshot: true,
      });
      if (res.ok) store.pushToast(`已触控节点 #${nodeId}`);
      return res;
    });

  const handleMedia = async (action: 'previous' | 'play_pause' | 'next', label: string) => {
    setBusyAction(`media-${action}`);
    try {
      const res = await store.invokeMediaAction(action);
      const ok = res.ok !== false;
      const detail = String(res.trackTitle ?? res.detail ?? res.message ?? (ok ? `已执行媒体控制：${label}` : '未检出活动播放会话'));
      setMediaReceipt(detail);
      store.pushToast(ok ? `媒体控制已执行：${label}` : detail);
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
      <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }} aria-label="Android 屏幕实时观测与快捷操控">
        <div className="card-header-row" style={{ marginBottom: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <IconPhone size={16} />
            <h2 className="section-title">Android 屏幕实时观测与快捷操控</h2>
            <HelpTip
              label="屏幕观测与收银台硬围栏说明"
              content="通过 Shizuku 采集 #1..#60 高优先级交互控件树；一旦检测到收银台、确认支付或密码输入框，CashierHardFence 立即阻断自动点击并移交物理主屏。"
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
              <span>{busyAction === 'observe' ? '读取中…' : '刷新手机屏幕'}</span>
            </button>
            <button
              type="button"
              className="btn btn-compact"
              disabled={busyAction !== null}
              onClick={() => void handleKeyNav('key back', '返回键')}
            >
              返回键
            </button>
            <button
              type="button"
              className="btn btn-compact"
              disabled={busyAction !== null}
              onClick={() => void handleKeyNav('key home', '桌面键')}
            >
              桌面键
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
            <strong>锁屏免打扰媒体控制</strong>
            {mediaReceipt ? <span className="muted-text">· {mediaReceipt}</span> : null}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-compact btn-subtle" disabled={busyAction !== null} onClick={() => void handleMedia('previous', '上一曲')}>
              上一曲
            </button>
            <button type="button" className="btn btn-compact btn-primary" disabled={busyAction !== null} onClick={() => void handleMedia('play_pause', '播放 / 暂停')}>
              <IconPlay size={12} />
              <span>播放 / 暂停</span>
            </button>
            <button type="button" className="btn btn-compact btn-subtle" disabled={busyAction !== null} onClick={() => void handleMedia('next', '下一曲')}>
              下一曲
            </button>
          </div>
        </div>

        {observed?.fenceBlocked ? (
          <StatusBanner variant="gate-callout-danger" politeness="assertive">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <IconCartFence size={16} />
              <strong>检测到支付或密码输入界面：自动点击已暂停，请在手机上亲自确认</strong>
            </div>
          </StatusBanner>
        ) : null}

        <LiveStatusRegion
          politeness="polite"
          className={observed?.statusMessage && observed.elements.length === 0 ? 'muted-text' : undefined}
          visuallyHidden={!(observed?.statusMessage && observed.elements.length === 0)}
        >
          {observed?.statusMessage && observed.elements.length === 0 ? observed.statusMessage : null}
        </LiveStatusRegion>

        {!observed ? (
          <div className="muted-text" style={{ padding: '8px 2px' }}>
            点击上方“刷新手机屏幕”即可读取当前手机画面与可点击控件（遇到支付与密码页面会自动暂停保护）。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {observed.screenshotDataUrl ? (
              <div className="stat-tile" style={{ alignItems: 'center', gap: 8 }}>
                <img
                  src={observed.screenshotDataUrl}
                  alt="手机屏幕实时快照"
                  style={{ width: '100%', maxHeight: 360, objectFit: 'contain', borderRadius: 12, border: '1px solid var(--remote-line)' }}
                />
                <span className="muted-text" style={{ fontSize: 12.5 }}>
                  前台应用：{observed.foregroundPackage}
                </span>
              </div>
            ) : null}

            {observed.elements.length > 0 ? (
              <details className="workspace-disclosure" open>
                <summary className="workspace-summary">
                  <strong style={{ fontSize: 14 }}>当前画面可操作控件（{observed.elements.length} 项）</strong>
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
                      <caption id={captionId} className="visually-hidden">手机屏幕控件列表</caption>
                      <thead>
                        <tr>
                          <th scope="col">序号</th>
                          <th scope="col">文字说明</th>
                          <th scope="col">操作</th>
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
                                {el.editable ? <span className="pill pill-gold">输入框</span> : null}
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
                                    <span>已暂停</span>
                                  </>
                                ) : (
                                  <span>点击</span>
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
              <strong style={{ fontSize: 14.5 }}>电脑桌面窗口巡检</strong>
              <span className="pill">{isWindowsDesktop ? '已就绪' : '按需展开'}</span>
            </summary>
            <div className="workspace-body" style={{ padding: 14 }}>
              {winDisclosureOpened ? <WindowsLiveDriverCard hostPlatform={store.hostCapabilities.platform} /> : null}
            </div>
          </details>

          <details
            className="workspace-disclosure"
            onToggle={(e) => { if (e.currentTarget.open) setApkDisclosureOpened(true); }}
          >
            <summary className="workspace-summary">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <IconPhone size={16} />
                <strong style={{ fontSize: 14.5 }}>手机安装包与 USB 连接诊断</strong>
              </span>
              <span className="pill">按需展开</span>
            </summary>
            <div className="workspace-body" style={{ padding: 14 }}>
              {apkDisclosureOpened ? <AndroidApkAuditCard /> : null}
            </div>
          </details>
        </>
      ) : null}
    </div>
  );
}

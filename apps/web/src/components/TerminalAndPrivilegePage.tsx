/**
 * Osmat v2.0.0 — Built-in Terminal, Shizuku UID 2000/0 & Termux Bridge Console (`TerminalAndPrivilegePage.tsx`).
 * - Top 3-Card Live Capability Matrix (Host/Built-in Shell, Shizuku Privilege, Termux RUN_COMMAND)
 * - Accessible single-row `[role="tablist"]` engine switcher + quick diagnostic chips
 * - Recessed `.terminal-well` history with Copy & 1-click "发给 Agent 排障" quote injection
 * - IME-safe Enter command runner + ArrowUp/ArrowDown command ring cycling
 * Author: Tanner
 */
import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { NativeShizukuLiveStatus, NativeTermuxLiveStatus, TerminalEngineKind } from '@osmat/protocol';
import type { OsmatProductStore, TerminalHistoryItem } from '../types/product';
import {
  IconAlertFence, IconBranch, IconCheck, IconClose, IconPlay,
  IconRefresh, IconSend, IconShieldKey, IconStop,
} from './Icons';
import { HelpTip, SegmentedControl } from './Primitives';

import { bootstrapProductEmbeddedTermux, resolveAndroidNativeUrl } from '../state/productApiClient';

interface AndroidNativeBridge {
  requestShizukuPermission?: () => boolean;
  openShizukuApp?: () => boolean;
  openWirelessDebuggingSettings?: () => boolean;
  requestTermuxPermission?: () => boolean;
  openTermuxApp?: () => boolean;
  ensureEmbeddedTermuxJson?: () => string;
  emergencyStopShizuku?: () => string;
  requestBiometricApproval?: (action: string, target: string, nonce: string) => string;
}

interface EmbeddedTermuxStatus {
  ready?: boolean;
  state?: string;
  abi?: string;
  expectedArchive?: string;
  prefixPath?: string;
  bashPath?: string;
  lastError?: string;
}

const getAndroidBridge = (): AndroidNativeBridge | undefined =>
  typeof window !== 'undefined'
    ? (window as unknown as { OsmatAndroidBridge?: AndroidNativeBridge }).OsmatAndroidBridge
    : undefined;

export interface TerminalScrollState {
  followOutput: boolean;
  prevScrollHeight: number;
  prevFirstId: string | null;
  anchor: { id: string; offsetTop: number } | null;
}

type ScrollableTerminalEl = Pick<HTMLDivElement, 'scrollTop' | 'scrollHeight' | 'children'>;

function captureScrollAnchor(el: ScrollableTerminalEl): { id: string; offsetTop: number } | null {
  let fallback: { id: string; offsetTop: number } | null = null;
  for (let i = 0; i < el.children.length; i += 1) {
    const child = el.children[i] as HTMLElement | undefined;
    const id = child?.getAttribute('data-term-id');
    if (!child || !id) continue;
    if (!fallback) fallback = { id, offsetTop: child.offsetTop };
    if (child.offsetTop + child.offsetHeight > el.scrollTop) {
      return { id, offsetTop: child.offsetTop };
    }
  }
  return fallback;
}

function findScrollAnchorElement(el: ScrollableTerminalEl, id: string): HTMLElement | null {
  for (let i = 0; i < el.children.length; i += 1) {
    const child = el.children[i] as HTMLElement | undefined;
    if (child?.getAttribute('data-term-id') === id) return child;
  }
  return null;
}

export function reconcileTerminalScroll(
  el: ScrollableTerminalEl,
  historyIds: readonly string[],
  state: TerminalScrollState,
): void {
  const firstId = historyIds[0] ?? null;
  if (!historyIds.length) {
    state.followOutput = true;
    state.anchor = null;
  }
  if (state.followOutput) {
    el.scrollTop = el.scrollHeight;
    state.anchor = null;
  } else if (state.prevFirstId !== null && firstId !== null && firstId !== state.prevFirstId) {
    const anchor = state.anchor;
    const anchorEl = anchor ? findScrollAnchorElement(el, anchor.id) : null;
    if (anchor && anchorEl && (anchor.offsetTop > 0 || anchorEl.offsetTop > 0)) {
      el.scrollTop = Math.max(0, el.scrollTop + (anchorEl.offsetTop - anchor.offsetTop));
    } else {
      const delta = el.scrollHeight - state.prevScrollHeight;
      if (delta !== 0) el.scrollTop = Math.max(0, el.scrollTop + delta);
    }
    state.anchor = captureScrollAnchor(el);
  } else {
    state.anchor = captureScrollAnchor(el);
  }
  state.prevScrollHeight = el.scrollHeight;
  state.prevFirstId = firstId;
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = Object.assign(document.createElement('textarea'), { value: text });
    area.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch { return false; }
}

export interface TerminalAndPrivilegePageProps {
  store: OsmatProductStore;
}

export function TerminalAndPrivilegePage({ store }: TerminalAndPrivilegePageProps) {
  const baseId = useId().replace(/:/g, '');
  const cmdInputId = `${baseId}-terminal-cmd`;
  const wellRef = useRef<HTMLDivElement | null>(null);
  const scrollStateRef = useRef<TerminalScrollState>({
    followOutput: true,
    prevScrollHeight: 0,
    prevFirstId: null,
    anchor: null,
  });
  const formRef = useRef<HTMLFormElement | null>(null);
  const lastCompEndRef = useRef<number | null>(null);

  const [cmdDraft, setCmdDraft] = useState<string>('');
  const [ringIndex, setRingIndex] = useState<number>(-1);
  const [savedDraftBeforeRing, setSavedDraftBeforeRing] = useState<string>('');
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const shizukuStatus = useMemo<Partial<NativeShizukuLiveStatus>>(() => {
    const raw = (store.androidStatus?.shizuku as Partial<NativeShizukuLiveStatus> | undefined) ?? {};
    return { ...raw, ...(store.hostCapabilities.shizuku ?? {}) };
  }, [store.androidStatus, store.hostCapabilities.shizuku]);

  const termuxStatus = useMemo<Partial<NativeTermuxLiveStatus>>(() => {
    const raw = (store.androidStatus?.termux as Partial<NativeTermuxLiveStatus> | undefined) ?? {};
    return { ...raw, ...(store.hostCapabilities.termux ?? {}) };
  }, [store.androidStatus, store.hostCapabilities.termux]);

  const embeddedTermux = useMemo<EmbeddedTermuxStatus>(() => {
    const raw = store.androidStatus?.embeddedTermux;
    return raw && typeof raw === 'object' ? (raw as EmbeddedTermuxStatus) : {};
  }, [store.androidStatus]);

  const isAndroidRuntime =
    store.hostCapabilities.platform === 'android' || store.connectionMode === 'android-standalone';

  useEffect(() => {
    if (embeddedTermux.state !== 'INSTALLING' && embeddedTermux.state !== 'NOT_EXTRACTED') return;
    const timer = window.setInterval(() => {
      void store.refreshAndroidStatus();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [embeddedTermux.state, store.refreshAndroidStatus]);

  const platformLabel = useMemo(() => {
    const p = store.hostCapabilities.platform;
    if (p === 'windows') return 'Windows PowerShell';
    if (embeddedTermux.ready) return `内置 Termux 发行版 (${embeddedTermux.bashPath || '$PREFIX/bin/bash'})`;
    if (embeddedTermux.state === 'INSTALLING' || embeddedTermux.state === 'NOT_EXTRACTED') {
      return '内置 Termux 自动解压中（临时回退 /system/bin/sh）';
    }
    if (isAndroidRuntime) return 'Android POSIX /system/bin/sh';
    if (p === 'linux') return 'Linux Bash';
    return '本机 Shell (浏览器本地沙箱)';
  }, [store.hostCapabilities.platform, isAndroidRuntime, embeddedTermux.ready, embeddedTermux.state, embeddedTermux.bashPath]);

  const primaryShellEngine: TerminalEngineKind =
    isAndroidRuntime || store.terminalEngine === 'builtin-shell'
      ? 'builtin-shell'
      : 'host-shell';

  const recentHistoryChips = useMemo(
    () => store.commandHistoryRing.slice(0, 6),
    [store.commandHistoryRing],
  );

  const engineTabs = useMemo<ReadonlyArray<{ id: TerminalEngineKind; label: string; badge: string }>>(() => {
    const builtinBadge = isAndroidRuntime
      ? embeddedTermux.ready
        ? 'Termux'
        : embeddedTermux.state === 'INSTALLING' || embeddedTermux.state === 'NOT_EXTRACTED'
          ? '解压中'
          : '内置'
      : '本机';
    const base: Array<{ id: TerminalEngineKind; label: string; badge: string }> = [
      { id: primaryShellEngine, label: '内置终端', badge: builtinBadge },
      { id: 'shizuku-shell', label: 'Shizuku', badge: shizukuStatus.binderAlive ? '就绪' : '' },
    ];
    if (!isAndroidRuntime && termuxStatus.runCommandGranted) {
      base.push({ id: 'termux', label: 'Termux', badge: '联动' });
    }
    return base;
  }, [isAndroidRuntime, primaryShellEngine, shizukuStatus.binderAlive, embeddedTermux.ready, embeddedTermux.state, termuxStatus.runCommandGranted]);

  useLayoutEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    reconcileTerminalScroll(el, store.terminalHistory.map((item) => item.id), scrollStateRef.current);
  }, [store.terminalHistory]);

  const runPrivilegeTask = async (key: string, fn: () => Promise<void>) => {
    setActionBusy(key);
    try { await fn(); } finally { setActionBusy(null); }
  };

  const handleRequestShizukuPerm = () =>
    runPrivilegeTask('shizuku-perm', async () => {
      const bridge = getAndroidBridge();
      if (bridge?.requestShizukuPermission) {
        const ok = bridge.requestShizukuPermission();
        store.pushToast(ok ? '已发起 Shizuku 授权请求' : '请先在 Shizuku 中启动服务');
        window.setTimeout(() => { void store.refreshAndroidStatus(); }, 800);
        return;
      }
      const res = await store.invokeShizukuAction('request-permission');
      store.pushToast(res.ok ? '已发起 Shizuku 授权请求' : String(res.message ?? '请在 Android 端确认 Shizuku 弹窗'));
    });

  const handleArmShizuku = () =>
    runPrivilegeTask('shizuku-arm', async () => {
      const bridge = getAndroidBridge();
      if (bridge?.requestBiometricApproval) {
        const raw = bridge.requestBiometricApproval('shizuku_arm', 'shizuku_controller', `arm_${Date.now().toString(36)}`);
        try {
          if ((JSON.parse(raw) as { ok?: boolean }).ok) {
            store.pushToast('已唤起硬件生物识别签名解锁控屏');
            setTimeout(() => { void store.refreshAndroidStatus(); }, 1_200);
            return;
          }
        } catch { /* fallback to loopback arm */ }
      }
      const res = await store.invokeShizukuAction('arm');
      const isArmed = Boolean(
        res.ok && res.armed !== false && (res.shizuku as { armed?: boolean } | undefined)?.armed !== false,
      );
      store.pushToast(isArmed ? '控屏执行器已解锁 (Armed)' : String(res.message ?? res.error ?? '控屏解锁未完成'));
    });

  const formatBootstrapToast = (status: EmbeddedTermuxStatus): string => {
    if (status.ready) return '内置 Termux 发行版已解压就绪';
    if (status.state === 'INSTALLING') return '正在后台解压内置 Termux 发行版，完成后自动刷新就绪态…';
    return String(status.lastError ?? status.state ?? '未检测到内置 Termux 压缩包');
  };

  const handleBootstrapEmbeddedTermux = () =>
    runPrivilegeTask('embedded-termux', async () => {
      const bridge = getAndroidBridge();
      if (bridge?.ensureEmbeddedTermuxJson) {
        try {
          const parsed = JSON.parse(bridge.ensureEmbeddedTermuxJson()) as EmbeddedTermuxStatus;
          store.pushToast(formatBootstrapToast(parsed));
          await store.refreshAndroidStatus();
          return;
        } catch {
          // Fall through to HTTP loopback endpoint
        }
      }
      if (!resolveAndroidNativeUrl('/v1/android/termux/bootstrap')) {
        store.pushToast('仅可在 Android 客户端内初始化内置 Termux 发行版');
        return;
      }
      const data = (await bootstrapProductEmbeddedTermux()) as EmbeddedTermuxStatus & {
        error?: string;
        message?: string;
      };
      if (data.error === 'android_loopback_unreachable' || data.error === 'request_failed') {
        store.pushToast(String(data.message ?? '仅可在 Android 客户端内初始化内置 Termux 发行版'));
        return;
      }
      store.pushToast(formatBootstrapToast(data));
      await store.refreshAndroidStatus();
    });

  const handleEmergencyStop = () =>
    runPrivilegeTask('shizuku-disarm', async () => {
      getAndroidBridge()?.emergencyStopShizuku?.();
      await store.invokeShizukuAction('disarm');
      store.pushToast('紧急急停已生效：Shizuku 控屏与后台副屏已立即锁定');
    });

  const handleSelfCheck = () =>
    runPrivilegeTask('shizuku-check', async () => {
      const res = await store.invokeShizukuAction('self-check');
      store.pushToast(res.ok ? 'Shizuku 本地自检通过' : String(res.message ?? res.error ?? '已执行 Shizuku 本地自检'));
    });

  const handleCopyHistoryItem = async (item: TerminalHistoryItem) => {
    const payload = [`$ ${item.command}`, item.stdout.trim(), item.stderr.trim() ? `[stderr]\n${item.stderr.trim()}` : '']
      .filter(Boolean)
      .join('\n');
    if (await copyTextSafe(payload)) {
      setCopiedId(item.id);
      setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1_500);
      store.pushToast('终端输出已复制到剪贴板');
    }
  };

  const submitCommand = async (rawCmd: string) => {
    const trimmed = rawCmd.trim();
    if (!trimmed || store.terminalBusy) return;
    setCmdDraft('');
    setRingIndex(-1);
    setSavedDraftBeforeRing('');
    await store.execTerminalCommand(trimmed);
  };

  const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submitCommand(cmdDraft);
  };

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    const nativeEvt = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const composing =
      nativeEvt.isComposing ||
      nativeEvt.keyCode === 229 ||
      (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50);

    if (e.key === 'Enter') {
      e.preventDefault();
      if (!composing) formRef.current?.requestSubmit();
      return;
    }
    if (composing) return;

    if (e.key === 'ArrowUp' && store.commandHistoryRing.length > 0) {
      e.preventDefault();
      const nextIdx = Math.min(ringIndex + 1, store.commandHistoryRing.length - 1);
      if (ringIndex === -1) setSavedDraftBeforeRing(cmdDraft);
      setRingIndex(nextIdx);
      setCmdDraft(store.commandHistoryRing[nextIdx] ?? '');
    } else if (e.key === 'ArrowDown' && ringIndex >= 0) {
      e.preventDefault();
      const nextIdx = ringIndex - 1;
      setRingIndex(nextIdx);
      setCmdDraft(nextIdx === -1 ? savedDraftBeforeRing : (store.commandHistoryRing[nextIdx] ?? ''));
    }
  };

  const activeEngineValue: TerminalEngineKind =
    store.terminalEngine === 'host-shell' ||
    store.terminalEngine === 'builtin-shell' ||
    (store.terminalEngine === 'termux' && (isAndroidRuntime || !termuxStatus.runCommandGranted))
      ? primaryShellEngine
      : store.terminalEngine;

  const uidDisplay =
    shizukuStatus.uid === 0 ? 'UID 0 (Root)'
    : shizukuStatus.uid === 2000 ? 'UID 2000 (Shell)'
    : shizukuStatus.uid !== undefined ? `UID ${shizukuStatus.uid}`
    : 'UID 2000 / 0';

  return (
    <div className="product-subpage-inner">
      {/* 1. Primary Interactive Terminal Console (Front & Center) */}
      <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }} aria-label="交互终端">
        <SegmentedControl<TerminalEngineKind>
          ariaLabel="终端执行引擎切换"
          value={activeEngineValue}
          onChange={(next) => store.setTerminalEngine(next)}
          options={engineTabs.map((t) => ({
            value: t.id,
            label: t.label,
            ...(t.badge ? { badge: t.badge } : {}),
          }))}
        />

        {recentHistoryChips.length > 0 ? (
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }} aria-label="最近执行命令">
            <span className="muted-text" style={{ fontSize: 12.5 }}>最近：</span>
            {recentHistoryChips.map((cmd) => (
              <button key={cmd} type="button" className="btn btn-compact btn-subtle mono" style={{ minBlockSize: 32, padding: '2px 10px', fontSize: 12 }} disabled={store.terminalBusy} onClick={() => void submitCommand(cmd)}>
                {cmd}
              </button>
            ))}
          </div>
        ) : null}

        <div className="terminal-well code-block" style={{ padding: 0 }}>
          <div
            ref={wellRef} className="terminal-output" role="log" aria-live="polite" aria-label="终端命令历史输出"
            onScroll={({ currentTarget: el }) => {
              const state = scrollStateRef.current;
              state.followOutput = el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
              state.prevScrollHeight = el.scrollHeight;
              state.anchor = state.followOutput ? null : captureScrollAnchor(el);
            }}
          >
            {store.terminalHistory.length === 0 ? (
              <div className="muted-text" style={{ margin: 'auto 0', textAlign: 'center', fontFamily: 'var(--font-sans)' }}>
                输入命令回车执行，输出结果可一键发往对话排障。
              </div>
            ) : (
              store.terminalHistory.map((item) => {
                const okExit = item.exitCode === 0 && !item.timedOut;
                return (
                  <div key={item.id} data-term-id={item.id} style={{ paddingBottom: 10, borderBottom: '1px solid var(--remote-line)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, minWidth: 0 }}>
                        <strong style={{ color: 'var(--cds-clay-ink)' }}>$ {item.command}</strong>
                        <span className={`pill tabular mono ${okExit ? 'pill-ok' : 'pill-danger'}`}>
                          {okExit ? <IconCheck size={11} /> : <IconAlertFence size={11} />}
                          <span>{okExit ? '成功' : `退出码 ${item.exitCode}`}{item.timedOut ? ' · 超时' : ''}</span>
                        </span>
                        <span className="muted-text tabular mono" style={{ fontSize: 11.5 }}>{item.durationMs} ms</span>
                      </div>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <button type="button" className="remote-card-mini-copy" onClick={() => void handleCopyHistoryItem(item)}>
                          {copiedId === item.id ? '已复制' : '复制'}
                        </button>
                        <button type="button" className="remote-card-mini-copy" style={{ color: 'var(--cds-clay-ink)' }} onClick={() => store.sendTerminalToChat(item)}>
                          <IconSend size={11} /><span>发到对话</span>
                        </button>
                      </div>
                    </div>
                    {item.stdout ? <pre style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12.5 }}>{item.stdout}</pre> : null}
                    {item.stderr ? <pre style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12.5, color: 'var(--danger-ink)' }}>{item.stderr}</pre> : null}
                  </div>
                );
              })
            )}
          </div>

          <form ref={formRef} onSubmit={handleFormSubmit} className="terminal-prompt-bar">
            <span className="pill mono terminal-cwd-pill" title={store.terminalCwd || undefined}>
              {store.terminalCwd ? `${store.terminalCwd.split(/[/\\]/).pop() || store.terminalCwd} $` : '$'}
            </span>
            <label htmlFor={cmdInputId} className="visually-hidden">输入终端命令</label>
            <input
              id={cmdInputId}
              type="text"
              className="field-input mono terminal-cmd-input"
              placeholder="输入命令…"
              autoComplete="off"
              spellCheck={false}
              value={cmdDraft}
              onChange={(e) => { setCmdDraft(e.target.value); if (ringIndex !== -1) setRingIndex(-1); }}
              onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
              onKeyDown={handleInputKeyDown}
            />
            {store.terminalBusy ? (
              <button
                type="button"
                className="btn btn-danger btn-compact"
                aria-label="停止当前命令"
                title="停止当前命令"
                onClick={store.cancelTerminalCommand}
              >
                <IconStop size={13} /><span>停止</span>
              </button>
            ) : (
              <button type="submit" className="btn btn-primary btn-compact" disabled={!cmdDraft.trim()}>
                <IconPlay size={13} /><span>运行</span>
              </button>
            )}
            {store.terminalHistory.length > 0 ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle terminal-clear-btn"
                aria-label="清空终端记录"
                title="清空终端记录"
                onClick={store.clearTerminalHistory}
              >
                <IconClose size={13} /><span className="terminal-clear-text">清空</span>
              </button>
            ) : null}
          </form>
        </div>
      </section>

      {/* 2. Progressive Disclosure for Shizuku & Built-in Runtime Status (`ui-design` Rule 9) */}
      <details className="workspace-disclosure">
        <summary className="workspace-summary">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <IconShieldKey size={16} />
            <strong style={{ fontSize: 14.5 }}>设备提权与内置终端状态</strong>
          </span>
          <span className={`pill ${shizukuStatus.binderAlive ? 'pill-ok' : 'pill-muted'}`}>
            {shizukuStatus.binderAlive ? '提权已连接' : '按需配置'}
          </span>
        </summary>
        <div className="workspace-body" style={{ gap: 14 }}>
          <div className="stat-tile" style={{ gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <strong>Shizuku 无线提权与控屏开关</strong>
                <HelpTip label="Shizuku 说明" content={`通过系统无线调试执行高权限命令与屏幕操控（当前身份：${uidDisplay}）。随时可点击右侧红色按钮紧急锁定。`} />
              </div>
              <button type="button" className="btn btn-compact btn-subtle" disabled={actionBusy !== null} onClick={() => void runPrivilegeTask('refresh', () => store.refreshAndroidStatus())}>
                <IconRefresh size={13} /><span>刷新状态</span>
              </button>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <span className={`pill ${shizukuStatus.binderAlive ? 'pill-ok' : 'pill-muted'}`}>{shizukuStatus.binderAlive ? '服务运行中' : '服务未启动'}</span>
              <span className={`pill ${shizukuStatus.permissionGranted ? 'pill-ok' : 'pill-muted'}`}>{shizukuStatus.permissionGranted ? '已授权' : '未授权'}</span>
              <span className={`pill ${shizukuStatus.armed ? 'pill-ok' : 'pill-danger'}`}>{shizukuStatus.armed ? '控屏已开启' : '控屏已锁定'}</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <button type="button" className="btn btn-compact" disabled={actionBusy !== null} onClick={() => void handleRequestShizukuPerm()}>请求授权</button>
              <button type="button" className="btn btn-compact" disabled={actionBusy !== null} onClick={() => void store.invokeShizukuAction('open-app')}>打开 Shizuku</button>
              <button type="button" className="btn btn-compact" disabled={actionBusy !== null} onClick={() => void store.invokeShizukuAction('open-wireless-adb')}>无线调试</button>
              <button type="button" className="btn btn-compact" disabled={actionBusy !== null} onClick={() => void handleSelfCheck()}>环境自检</button>
              <button type="button" className="btn btn-compact btn-primary" disabled={actionBusy !== null} onClick={() => void handleArmShizuku()}>开启自动控屏</button>
              <button type="button" className="btn btn-compact btn-danger" onClick={() => void handleEmergencyStop()}>
                <IconStop size={13} /><span>紧急停止</span>
              </button>
            </div>
          </div>

          <div className="stat-tile" style={{ gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <strong>内置 Termux 命令行（自动常驻）</strong>
              <span className={`pill ${embeddedTermux.ready ? 'pill-ok' : embeddedTermux.state === 'FAILED' ? 'pill-danger' : 'pill-muted'}`}>
                {embeddedTermux.ready
                  ? '自动内置 · 已就绪'
                  : embeddedTermux.state === 'INSTALLING' || embeddedTermux.state === 'NOT_EXTRACTED'
                    ? '首次自动解压中…'
                    : embeddedTermux.state === 'FAILED'
                      ? '初始化异常'
                      : embeddedTermux.state === 'BOOTSTRAP_ARCHIVE_MISSING'
                        ? '安装包未含运行库'
                        : '手机端自动内置'}
              </span>
            </div>
            {embeddedTermux.lastError ? (
              <div className="muted-text" style={{ fontSize: 12 }}>{embeddedTermux.lastError}</div>
            ) : null}
            {embeddedTermux.state === 'FAILED' ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="btn btn-compact btn-primary" disabled={actionBusy !== null} onClick={() => void handleBootstrapEmbeddedTermux()}>
                  {actionBusy === 'embedded-termux' ? '修复中…' : '重试修复'}
                </button>
              </div>
            ) : null}
          </div>

          <div className="stat-tile" style={{ gap: 6, fontSize: 13 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <span className="muted-text">当前运行环境</span>
              <strong>{platformLabel}</strong>
            </div>
            {store.hostCapabilities.gitBranch ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span className="muted-text">代码分支</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <IconBranch size={13} />
                  <span className="mono">{store.hostCapabilities.gitBranch}</span>
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </details>
    </div>
  );
}

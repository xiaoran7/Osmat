/**
 * Presentational Chrome Subcomponents for Zero-Config Runner Remote Control Stage (`RemoteDesktopStageChrome.tsx`).
 * Zero Tailnet configuration, zero device code / PIN forms — auto-connects over the authenticated `osmat-runner` channel.
 * Author: Tanner
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Keyboard, Mouse, RotateCw, Touchpad } from 'lucide-react';
import type { RunnerDesktopInputPayload, RunnerDesktopWindow } from '../lib/remoteDesktopClient';
import {
  isImeComposingEnterEvent,
  type RemoteQualityPreset,
  type TouchGestureMode,
  type VirtualMouseAction,
} from '../lib/remoteDesktopInput';
import { IconClose, IconCopy, IconMonitor, IconRefresh } from './Icons';

export interface RemoteDesktopTopbarProps {
  activeTitle: string;
  hostLabel?: string;
  disambiguator?: string;
  linkBadgeText: string;
  connected: boolean;
  isMobile: boolean;
  quality: RemoteQualityPreset;
  isEn: boolean;
  onToggleWindows: () => void;
  onFullScreen: () => void;
  onToggleQuality: () => void;
  onSendShortcut: (shortcut: 'esc' | 'win') => void;
  onSyncClipboard: () => void;
  onClose: () => void;
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
}

export function RemoteDesktopTopbar({
  activeTitle,
  hostLabel,
  disambiguator,
  linkBadgeText,
  connected,
  isMobile,
  quality,
  isEn,
  onToggleWindows,
  onFullScreen,
  onToggleQuality,
  onSendShortcut,
  onSyncClipboard,
  onClose,
  closeButtonRef,
}: RemoteDesktopTopbarProps) {
  const cleanDisambiguator = disambiguator?.trim();
  const titleIncludesHost = Boolean(
    cleanDisambiguator &&
      (hostLabel ? activeTitle.includes(hostLabel) : activeTitle.includes(`(${cleanDisambiguator})`)),
  );
  const showDisambiguatorBadge = Boolean(cleanDisambiguator && !titleIncludesHost);
  const pillLabel = showDisambiguatorBadge ? `${hostLabel || cleanDisambiguator} · ${activeTitle}` : activeTitle;

  return (
    <header className={`rd-topbar${isMobile ? ' is-mobile' : ''}`}>
      <div className="rd-topbar-left">
        <button type="button" className="rd-title-pill" title={pillLabel} aria-label={pillLabel} disabled={!connected} onClick={onToggleWindows}>
          <IconMonitor size={14} />
          <span>{activeTitle}</span>
          {showDisambiguatorBadge ? (
            <span style={{ flexShrink: 0, color: '#cbd5e1', fontSize: 11.5 }}>{cleanDisambiguator}</span>
          ) : null}
        </button>
        {connected ? (
          <span className="rd-hud-pill" title={linkBadgeText}>
            <span className="rd-hud-dot" />
            <span>{isMobile ? linkBadgeText.split(' · ').slice(-2).join(' · ') : linkBadgeText}</span>
          </span>
        ) : null}
      </div>
      <div className="rd-topbar-right">
        {connected ? (
          <button type="button" className="rd-dock-btn" aria-pressed={quality === 'hd'} onClick={onToggleQuality}>
            {quality === 'hd' ? (isEn ? 'HD' : '高清') : (isEn ? 'Smooth' : '流畅')}
          </button>
        ) : null}
        {connected && !isMobile ? (
          <>
            <button type="button" className="rd-dock-btn" onClick={onFullScreen}>
              {isEn ? 'Full Screen' : '整屏桌面'}
            </button>
            <button
              type="button"
              className="rd-dock-btn"
              onClick={() => onSendShortcut('win')}
              title={isEn ? 'Windows key' : 'Windows 键'}
            >
              Win
            </button>
            <button
              type="button"
              className="rd-dock-btn"
              onClick={() => onSendShortcut('esc')}
              title="Esc"
            >
              Esc
            </button>
            <button
              type="button"
              className="rd-dock-btn"
              onClick={onSyncClipboard}
              title={isEn ? 'Send clipboard to PC' : '发送剪贴板到电脑'}
            >
              <IconCopy size={13} />
            </button>
          </>
        ) : null}
        <button ref={closeButtonRef} type="button" className="rd-dock-btn is-danger" onClick={onClose}>
          <IconClose size={14} />
          <span>{isEn ? 'Close' : '退出'}</span>
        </button>
      </div>
    </header>
  );
}

export interface RemoteDesktopStatusCardProps {
  deviceName: string;
  connecting: boolean;
  statusText: string;
  errorText: string;
  isEn: boolean;
  onRetry: () => void;
  onClose: () => void;
}

export function RemoteDesktopStatusCard({
  deviceName,
  connecting,
  statusText,
  errorText,
  isEn,
  onRetry,
  onClose,
}: RemoteDesktopStatusCardProps) {
  return (
    <div className="rd-connect-card" role="status" aria-live="polite">
      <h3>{deviceName} · {isEn ? 'Remote Control' : '远程操控'}</h3>
      <p>
        {isEn
          ? 'Reusing your authenticated osmat-runner public gateway channel — zero device codes or extra credentials required.'
          : '直接复用已登录的 osmat-runner 公网加密通道连接桌面，无需额外配置或输入密码。'}
      </p>
      {connecting ? (
        <div className="osmat-text-shimmer" style={{ fontSize: 13.5 }}>
          {statusText || (isEn ? 'Connecting to workstation screen…' : '正在建立远端桌面画面流…')}
        </div>
      ) : null}
      {errorText ? (
        <div style={{ color: '#fca5a5', fontSize: 13, lineHeight: 1.55 }}>{errorText}</div>
      ) : null}
      {!connecting ? (
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            className="dev-detail-cta is-primary"
            style={{ flex: 1, background: '#e08b52', color: '#0b1410' }}
            onClick={onRetry}
          >
            {isEn ? 'Reconnect' : '重新连接'}
          </button>
          <button
            type="button"
            className="dev-detail-cta is-secondary"
            style={{ flex: 'none', padding: '0 18px', background: 'rgba(30, 41, 59, 0.9)', color: '#e2e8f0', borderColor: 'rgba(148, 163, 184, 0.28)' }}
            onClick={onClose}
          >
            {isEn ? 'Close' : '返回'}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export interface RemoteDesktopWindowsDrawerProps {
  windows: RunnerDesktopWindow[];
  activeHwnd: number | null;
  isEn: boolean;
  onRefresh: () => void;
  onSelectFullScreen: () => void;
  onSelectWindow: (win: RunnerDesktopWindow) => void;
}

export function RemoteDesktopWindowsDrawer({
  windows,
  activeHwnd,
  isEn,
  onRefresh,
  onSelectFullScreen,
  onSelectWindow,
}: RemoteDesktopWindowsDrawerProps) {
  return (
    <aside className="rd-apps-drawer" aria-label={isEn ? 'Remote Windows' : '远端窗口与整屏'}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <strong style={{ fontSize: 13.5 }}>{isEn ? 'Screen & Windows' : '选择整屏或单个窗口'}</strong>
        <button
          type="button"
          className="rd-dock-btn"
          style={{ flex: 'none', minHeight: 28, padding: '0 8px' }}
          onClick={onRefresh}
          aria-label={isEn ? 'Refresh windows' : '刷新窗口列表'}
        >
          <IconRefresh size={12} />
        </button>
      </div>
      <button
        type="button"
        className="rd-app-item"
        style={activeHwnd === null ? { borderColor: '#d99b43' } : undefined}
        onClick={onSelectFullScreen}
      >
        <span>{isEn ? 'Full Desktop Screen' : '整屏桌面'}</span>
        <span style={{ fontSize: 11.5, color: '#94a3b8' }}>
          {activeHwnd === null ? (isEn ? 'Active' : '当前') : (isEn ? 'Switch' : '切换')}
        </span>
      </button>
      {windows.map((win) => (
        <button
          key={win.hwnd}
          type="button"
          className="rd-app-item"
          style={activeHwnd === win.hwnd ? { borderColor: '#d99b43' } : undefined}
          onClick={() => onSelectWindow(win)}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{win.title}</span>
          <span style={{ fontSize: 11.5, color: '#94a3b8', flexShrink: 0 }}>
            {activeHwnd === win.hwnd ? (isEn ? 'Active' : '当前') : `${win.width}×${win.height}`}
          </span>
        </button>
      ))}
    </aside>
  );
}

export interface RemoteDesktopMobileDockProps {
  panel: 'keys' | 'mouse' | null;
  landscape: boolean;
  gestureMode: TouchGestureMode;
  isEn: boolean;
  onToggleWindows: () => void;
  onToggleLandscape: () => void;
  onCycleGesture: () => void;
  onPanel: (panel: 'keys' | 'mouse') => void;
  onSendInput: (input: RunnerDesktopInputPayload) => Promise<boolean>;
  onMouse: (action: VirtualMouseAction) => void;
  onSyncClipboard: () => void;
}

const virtualKeys: [string, string, ('ctrl' | 'alt')?][] = [
  ['Esc', 'Escape'], ['Tab', 'Tab'], ['Win', 'Meta'], ['Del', 'Delete'], ['Enter', 'Enter'],
  ['Ctrl+A', 'a', 'ctrl'], ['Ctrl+C', 'c', 'ctrl'], ['Ctrl+V', 'v', 'ctrl'], ['Ctrl+Z', 'z', 'ctrl'], ['Alt+Tab', 'Tab', 'alt'],
  ['←', 'ArrowLeft'], ['↑', 'ArrowUp'], ['↓', 'ArrowDown'], ['→', 'ArrowRight'], ['⌫', 'Backspace'],
];
const mouseKeys: [VirtualMouseAction, string, string][] = [
  ['left', '左键', 'Left'], ['double', '双击', 'Double'], ['right', '右键', 'Right'], ['up', '上滚', 'Up'], ['down', '下滚', 'Down'],
];

export function RemoteDesktopMobileDock({
  panel, landscape, gestureMode, isEn, onToggleWindows, onToggleLandscape,
  onCycleGesture, onPanel, onSendInput, onMouse, onSyncClipboard,
}: RemoteDesktopMobileDockProps) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const composingRef = useRef(false);
  const lastCompEndRef = useRef<number | null>(null);
  useEffect(() => {
    if (panel !== 'keys') {
      composingRef.current = false;
      lastCompEndRef.current = null;
    }
    return () => {
      composingRef.current = false;
      lastCompEndRef.current = null;
    };
  }, [panel]);
  const gesture = isEn ? { scroll: 'Scroll', direct: 'Touch', trackpad: 'Pad' } : { scroll: '滚动', direct: '直触', trackpad: '触控板' };
  return (
    <div className="rd-mobile-tools">
      {panel === 'keys' ? (
        <div className="rd-keyboard">
          <form className="rd-text-form" onSubmit={async (event) => {
            event.preventDefault();
            if (composingRef.current || !text || sending) return;
            setSending(true);
            try {
              if (await onSendInput({ kind: 'text', text })) setText(current => current === text ? '' : current);
            } finally {
              setSending(false);
            }
          }}>
            <input
              aria-label={isEn ? 'Remote text input' : '远端文本输入'}
              placeholder={isEn ? 'Type text for PC' : '输入文字后发送到电脑'}
              maxLength={2048}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(event) => {
                composingRef.current = false;
                lastCompEndRef.current = event.timeStamp;
              }}
              onBlur={() => {
                composingRef.current = false;
                lastCompEndRef.current = null;
              }}
              onKeyDown={(event) => {
                if (
                  isImeComposingEnterEvent(
                    {
                      key: event.key,
                      isComposing: event.nativeEvent.isComposing,
                      keyCode: event.nativeEvent.keyCode,
                      timeStamp: event.timeStamp,
                    },
                    composingRef.current,
                    lastCompEndRef.current,
                  )
                ) {
                  event.preventDefault();
                }
              }}
            />
            <button className="rd-dock-btn" type="submit" disabled={!text || sending}>{sending ? (isEn ? 'Sending' : '发送中') : (isEn ? 'Send' : '发送')}</button>
            <button className="rd-dock-btn" type="button" onClick={onSyncClipboard} aria-label={isEn ? 'Send clipboard to PC' : '同步剪贴板到电脑'}><IconCopy size={16} /></button>
          </form>
          <div className="rd-keys">
            {virtualKeys.map(([label, key, modifier]) => (
              <button key={label} type="button" className="rd-dock-btn" title={key}
                onClick={() => onSendInput({ kind: 'key', key, state: 'press', ...(modifier ? { [modifier]: true } : {}) })}>
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : panel === 'mouse' ? (
        <div className="rd-mouse">
          {mouseKeys.map(([action, zh, en]) => (
            <button key={action} type="button" className="rd-dock-btn" onClick={() => onMouse(action)}>{isEn ? en : zh}</button>
          ))}
        </div>
      ) : null}
      <nav className="rd-mobile-dock" aria-label={isEn ? 'Mobile Remote Controls' : '手机远控工具栏'}>
        <button type="button" className="rd-dock-btn" onClick={onToggleWindows}><IconMonitor size={16} />{isEn ? 'Apps' : '窗口'}</button>
        <button type="button" className="rd-dock-btn" onClick={onCycleGesture}><Touchpad size={16} />{gesture[gestureMode]}</button>
        <button type="button" className="rd-dock-btn" aria-expanded={panel === 'keys'} onClick={() => onPanel('keys')}><Keyboard size={16} />{isEn ? 'Keys' : '键盘'}</button>
        <button type="button" className="rd-dock-btn" aria-expanded={panel === 'mouse'} onClick={() => onPanel('mouse')}><Mouse size={16} />{isEn ? 'Mouse' : '鼠标'}</button>
        <button type="button" className="rd-dock-btn" aria-pressed={landscape} onClick={onToggleLandscape}><RotateCw size={16} />{isEn ? 'Rotate' : '横屏'}</button>
      </nav>
    </div>
  );
}

/**
 * Osmat — Desktop Global Summon Hotkey Setting Row (`DesktopHotkeySettingRow.tsx`).
 * Bridges to native Win32 RegisterHotKey via `tauriHostBridge.ts` and reuses
 * `eventToShortcutCombo` from `shortcutKeybindings.ts` for key recording.
 * Author: Tanner
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  eventToShortcutCombo,
  isLoneModifierEvent,
  type ShortcutKeyEventLike,
} from '../utils/shortcutKeybindings';
import {
  getDesktopGlobalHotkey,
  setDesktopGlobalHotkey,
  type DesktopGlobalHotkeyStatus,
} from '../utils/tauriHostBridge';
import { DetailHelpToggletip } from './DetailHelpTip';
import { IconAlertFence, IconKeyboard } from './Icons';
import { ModernSwitch } from './Primitives';

const DEFAULT_ACCELERATOR = 'Alt+Space';

export function eventToDesktopAccelerator(event: ShortcutKeyEventLike): string | null {
  const combo = eventToShortcutCombo(event, 'other');
  if (!combo || combo.length < 2) return null;
  const parts: string[] = [];
  for (const token of combo) {
    if (token === 'Mod') {
      if (event.ctrlKey) parts.push('Ctrl');
      if (event.metaKey) parts.push('Win');
      if (!event.ctrlKey && !event.metaKey) parts.push('Ctrl');
    } else {
      parts.push(token);
    }
  }
  return parts.join('+');
}

function formatHotkeyError(
  isEn: boolean,
  errorCode?: string,
  fallback?: string,
  accelerator?: string,
): string {
  if (errorCode === 'hotkey_conflict') {
    const label = accelerator ? ` ${accelerator}` : '';
    return isEn
      ? `Shortcut${label} is already in use by another app. Previous binding kept.`
      : `快捷键${label} 已被其他程序占用，已保留原有绑定。`;
  }
  if (errorCode === 'missing_modifier') {
    return isEn
      ? 'Include at least one modifier key (Ctrl, Alt, Shift, or Win).'
      : '请至少包含一个修饰键（Ctrl、Alt、Shift 或 Win）。';
  }
  if (errorCode === 'invalid_accelerator') {
    return isEn
      ? 'Unsupported key combination. Try Ctrl, Alt, Shift, or Win with a regular key.'
      : '不支持该按键组合，请使用修饰键搭配常规按键。';
  }
  return fallback || (isEn ? 'Failed to update global hotkey.' : '更新全局快捷键失败。');
}

export function DesktopHotkeySettingRow({
  isEn,
  onToast,
}: {
  isEn: boolean;
  onToast: (message: string) => void;
}) {
  const [status, setStatus] = useState<DesktopGlobalHotkeyStatus>({
    enabled: true,
    accelerator: DEFAULT_ACCELERATOR,
    registered: false,
  });
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const recordingHintId = useId();

  useEffect(() => {
    mountedRef.current = true;
    void getDesktopGlobalHotkey().then((loaded) => {
      if (!mountedRef.current || !loaded) return;
      setStatus(loaded);
      if (loaded.error) {
        setInlineError(formatHotkeyError(isEn, loaded.errorCode, loaded.error, loaded.accelerator));
      }
    });
    return () => {
      mountedRef.current = false;
    };
  }, [isEn]);

  const applyUpdate = async (nextEnabled: boolean, nextAccelerator: string) => {
    if (pending) return;
    const seq = ++seqRef.current;
    setPending(true);
    setInlineError(null);
    try {
      const res = await setDesktopGlobalHotkey(nextEnabled, nextAccelerator);
      if (!mountedRef.current || seq !== seqRef.current) return;
      setStatus({
        enabled: res.enabled,
        accelerator: res.accelerator || status.accelerator,
        registered: res.registered,
        errorCode: res.errorCode,
        error: res.error,
      });
      if (res.ok) {
        setInlineError(null);
        onToast(
          res.enabled
            ? (isEn
                ? `Global summon hotkey set to ${res.accelerator}`
                : `已设置全局唤起快捷键：${res.accelerator}`)
            : (isEn ? 'Global summon hotkey disabled' : '已关闭全局唤起快捷键'),
        );
      } else {
        const msg = formatHotkeyError(isEn, res.errorCode, res.error, nextAccelerator);
        setInlineError(msg);
        onToast(msg);
      }
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setPending(false);
      }
    }
  };

  useEffect(() => {
    if (!recording) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setRecording(false);
        return;
      }
      if (isLoneModifierEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();

      const accelerator = eventToDesktopAccelerator(event);
      if (!accelerator) {
        setInlineError(formatHotkeyError(isEn, 'missing_modifier'));
        return;
      }
      setRecording(false);
      void applyUpdate(true, accelerator);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  });

  const title = isEn ? 'Global Summon Hotkey' : '全局唤起快捷键';
  const detail = isEn
    ? 'Summon Osmat from anywhere (including headless tray mode), or press again while focused to hide back to tray.'
    : '在任意 Windows 应用中一键唤起 Osmat（含托盘常驻模式），窗口聚焦时再按一次即可收起回托盘。';
  const currentAccelerator = status.accelerator || DEFAULT_ACCELERATOR;
  const recordButtonLabel = isEn
    ? `Change global summon hotkey (${currentAccelerator})`
    : `修改全局唤起快捷键（当前 ${currentAccelerator}）`;
  const recordingHint = isEn
    ? 'Press shortcut combination, Escape to cancel'
    : '请按下组合键，按 Esc 取消';
  const keyTokens = currentAccelerator
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);

  return (
    <div className="ht-field-row">
      <div className="ht-row" style={{ padding: 0, minHeight: 'unset' }}>
        <span className="ht-icon-tile">
          <IconKeyboard size={15} />
        </span>
        <span className="ht-row-main">
          <span className="ht-row-title">{title}</span>
        </span>
        <DetailHelpToggletip title={title} detail={detail} />
        <div className="shortcuts-controls">
          <button
            type="button"
            className={`shortcuts-record-btn${recording ? ' is-recording' : ''}`}
            disabled={pending}
            aria-pressed={recording}
            aria-label={recordButtonLabel}
            aria-describedby={recording ? recordingHintId : undefined}
            onClick={() => {
              setInlineError(null);
              setRecording((prev) => !prev);
            }}
          >
            {recording ? (
              <span className="shortcuts-recording-prompt" aria-hidden="true">
                {isEn ? 'Press keys… (Esc)' : '请按组合键… (Esc)'}
              </span>
            ) : (
              <span className="shortcuts-keys">
                {keyTokens.map((token, idx) => (
                  <span key={`${token}-${idx}`} className="shortcuts-token-wrap">
                    {idx > 0 ? (
                      <span className="shortcut-plus" aria-hidden="true">+</span>
                    ) : null}
                    <kbd className="shortcut-kbd">{token}</kbd>
                  </span>
                ))}
              </span>
            )}
          </button>
          <span
            id={recordingHintId}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="visually-hidden"
          >
            {recording ? recordingHint : ''}
          </span>
          <ModernSwitch
            checked={status.enabled}
            disabled={pending}
            ariaLabel={title}
            onChange={(next) => {
              setRecording(false);
              void applyUpdate(next, status.accelerator || DEFAULT_ACCELERATOR);
            }}
          />
        </div>
      </div>
      {inlineError ? (
        <div className="shortcuts-inline-alert" role="alert">
          <IconAlertFence size={13} className="shortcuts-alert-icon" />
          <span>{inlineError}</span>
        </div>
      ) : null}
    </div>
  );
}

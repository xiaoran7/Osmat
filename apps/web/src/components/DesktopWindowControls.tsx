/**
 * Osmat v2.5.4 — Unified Windows 11 Frameless Caption Controls (`DesktopWindowControls.tsx`).
 * Replaces the redundant native OS titlebar so the app renders one single integrated 52px top bar.
 * Only renders when `inTauriHost` is true (never on web browsers or Android).
 * Author: Tanner
 */
import { memo } from 'react';
import { useI18n } from '../i18n/messages';
import {
  closeDesktopWindow,
  minimizeDesktopWindow,
  toggleMaximizeDesktopWindow,
  useDesktopWindowMaximized,
} from '../utils/tauriHostBridge';

export const DesktopWindowControls = memo(function DesktopWindowControls({
  inTauriHost,
}: {
  inTauriHost: boolean;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [maximized, setMaximized] = useDesktopWindowMaximized(inTauriHost);

  if (!inTauriHost) return null;

  return (
    <div className="win-caption-group" data-no-drag="true" aria-label={isEn ? 'Window controls' : '窗口控制'}>
      <span className="win-caption-sep" aria-hidden="true" />
      <button
        type="button"
        className="win-caption-btn"
        aria-label={isEn ? 'Minimize window' : '最小化窗口'}
        title={isEn ? 'Minimize' : '最小化'}
        onClick={() => void minimizeDesktopWindow()}
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
          <line x1="2" y1="6" x2="10" y2="6" />
        </svg>
      </button>
      <button
        type="button"
        className="win-caption-btn"
        aria-label={maximized ? (isEn ? 'Restore window' : '还原窗口') : (isEn ? 'Maximize window' : '最大化窗口')}
        title={maximized ? (isEn ? 'Restore' : '还原') : (isEn ? 'Maximize' : '最大化')}
        onClick={() => {
          void toggleMaximizeDesktopWindow().then((next) => setMaximized(next));
        }}
      >
        {maximized ? (
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.15" aria-hidden="true">
            <rect x="2" y="3.5" width="6.5" height="6.5" rx="1" />
            <path d="M3.8 3.5V2.5a1 1 0 0 1 1-1H9.5a1 1 0 0 1 1 1v4.7a1 1 0 0 1-1 1H8.5" />
          </svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.15" aria-hidden="true">
            <rect x="2" y="2" width="8" height="8" rx="1.2" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="win-caption-btn is-close"
        aria-label={isEn ? 'Close window' : '关闭窗口'}
        title={isEn ? 'Close' : '关闭'}
        onClick={() => void closeDesktopWindow()}
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
          <line x1="2.5" y1="2.5" x2="9.5" y2="9.5" />
          <line x1="9.5" y1="2.5" x2="2.5" y2="9.5" />
        </svg>
      </button>
    </div>
  );
});

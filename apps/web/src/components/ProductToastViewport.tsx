/**
 * Osmat v2.6.0 — WeChat-Style Transient Floating Notice Viewport (`ProductToastViewport.tsx`).
 * - Non-persistent auto-dismissing notifications (pauses only while hovered or keyboard-focused, resumes smoothly on leave).
 * - Portaled to `document.body` (`z-index: 2200`) with accessible live region and zero layout obstruction.
 * Author: Tanner
 */
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n/messages';
import type { OsmatProductStore } from '../types/product';
import { IconClose } from './Icons';

export function ProductToastViewport({ store }: { store: OsmatProductStore }) {
  const { locale } = useI18n();
  if (store.toasts.length === 0 || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="product-toast-viewport"
      style={{ zIndex: 2200 }}
      role="region"
      aria-label={locale === 'en' ? 'Notifications' : '消息与提醒'}
      aria-live="polite"
    >
      {store.toasts.map((toast) => (
        <div
          key={toast.id}
          className="product-toast"
          onMouseEnter={() => store.pauseToast?.(toast.id)}
          onMouseLeave={() => store.resumeToast?.(toast.id)}
          onFocus={() => store.pauseToast?.(toast.id)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              store.resumeToast?.(toast.id);
            }
          }}
        >
          <span className="product-toast-dot" aria-hidden="true" />
          <span className="product-toast-body">{toast.message}</span>
          <div className="product-toast-actions">
            {toast.actionLabel && toast.onAction ? (
              <button
                type="button"
                className="btn btn-compact btn-primary"
                style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                onClick={() => {
                  toast.onAction?.();
                  store.dismissToast(toast.id);
                }}
              >
                {toast.actionLabel}
              </button>
            ) : null}
            <button
              type="button"
              className="remote-search-clear"
              aria-label={locale === 'en' ? 'Dismiss notification' : '关闭提醒'}
              onClick={() => store.dismissToast(toast.id)}
            >
              <IconClose size={13} />
            </button>
          </div>
        </div>
      ))}
    </div>,
    document.body,
  );
}

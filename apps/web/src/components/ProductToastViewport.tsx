/**
 * Osmat v2.6.0 — WeChat-Style Transient Floating Notice Viewport (`ProductToastViewport.tsx`).
 * - Non-persistent auto-dismissing notifications (pauses only while hovered or keyboard-focused, resumes smoothly on leave).
 * - Portaled to `document.body` as a `popover="manual"` top-layer container (with fixed `z-index: 2200` fallback) and accessible live region.
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n/messages';
import type { OsmatProductStore } from '../types/product';
import { IconClose } from './Icons';

function isToastPopoverOpen(el: HTMLDivElement, fallbackOpen: boolean): boolean {
  if (typeof el.matches === 'function') {
    try {
      return el.matches(':popover-open');
    } catch {
      return fallbackOpen;
    }
  }
  return fallbackOpen;
}

function getActiveModalDialog(): Element | null {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
  try {
    const modals = document.querySelectorAll('dialog:modal');
    return modals.length > 0 ? (modals[modals.length - 1] ?? null) : null;
  } catch {
    return null;
  }
}

function isOpenDialogNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as {
    tagName?: unknown;
    open?: unknown;
    hasAttribute?: (name: string) => boolean;
    querySelector?: (selector: string) => Element | null;
  };
  if (typeof el.tagName === 'string' && el.tagName.toUpperCase() === 'DIALOG') {
    return typeof el.hasAttribute === 'function' ? el.hasAttribute('open') : Boolean(el.open);
  }
  if (typeof el.querySelector === 'function') {
    return Boolean(el.querySelector('dialog[open]'));
  }
  return false;
}

export function ProductToastViewport({ store }: { store: OsmatProductStore }) {
  const { locale } = useI18n();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const popoverOpenRef = useRef(false);
  const toastIdsKey = store.toasts.map((toast) => toast.id).join('\0');
  const hasToasts = store.toasts.length > 0;
  const [activeModal, setActiveModal] = useState<Element | null>(null);
  const resolvedModal = hasToasts ? (activeModal?.isConnected ? activeModal : getActiveModalDialog()) : null;
  const portalTarget = resolvedModal ?? (typeof document !== 'undefined' ? document.body : null);
  const inline = resolvedModal?.classList?.contains('cmdk-dialog');

  useEffect(() => {
    if (!hasToasts) {
      setActiveModal(null);
    } else {
      const currentModal = getActiveModalDialog();
      setActiveModal((prev) => (prev === currentModal ? prev : currentModal));
    }

    const el = viewportRef.current;
    if (!el || typeof el.showPopover !== 'function') return;

    const hide = () => {
      if (!isToastPopoverOpen(el, popoverOpenRef.current)) {
        popoverOpenRef.current = false;
        return;
      }
      try {
        el.hidePopover?.();
      } catch {
        // Ignore InvalidStateError if already hidden.
      }
      popoverOpenRef.current = false;
    };

    if (!hasToasts) {
      hide();
      return;
    }

    const promote = (forceRepromote: boolean) => {
      if (inline) return;
      const currentlyOpen = isToastPopoverOpen(el, popoverOpenRef.current);
      if (currentlyOpen) {
        if (!forceRepromote) return;
        try {
          el.hidePopover?.();
        } catch {
          // Ignore InvalidStateError if already hidden.
        }
        popoverOpenRef.current = false;
      }
      try {
        el.showPopover();
        popoverOpenRef.current = true;
      } catch {
        // Ignore if element is disconnected or popover is unsupported.
      }
    };

    const hasActiveDialog = () =>
      typeof document !== 'undefined' && typeof document.querySelector === 'function' && Boolean(document.querySelector('dialog[open]'));

    promote(hasActiveDialog());

    if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) {
      return;
    }

    const observer = new MutationObserver((records) => {
      const nextModal = getActiveModalDialog();
      setActiveModal((prev) => (prev === nextModal ? prev : nextModal));

      const openedDialog = records.some((record) => {
        if (record.type === 'attributes') {
          return isOpenDialogNode(record.target);
        }
        for (const node of record.addedNodes) {
          if (isOpenDialogNode(node)) return true;
        }
        return false;
      });
      if (openedDialog && hasActiveDialog()) {
        promote(true);
      }
    });

    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    });

    return () => observer.disconnect();
  }, [hasToasts, toastIdsKey, portalTarget, inline]);

  useEffect(
    () => () => {
      const el = viewportRef.current;
      if (!el || typeof el.hidePopover !== 'function') return;
      if (isToastPopoverOpen(el, popoverOpenRef.current)) {
        try {
          el.hidePopover();
        } catch {
          // Ignore teardown errors on detached elements.
        }
      }
      popoverOpenRef.current = false;
    },
    [],
  );

  if (!portalTarget) return null;

  return createPortal(
    <div
      ref={viewportRef}
      popover={inline ? undefined : 'manual'}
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
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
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
    portalTarget,
  );
}

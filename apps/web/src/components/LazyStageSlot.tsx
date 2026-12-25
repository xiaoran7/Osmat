/**
 * Osmat — Reusable Lazy Stage / Sidebar / Modal Slot (`LazyStageSlot.tsx`).
 * Composes scoped `OsmatErrorBoundary` containment with localized `Suspense` loading fallbacks.
 * Author: Tanner
 */
import { Suspense, type ReactNode } from 'react';
import { MESSAGES, useI18n, type OsmatLocale } from '../i18n/messages';
import { OsmatErrorBoundary, type ErrorBoundaryVariant } from './OsmatErrorBoundary';

export type LazyFallbackVariant = ErrorBoundaryVariant;

export interface LazyStageSlotProps {
  scope: string;
  locale?: OsmatLocale;
  loadingLabel?: string;
  fallbackVariant?: LazyFallbackVariant;
  fallback?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  resetKey?: string | number | null;
  children: ReactNode;
}

export function renderLazyFallback(
  variant: LazyFallbackVariant,
  label: string,
): ReactNode {
  if (variant === 'sidebar') {
    return (
      <aside
        className="osmat-context-sidebar osmat-lazy-fallback is-sidebar"
        role="status"
        aria-live="polite"
        aria-busy="true"
        aria-label={label}
      >
        <div className="ctx-panel-stack osmat-lazy-sidebar-stack">
          <span className="osmat-text-shimmer is-inline">{label}</span>
          <div className="osmat-skeleton-card" style={{ height: 42 }} />
          <div className="osmat-skeleton-card" style={{ height: 120 }} />
          <div className="osmat-skeleton-card" style={{ height: 96 }} />
        </div>
      </aside>
    );
  }

  if (variant === 'modal') {
    return (
      <div
        className="osmat-lazy-modal-backdrop"
        role="status"
        aria-live="polite"
        aria-busy="true"
        aria-label={label}
      >
        <div className="remote-modal-card osmat-lazy-fallback is-modal">
          <div className="dialog-inner">
            <span className="osmat-text-shimmer is-inline">{label}</span>
            <div className="osmat-skeleton-card" style={{ height: 44 }} />
            <div className="osmat-skeleton-card" style={{ height: 112 }} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="osmat-lazy-fallback is-stage"
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={label}
    >
      <div className="ah-rendering-stage">
        <span className="osmat-text-shimmer is-inline">{label}</span>
      </div>
    </div>
  );
}

export function LazyStageSlot({
  scope,
  locale,
  loadingLabel,
  fallbackVariant = 'stage',
  fallback,
  onDismiss,
  dismissLabel,
  resetKey,
  children,
}: LazyStageSlotProps) {
  const { locale: ctxLocale } = useI18n();
  const activeLocale = locale ?? ctxLocale;
  const msg = MESSAGES[activeLocale];
  const resolvedLabel = loadingLabel ?? msg.lazyLoadingDefault;
  const resolvedDismissLabel =
    dismissLabel ??
    (fallbackVariant === 'sidebar' || fallbackVariant === 'modal'
      ? msg.errorBoundaryClose
      : msg.errorBoundaryBackToChat);
  const resolvedFallback =
    fallback !== undefined ? fallback : renderLazyFallback(fallbackVariant, resolvedLabel);

  return (
    <OsmatErrorBoundary
      scope={scope}
      locale={activeLocale}
      onDismiss={onDismiss}
      dismissLabel={resolvedDismissLabel}
      variant={fallbackVariant}
      resetKey={resetKey}
    >
      <Suspense fallback={resolvedFallback}>{children}</Suspense>
    </OsmatErrorBoundary>
  );
}

/**
 * Osmat — Reusable Lazy Stage / Sidebar / Modal Slot (`LazyStageSlot.tsx`).
 * Composes scoped `OsmatErrorBoundary` containment with localized `Suspense` loading fallbacks.
 * Author: Tanner
 */
import { lazy, Suspense, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { MESSAGES, useI18n, type OsmatLocale } from '../i18n/messages';
import type { OsmatProductStore } from '../types/product';
import { OsmatErrorBoundary, type ErrorBoundaryVariant } from './OsmatErrorBoundary';

export type LazyFallbackVariant = ErrorBoundaryVariant;

export function supportsSidechat(mode: OsmatProductStore['connectionMode']): boolean {
  return mode === 'server-hub' || mode === 'android-standalone';
}

const LazySidechat = lazy(() => import('./Sidechat').then(module => ({ default: module.Sidechat })));

export function LazySidechatSlot(props: ComponentProps<typeof LazySidechat>) {
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (props.host) setOpened(true);
  }, [props.host]);
  if (!props.host && !opened) return null;
  return <Suspense fallback={null}><LazySidechat {...props} /></Suspense>;
}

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

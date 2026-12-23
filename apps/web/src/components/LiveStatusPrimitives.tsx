/**
 * Osmat — Accessible Live-Region Primitives (`LiveStatusPrimitives.tsx`).
 * - `LiveStatusRegion`: WCAG 2.2 SC 4.1.3 compliant live region (`role="status"` / `role="alert"`,
 *   `aria-live`, `aria-atomic="true"`), persistent DOM mounting, visually-hidden mode, and
 *   optional debouncing for search-as-you-type announcements.
 * - `StatusBanner`: Styled wrapper over `LiveStatusRegion` supporting existing visual variants
 *   (`.stat-tile`, `.mp-notice`, `.mp-probe-box`, `.gate-callout-danger`, and inline errors).
 * Author: Tanner
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';

export type LiveStatusPoliteness = 'polite' | 'assertive';

export interface LiveStatusRegionProps {
  politeness?: LiveStatusPoliteness;
  atomic?: boolean;
  visuallyHidden?: boolean;
  debounceMs?: number;
  message?: string;
  as?: 'div' | 'span' | 'p';
  className?: string;
  style?: CSSProperties;
  id?: string;
  children?: ReactNode;
}

export function LiveStatusRegion({
  politeness = 'polite',
  atomic = true,
  visuallyHidden = false,
  debounceMs = 0,
  message,
  as = 'div',
  className,
  style,
  id,
  children,
}: LiveStatusRegionProps) {
  const [debouncedMessage, setDebouncedMessage] = useState<string>(message ?? '');

  useEffect(() => {
    const next = message ?? '';
    if (!debounceMs || debounceMs <= 0 || !next) {
      setDebouncedMessage(next);
      return;
    }
    const timer = globalThis.setTimeout(() => {
      setDebouncedMessage(next);
    }, debounceMs);
    return () => globalThis.clearTimeout(timer);
  }, [message, debounceMs]);

  const role = politeness === 'assertive' ? 'alert' : 'status';
  const classes = [className, visuallyHidden ? 'visually-hidden' : undefined]
    .filter(Boolean)
    .join(' ') || undefined;
  const content = children !== undefined ? children : (debounceMs > 0 ? debouncedMessage : (message ?? null));
  const Tag = as;

  return (
    <Tag
      id={id}
      role={role}
      aria-live={politeness}
      aria-atomic={atomic ? 'true' : 'false'}
      className={classes}
      style={visuallyHidden ? undefined : style}
    >
      {content}
    </Tag>
  );
}

export type StatusBannerVariant =
  | 'stat-tile'
  | 'mp-notice'
  | 'probe'
  | 'gate-callout-danger'
  | 'inline';

export type StatusBannerTone = 'info' | 'ok' | 'warn' | 'error';

export interface StatusBannerProps {
  variant?: StatusBannerVariant;
  tone?: StatusBannerTone;
  politeness?: LiveStatusPoliteness;
  atomic?: boolean;
  visuallyHidden?: boolean;
  className?: string;
  style?: CSSProperties;
  id?: string;
  children?: ReactNode;
}

function resolveStatusBannerPoliteness(
  politeness: LiveStatusPoliteness | undefined,
  variant: StatusBannerVariant,
  tone: StatusBannerTone | undefined,
): LiveStatusPoliteness {
  if (politeness) return politeness;
  if (variant === 'gate-callout-danger') return 'assertive';
  if (tone === 'warn' || tone === 'error') return 'assertive';
  return 'polite';
}

function resolveStatusBannerClassName(
  variant: StatusBannerVariant,
  tone: StatusBannerTone | undefined,
  className: string | undefined,
  visuallyHidden: boolean,
): string | undefined {
  if (visuallyHidden) return undefined;
  let base: string | undefined;
  if (variant === 'stat-tile') {
    base = 'stat-tile';
  } else if (variant === 'mp-notice') {
    base = tone === 'warn' || tone === 'error' ? 'mp-notice is-warn' : 'mp-notice is-info';
  } else if (variant === 'probe') {
    base = tone === 'error' || tone === 'warn' ? 'mp-probe-box is-err' : 'mp-probe-box is-ok';
  } else if (variant === 'gate-callout-danger') {
    base = 'gate-callout gate-callout-danger';
  }
  return [base, className].filter(Boolean).join(' ') || undefined;
}

export function StatusBanner({
  variant = 'inline',
  tone,
  politeness,
  atomic = true,
  visuallyHidden = false,
  className,
  style,
  id,
  children,
}: StatusBannerProps) {
  const resolvedPoliteness = resolveStatusBannerPoliteness(politeness, variant, tone);
  const resolvedClassName = resolveStatusBannerClassName(variant, tone, className, visuallyHidden);

  return (
    <LiveStatusRegion
      id={id}
      politeness={resolvedPoliteness}
      atomic={atomic}
      visuallyHidden={visuallyHidden}
      className={resolvedClassName}
      style={style}
    >
      {children}
    </LiveStatusRegion>
  );
}

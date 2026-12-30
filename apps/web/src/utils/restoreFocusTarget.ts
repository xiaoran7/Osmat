/**
 * Deterministic focus-return helpers for closing overlays such as `OsmatSettingsPage` (`restoreFocusTarget.ts`).
 * - Validates connectivity, non-body/documentElement, non-disabled, visible computed style, and no hidden/inert ancestor.
 * - Resolves deterministic workspace fallbacks across desktop, mobile, native, and remote stages.
 * - Avoids stealing focus when another overlay already owns `document.activeElement` outside the closing container.
 * Author: Tanner
 */

const BLOCKED_ANCESTOR_SELECTOR = '[inert], [aria-hidden="true"], [hidden], .is-cached-hidden';
const ACTIVE_STAGE_TEXTAREA_SELECTOR = '#osmat-main-content .osmat-stage-pane:not(.is-cached-hidden) textarea';

const MOBILE_FALLBACK_SELECTORS = [
  '.mobile-menu-btn',
  '.header-back-btn',
  '#osmat-main-content',
] as const;

const DESKTOP_FALLBACK_SELECTORS = [
  ACTIVE_STAGE_TEXTAREA_SELECTOR,
  '.sidebar-settings-btn',
  '.expand-btn',
  '#osmat-main-content',
] as const;

function isHiddenStyle(style: Pick<CSSStyleDeclaration, 'display' | 'visibility'> | null | undefined): boolean {
  if (!style) return false;
  return style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse';
}

export function isFocusableReturnTarget(el: unknown): boolean {
  if (typeof document === 'undefined' || typeof HTMLElement === 'undefined') return false;
  if (!(el instanceof HTMLElement)) return false;
  if (!el.isConnected || el === document.body || el === document.documentElement) return false;
  if ((el as HTMLButtonElement).disabled || el.hasAttribute?.('disabled')) return false;
  if (el.getAttribute?.('aria-disabled') === 'true') return false;
  if ((el as HTMLElement & { inert?: boolean }).inert) return false;
  if (el.closest?.(BLOCKED_ANCESTOR_SELECTOR)) return false;
  if (isHiddenStyle(el.style)) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    if (isHiddenStyle(window.getComputedStyle(el))) return false;
  }
  return true;
}

function pickFocusable(selector: string): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (typeof document.querySelectorAll === 'function') {
    for (const candidate of Array.from(document.querySelectorAll(selector))) {
      if (isFocusableReturnTarget(candidate)) return candidate as HTMLElement;
    }
    return null;
  }
  if (typeof document.querySelector === 'function') {
    const candidate = document.querySelector(selector);
    return isFocusableReturnTarget(candidate) ? (candidate as HTMLElement) : null;
  }
  return null;
}

export function resolveSettingsCloseFocusTarget(
  savedOpener: HTMLElement | null | undefined,
  options: { isMobile: boolean },
): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (savedOpener && isFocusableReturnTarget(savedOpener)) return savedOpener;

  if (savedOpener?.closest?.('#osmat-remote-sidebar')) {
    const sidebarAnchor = pickFocusable(options.isMobile ? '.mobile-menu-btn' : '.expand-btn');
    if (sidebarAnchor) return sidebarAnchor;
  }

  const selectors = options.isMobile ? MOBILE_FALLBACK_SELECTORS : DESKTOP_FALLBACK_SELECTORS;
  for (const selector of selectors) {
    const candidate = pickFocusable(selector);
    if (candidate) return candidate;
  }
  return null;
}

export function restoreFocusWithFallback(
  savedOpener: HTMLElement | null | undefined,
  options: { isMobile: boolean; container?: HTMLElement | null },
): HTMLElement | null {
  if (typeof document === 'undefined' || typeof HTMLElement === 'undefined') return null;
  const active = document.activeElement;
  const ownedExternally =
    active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement &&
    active.isConnected &&
    (!options.container || !options.container.contains(active));
  if (ownedExternally) return null;

  const target = resolveSettingsCloseFocusTarget(savedOpener, { isMobile: options.isMobile });
  target?.focus({ preventScroll: true });
  return target;
}

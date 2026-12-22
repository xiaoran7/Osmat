/**
 * Shared accessibility hooks & pure DOM helpers for dialogs, roving tablists, and ARIA menus.
 * Zero third-party dependencies; React 19 compatible.
 * Author: Tanner
 */
import { useEffect, useRef, type RefObject } from 'react';

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export const MENU_ITEM_SELECTOR = [
  '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
  '[role="menuitemradio"]:not([disabled]):not([aria-disabled="true"])',
  '[role="menuitemcheckbox"]:not([disabled]):not([aria-disabled="true"])',
].join(', ');

const IGNORED_INERT_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TEMPLATE', 'NOSCRIPT']);

interface InertRecord {
  count: number;
  prevInert: boolean;
  prevAriaHidden: string | null;
}

const inertCounts = new WeakMap<HTMLElement, InertRecord>();

function isElementVisibleAndEnabled(el: HTMLElement): boolean {
  if (el.hidden) return false;
  if (el.hasAttribute('disabled') || (el as HTMLButtonElement).disabled === true) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.inert) return false;
  if (typeof el.closest === 'function' && el.closest('[inert], [hidden], [aria-hidden="true"]')) {
    return false;
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    } catch {
      // Ignore synthetic/non-DOM nodes in unit tests
    }
  }
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => isElementVisibleAndEnabled(el));
}

export function getMenuItems(menu: HTMLElement): HTMLElement[] {
  const nodes = Array.from(menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
  return nodes.filter((el) => isElementVisibleAndEnabled(el));
}

/**
 * Applies reference-counted `inert` and `aria-hidden="true"` to all background siblings
 * along the ancestor chain from `container` up to `document.body`.
 * Safe for nested dialogs/sheets: siblings remain inert until all overlapping guards release.
 */
export function acquireBackgroundInert(container: HTMLElement): () => void {
  const acquired: HTMLElement[] = [];
  const body = container.ownerDocument?.body ?? (typeof document !== 'undefined' ? document.body : null);
  let current: HTMLElement | null = container;

  while (current && current.parentElement && current !== body) {
    const parent: HTMLElement = current.parentElement;
    for (const child of Array.from(parent.children)) {
      if (child === current) continue;
      const sibling = child as HTMLElement;
      if (IGNORED_INERT_TAGS.has(sibling.tagName)) continue;
      const existing = inertCounts.get(sibling);
      if (existing) {
        existing.count += 1;
      } else {
        inertCounts.set(sibling, {
          count: 1,
          prevInert: Boolean(sibling.inert),
          prevAriaHidden: sibling.getAttribute('aria-hidden'),
        });
      }
      sibling.inert = true;
      sibling.setAttribute('aria-hidden', 'true');
      acquired.push(sibling);
    }
    current = parent;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const sibling of acquired) {
      const entry = inertCounts.get(sibling);
      if (!entry) continue;
      entry.count -= 1;
      if (entry.count <= 0) {
        inertCounts.delete(sibling);
        sibling.inert = entry.prevInert;
        if (entry.prevAriaHidden === null) {
          sibling.removeAttribute('aria-hidden');
        } else {
          sibling.setAttribute('aria-hidden', entry.prevAriaHidden);
        }
      }
    }
  };
}

function safeFocus(el: HTMLElement | null | undefined): boolean {
  if (!el) return false;
  if ('isConnected' in el && !el.isConnected) return false;
  if (el.hasAttribute?.('disabled') || (el as HTMLButtonElement).disabled === true) return false;
  if (el.inert || el.closest?.('[inert]')) return false;
  el.focus({ preventScroll: true });
  return true;
}

export interface DialogFocusTrapOptions {
  onEscape?: () => void;
  shouldBypassKeyEvent?: (event: KeyboardEvent) => boolean;
}

export function handleDialogFocusTrapKeyDown(
  event: KeyboardEvent,
  container: HTMLElement,
  options?: DialogFocusTrapOptions,
): boolean {
  if (event.defaultPrevented) return false;
  if (options?.shouldBypassKeyEvent?.(event)) return false;

  if (event.key === 'Escape' && options?.onEscape) {
    event.preventDefault();
    options.onEscape();
    return true;
  }

  if (event.key !== 'Tab') return false;

  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus({ preventScroll: true });
    return true;
  }

  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = (container.ownerDocument?.activeElement ?? (typeof document !== 'undefined' ? document.activeElement : null)) as HTMLElement | null;
  const inside = active !== null && container.contains(active);

  if (event.shiftKey) {
    if (!inside || active === first || active === container) {
      event.preventDefault();
      last.focus({ preventScroll: true });
      return true;
    }
  } else if (!inside || active === last) {
    event.preventDefault();
    first.focus({ preventScroll: true });
    return true;
  }

  return false;
}

export interface UseDialogFocusGuardOptions {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onEscape?: () => void;
  shouldBypassKeyEvent?: (event: KeyboardEvent) => boolean;
}

/**
 * Modal dialog focus guard (WCAG 2.2 SC 2.4.3 / G59):
 * - Captures trigger (`document.activeElement`) on open
 * - Applies reference-counted `inert` + `aria-hidden="true"` to background siblings
 * - Moves initial focus into the dialog (first focusable descendant or container)
 * - Traps `Tab` / `Shift+Tab` and handles `Escape`
 * - Releases background `inert` and restores trigger focus on close
 */
export function useDialogFocusGuard({
  open,
  containerRef,
  onEscape,
  shouldBypassKeyEvent,
}: UseDialogFocusGuardOptions): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const shouldBypassRef = useRef(shouldBypassKeyEvent);
  shouldBypassRef.current = shouldBypassKeyEvent;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const container = containerRef.current;
    if (!container) return;

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const releaseInert = acquireBackgroundInert(container);

    if (!container.contains(document.activeElement)) {
      const focusables = getFocusableElements(container);
      (focusables[0] ?? container).focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      handleDialogFocusTrapKeyDown(event, container, {
        onEscape: onEscapeRef.current,
        shouldBypassKeyEvent: shouldBypassRef.current,
      });
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      releaseInert();
      safeFocus(previousFocus);
    };
  }, [open, containerRef]);
}

/**
 * Pure roving-focus index resolver for tablists, radiogroups, and menus.
 * Returns -1 when the key is not a navigation key or count <= 0.
 */
export function resolveRovingIndex(
  currentIndex: number,
  key: string,
  count: number,
  orientation: 'horizontal' | 'vertical' = 'horizontal',
): number {
  if (count <= 0) return -1;
  const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
  const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
  const safeCurrent = currentIndex < 0 ? 0 : currentIndex;

  if (key === nextKey) return (safeCurrent + 1) % count;
  if (key === prevKey) return (safeCurrent - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

export interface MenuKeyDownOptions {
  onEscape?: () => void;
}

export function handleMenuKeyDown(
  event: KeyboardEvent,
  menu: HTMLElement,
  options?: MenuKeyDownOptions,
): boolean {
  if (event.defaultPrevented) return false;

  if (event.key === 'Escape' && options?.onEscape) {
    event.preventDefault();
    event.stopPropagation();
    options.onEscape();
    return true;
  }

  const items = getMenuItems(menu);
  if (items.length === 0) return false;

  const active = (menu.ownerDocument?.activeElement ?? (typeof document !== 'undefined' ? document.activeElement : null)) as HTMLElement | null;
  const currentIndex = active ? items.indexOf(active) : -1;

  if (currentIndex === -1) {
    if (event.key === 'ArrowDown' || event.key === 'Home') {
      event.preventDefault();
      items[0]!.focus({ preventScroll: true });
      return true;
    }
    if (event.key === 'ArrowUp' || event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]!.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  const nextIndex = resolveRovingIndex(currentIndex, event.key, items.length, 'vertical');
  if (nextIndex < 0) return false;

  event.preventDefault();
  items[nextIndex]!.focus({ preventScroll: true });
  return true;
}

export interface UseMenuKeyboardOptions {
  open: boolean;
  menuRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

/**
 * Keyboard navigation & focus management for `role="menu"` popovers (WCAG 2.2 SC 2.1.1):
 * - Transfers focus to `initialFocusRef` (e.g. search input) or active/first menu item on open
 * - Supports `ArrowDown`, `ArrowUp`, `Home`, and `End` across enabled menu items
 * - Handles `Escape` dismissal and restores focus to the trigger button
 */
export function useMenuKeyboard({
  open,
  menuRef,
  triggerRef,
  initialFocusRef,
  onClose,
}: UseMenuKeyboardOptions): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const capturedTrigger =
      triggerRef?.current ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);

    let rafId: number | null = null;
    const focusInitial = () => {
      const initial = initialFocusRef?.current;
      if (initial) {
        safeFocus(initial);
        return;
      }
      const menu = menuRef.current;
      if (!menu) return;
      if (menu.contains(document.activeElement)) return;
      const items = getMenuItems(menu);
      const checked = items.find((item) => item.getAttribute('aria-checked') === 'true');
      safeFocus(checked ?? items[0] ?? menu);
    };

    if (initialFocusRef?.current || menuRef.current) {
      focusInitial();
    } else if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(focusInitial);
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const menu = menuRef.current;
      if (!menu) return;
      const target = event.target instanceof Node ? event.target : null;
      const initialEl = initialFocusRef?.current ?? null;
      const inMenu = target !== null && menu.contains(target);
      const inInitial = target !== null && initialEl !== null && initialEl.contains(target);

      if (!inMenu && !inInitial) return;

      if (inInitial && !inMenu) {
        if (event.key === 'Escape' && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
          safeFocus(triggerRef?.current ?? capturedTrigger);
        }
        return;
      }

      handleMenuKeyDown(event, menu, {
        onEscape: () => {
          onCloseRef.current();
          safeFocus(triggerRef?.current ?? capturedTrigger);
        },
      });
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, menuRef, triggerRef, initialFocusRef]);
}

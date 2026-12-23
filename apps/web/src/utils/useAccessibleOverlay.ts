/**
 * Shared WCAG 2.2 combobox ARIA wiring and portaled popover focus management (`useAccessibleOverlay.ts`).
 * - `useComboboxAria`: deterministic listbox/option IDs and combobox ARIA attributes.
 * - `usePortaledPopoverFocus`: focus entry on open (waiting for layout readiness) and safe trigger
 *   focus restoration on close/unmount without stealing focus from newly focused modals or inputs.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useMemo, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export interface ComboboxAriaProps {
  readonly role: 'combobox';
  readonly 'aria-expanded': boolean;
  readonly 'aria-controls'?: string;
  readonly 'aria-autocomplete': 'list' | 'none' | 'inline' | 'both';
  readonly 'aria-haspopup': 'listbox' | 'menu' | 'tree' | 'grid' | 'dialog';
  readonly 'aria-activedescendant'?: string;
}

export interface UseComboboxAriaOptions {
  open: boolean;
  activeIndex: number;
  itemCount: number;
  listboxId?: string;
  getOptionId?: (index: number) => string;
  autocomplete?: 'list' | 'none' | 'inline' | 'both';
  hasPopup?: 'listbox' | 'menu' | 'tree' | 'grid' | 'dialog';
}

export interface ImeKeyEventLike {
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export function isImeComposingEvent(event: ImeKeyEventLike): boolean {
  const native = event.nativeEvent ?? event;
  return Boolean(native.isComposing || event.isComposing || event.key === 'Process' || native.keyCode === 229 || event.keyCode === 229);
}

export function buildComboboxAriaProps(options: {
  open: boolean;
  activeIndex: number;
  itemCount: number;
  listboxId: string;
  getOptionId: (index: number) => string;
  autocomplete?: 'list' | 'none' | 'inline' | 'both';
  hasPopup?: 'listbox' | 'menu' | 'tree' | 'grid' | 'dialog';
}): { activeDescendantId?: string; comboboxProps: ComboboxAriaProps } {
  const { open, activeIndex, itemCount, listboxId, getOptionId, autocomplete = 'list', hasPopup = 'listbox' } = options;
  const isOpen = open && itemCount > 0;
  const safeIndex = isOpen && activeIndex >= 0 ? (activeIndex < itemCount ? activeIndex : 0) : -1;
  const activeDescendantId = safeIndex >= 0 ? getOptionId(safeIndex) : undefined;
  return {
    activeDescendantId,
    comboboxProps: {
      role: 'combobox',
      'aria-expanded': isOpen,
      'aria-controls': isOpen ? listboxId : undefined,
      'aria-autocomplete': autocomplete,
      'aria-haspopup': hasPopup,
      'aria-activedescendant': activeDescendantId,
    },
  };
}

export function useComboboxAria(options: UseComboboxAriaOptions) {
  const autoId = useId();
  const listboxId = options.listboxId ?? `osmat-lb-${autoId}`;
  const customGetOptionId = options.getOptionId;
  const getOptionId = useCallback(
    (index: number) => (customGetOptionId ? customGetOptionId(index) : `${listboxId}-opt-${index}`),
    [customGetOptionId, listboxId],
  );
  return useMemo(() => ({
    listboxId,
    getOptionId,
    ...buildComboboxAriaProps({
      open: options.open,
      activeIndex: options.activeIndex,
      itemCount: options.itemCount,
      listboxId,
      getOptionId,
      autocomplete: options.autocomplete,
      hasPopup: options.hasPopup,
    }),
  }), [options.open, options.activeIndex, options.itemCount, listboxId, getOptionId, options.autocomplete, options.hasPopup]);
}

export function resolveListboxNavigationIndex(count: number, currentIndex: number, key: string): number | null {
  if (count <= 0) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
  if (key === 'ArrowUp') return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
  return null;
}

export function resolveFocusableTrigger(el: HTMLElement | null | undefined): HTMLElement | null {
  if (!el) return null;
  if (typeof el.matches === 'function' && el.matches(FOCUSABLE_SELECTOR)) return el;
  return typeof el.querySelector === 'function' ? el.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) : null;
}

export function shouldRestorePopoverFocus(activeElement: Element | null, panel: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  if (!activeElement || activeElement === document.body || activeElement === document.documentElement) return true;
  return Boolean(panel && typeof panel.contains === 'function' && panel.contains(activeElement));
}

function focusSafely(target: HTMLElement): void {
  try { target.focus({ preventScroll: true }); } catch { target.focus(); }
}

export function focusPopoverEntry(panel: HTMLElement | null, initialFocus?: () => HTMLElement | null): boolean {
  if (!panel || typeof document === 'undefined') return false;
  if (typeof panel.contains === 'function' && panel.contains(document.activeElement)) return false;
  const target = initialFocus?.() ?? panel;
  if (!target) return false;
  focusSafely(target);
  return true;
}

export function restorePopoverFocus(
  panel: HTMLElement | null,
  triggerEl: HTMLElement | null | undefined,
  fallbackTarget: HTMLElement | null,
): boolean {
  if (typeof document === 'undefined' || !shouldRestorePopoverFocus(document.activeElement, panel)) return false;
  const target = resolveFocusableTrigger(triggerEl) ?? fallbackTarget;
  if (!target || target.isConnected === false || (target as HTMLButtonElement).disabled) return false;
  focusSafely(target);
  return true;
}

export interface UsePortaledPopoverFocusOptions {
  open: boolean;
  ready?: boolean;
  panelRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
  initialFocus?: () => HTMLElement | null;
}

export function usePortaledPopoverFocus({ open, ready = true, panelRef, triggerRef, initialFocus }: UsePortaledPopoverFocusOptions): void {
  const restoreTargetRef = useRef<HTMLElement | null>(null);
  const lastPanelRef = useRef<HTMLElement | null>(null);
  const enteredFocusRef = useRef<boolean>(false);
  const initialFocusRef = useRef(initialFocus);
  initialFocusRef.current = initialFocus;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const active = document.activeElement;
    restoreTargetRef.current =
      resolveFocusableTrigger(triggerRef?.current) ??
      (active && active !== document.body && active !== document.documentElement ? (active as HTMLElement) : null);
    enteredFocusRef.current = false;
    return () => {
      enteredFocusRef.current = false;
      const panel = panelRef.current ?? lastPanelRef.current;
      lastPanelRef.current = null;
      restorePopoverFocus(panel, triggerRef?.current, restoreTargetRef.current);
    };
  }, [open, panelRef, triggerRef]);

  useEffect(() => {
    if (!open || !ready || enteredFocusRef.current || typeof document === 'undefined') return;
    const panel = panelRef.current;
    if (!panel) return;
    lastPanelRef.current = panel;
    enteredFocusRef.current = true;
    focusPopoverEntry(panel, initialFocusRef.current);
  }, [open, ready, panelRef]);
}

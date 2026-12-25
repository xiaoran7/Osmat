/**
 * Shared WCAG 2.2 overlay ARIA & keyboard focus helpers (`useAccessibleOverlay.ts`).
 * - `useComboboxAria`: deterministic listbox/option IDs and combobox ARIA attributes.
 * - `isImeComposingEvent`: guards CJK IME composition events (`isComposing`, `Process`, `keyCode === 229`).
 * - `handleRovingTabKeyDown`: horizontal `role="tablist"` keyboard navigation (`ArrowLeft`/`ArrowRight`/`Home`/`End`).
 * - `useMenuPopoverKeyboard`: `role="menu"` focus entry, arrow/Home/End navigation, and `Escape`/`Tab` focus restoration.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';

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

export interface RovingTabKeyEventLike extends ImeKeyEventLike {
  key: string;
  preventDefault: () => void;
  currentTarget: EventTarget | null;
}

export function handleRovingTabKeyDown<T extends string>(
  event: RovingTabKeyEventLike,
  values: readonly T[],
  currentValue: T,
  onSelect: (nextValue: T) => void,
): boolean {
  if (isImeComposingEvent(event) || values.length <= 1) return false;
  const idx = values.indexOf(currentValue);
  const baseIdx = idx >= 0 ? idx : 0;
  let nextIdx = -1;
  if (event.key === 'ArrowRight') nextIdx = (baseIdx + 1) % values.length;
  else if (event.key === 'ArrowLeft') nextIdx = (baseIdx - 1 + values.length) % values.length;
  else if (event.key === 'Home') nextIdx = 0;
  else if (event.key === 'End') nextIdx = values.length - 1;
  else return false;

  event.preventDefault();
  const nextValue = values[nextIdx]!;
  if (nextValue !== currentValue) onSelect(nextValue);

  const target = event.currentTarget as HTMLElement | null;
  const tablist = target?.getAttribute?.('role') === 'tablist'
    ? target
    : target?.closest?.('[role="tablist"]') ?? target;
  const tabs = tablist?.querySelectorAll?.<HTMLElement>('[role="tab"]:not([disabled])');
  tabs?.[nextIdx]?.focus?.({ preventScroll: true });
  return true;
}

export interface UseMenuPopoverKeyboardOptions {
  open: boolean;
  menuRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container?.querySelectorAll) return [];
  return Array.from(container.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'));
}

export function useMenuPopoverKeyboard({
  open,
  menuRef,
  triggerRef,
  onClose,
}: UseMenuPopoverKeyboardOptions): {
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  closeAndRestoreFocus: () => void;
} {
  const wasOpenRef = useRef(false);
  const restoreFocusRef = useRef(false);

  const restoreTriggerFocus = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger && trigger.isConnected !== false) {
      trigger.focus({ preventScroll: true });
    }
  }, [triggerRef]);

  const closeAndRestoreFocus = useCallback(() => {
    restoreFocusRef.current = true;
    restoreTriggerFocus();
    onClose();
  }, [onClose, restoreTriggerFocus]);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      restoreFocusRef.current = false;
      const items = getEnabledMenuItems(menuRef.current);
      (items[0] ?? menuRef.current)?.focus?.({ preventScroll: true });
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (active !== triggerRef.current) restoreTriggerFocus();
      }
    }
  }, [open, menuRef, triggerRef, restoreTriggerFocus]);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (isImeComposingEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      closeAndRestoreFocus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
      return;
    }
    const items = getEnabledMenuItems(menuRef.current);
    if (items.length === 0) return;
    event.preventDefault();
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const currentIdx = items.indexOf(active as HTMLElement);
    let nextIdx = 0;
    if (event.key === 'ArrowDown') nextIdx = currentIdx >= 0 ? (currentIdx + 1) % items.length : 0;
    else if (event.key === 'ArrowUp') nextIdx = currentIdx >= 0 ? (currentIdx - 1 + items.length) % items.length : items.length - 1;
    else if (event.key === 'End') nextIdx = items.length - 1;
    items[nextIdx]?.focus({ preventScroll: true });
  }, [closeAndRestoreFocus, menuRef]);

  return { onKeyDown, closeAndRestoreFocus };
}

/**
 * Shared WCAG 2.2 combobox ARIA wiring and IME composition guard (`useAccessibleOverlay.ts`).
 * - `useComboboxAria`: deterministic listbox/option IDs and combobox ARIA attributes.
 * - `isImeComposingEvent`: guards CJK IME composition events (`isComposing`, `Process`, `keyCode === 229`).
 * Author: Tanner
 */
import { useCallback, useId, useMemo } from 'react';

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

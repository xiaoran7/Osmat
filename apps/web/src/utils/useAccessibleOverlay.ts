/**
 * Shared WCAG 2.2 overlay ARIA & keyboard focus helpers (`useAccessibleOverlay.ts`).
 * - `useComboboxAria`: deterministic listbox/option IDs and combobox ARIA attributes.
 * - `isImeComposingEvent`: guards CJK IME composition events (`isComposing`, `Process`, `keyCode === 229`).
 * - `handleRovingTabKeyDown`: horizontal `role="tablist"` keyboard navigation (`ArrowLeft`/`ArrowRight`/`Home`/`End`).
 * - `resolveRovingTabIndex` & `handleRovingSelectionKeyDown`: roving `tabIndex` and keyboard navigation for `radiogroup` and `listbox` widgets.
 * - `useMenuPopoverKeyboard`: `role="menu"` focus entry, arrow/Home/End navigation, and `Escape`/`Tab` focus restoration.
 * - `useOverlayPanelFocus`: overlay panel focus capture/entry/restoration and modal dialog vs landmark ARIA attributes.
 * Author: Tanner
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';

export interface ComboboxAriaProps {
  readonly role: 'combobox';
  readonly 'aria-expanded': boolean;
  readonly 'aria-controls'?: string;
  readonly 'aria-autocomplete': 'list' | 'none' | 'inline' | 'both';
  readonly 'aria-haspopup': 'listbox' | 'menu' | 'tree' | 'grid' | 'dialog';
  readonly 'aria-activedescendant'?: string;
}

export interface ComboboxOptionProps {
  readonly id: string;
  readonly type: 'button';
  readonly role: 'option';
  readonly tabIndex: -1;
  readonly 'aria-selected': boolean;
  readonly onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}

export interface BuildComboboxOptionPropsOptions {
  id: string;
  selected: boolean;
  onMouseDown?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}

export interface GetComboboxOptionPropsOptions {
  selected: boolean;
  onMouseDown?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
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

export function buildComboboxOptionProps(options: BuildComboboxOptionPropsOptions): ComboboxOptionProps {
  const { id, selected, onMouseDown } = options;
  return {
    id,
    type: 'button',
    role: 'option',
    tabIndex: -1,
    'aria-selected': selected,
    onMouseDown: (event) => {
      event.preventDefault();
      onMouseDown?.(event);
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
  const getOptionProps = useCallback(
    (index: number, optionOptions: GetComboboxOptionPropsOptions): ComboboxOptionProps =>
      buildComboboxOptionProps({
        id: getOptionId(index),
        selected: optionOptions.selected,
        onMouseDown: optionOptions.onMouseDown,
      }),
    [getOptionId],
  );
  return useMemo(() => ({
    listboxId,
    getOptionId,
    getOptionProps,
    ...buildComboboxAriaProps({
      open: options.open,
      activeIndex: options.activeIndex,
      itemCount: options.itemCount,
      listboxId,
      getOptionId,
      autocomplete: options.autocomplete,
      hasPopup: options.hasPopup,
    }),
  }), [options.open, options.activeIndex, options.itemCount, listboxId, getOptionId, getOptionProps, options.autocomplete, options.hasPopup]);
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

export interface RovingOptionState {
  readonly active?: boolean;
  readonly disabled?: boolean;
}

export function resolveRovingTabIndex(
  items: readonly RovingOptionState[],
  index: number,
): 0 | -1 {
  const item = items[index];
  if (!item || item.disabled) return -1;
  const activeEnabledIdx = items.findIndex((entry) => !entry.disabled && Boolean(entry.active));
  if (activeEnabledIdx >= 0) return index === activeEnabledIdx ? 0 : -1;
  const firstEnabledIdx = items.findIndex((entry) => !entry.disabled);
  return index === firstEnabledIdx ? 0 : -1;
}

export type RovingSelectionMode = 'radiogroup' | 'listbox';

export interface RovingSelectionKeyEventLike extends ImeKeyEventLike {
  key: string;
  defaultPrevented?: boolean;
  preventDefault: () => void;
  currentTarget: EventTarget | null;
  target?: EventTarget | null;
}

export interface RovingSelectionOptions {
  mode: RovingSelectionMode;
  disabled?: boolean;
  onSelect?: (element: HTMLElement, enabledIndex: number) => void;
}

export function handleRovingSelectionKeyDown(
  event: RovingSelectionKeyEventLike,
  options: RovingSelectionOptions,
): boolean {
  if (options.disabled || event.defaultPrevented || isImeComposingEvent(event)) return false;
  const { key } = event;
  if (
    key !== 'ArrowRight' &&
    key !== 'ArrowDown' &&
    key !== 'ArrowLeft' &&
    key !== 'ArrowUp' &&
    key !== 'Home' &&
    key !== 'End'
  ) {
    return false;
  }

  const itemRole = options.mode === 'radiogroup' ? 'radio' : 'option';
  const target = event.currentTarget as HTMLElement | null;
  const container = target?.getAttribute?.('role') === options.mode
    ? target
    : target?.closest?.(`[role="${options.mode}"]`) ?? target;
  const rawItems = container?.querySelectorAll?.<HTMLElement>(`[role="${itemRole}"]:not([disabled])`);
  const items = rawItems
    ? Array.from(rawItems).filter((el) => !(el as HTMLButtonElement).disabled && el.getAttribute?.('aria-disabled') !== 'true')
    : [];
  if (items.length === 0) return false;

  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const eventTarget = event.target as HTMLElement | null;
  const matchedTarget = eventTarget
    ? (items.includes(eventTarget) ? eventTarget : eventTarget.closest?.(`[role="${itemRole}"]`) ?? null)
    : null;
  let currentIdx = matchedTarget ? items.indexOf(matchedTarget as HTMLElement) : -1;
  if (currentIdx < 0 && active) {
    currentIdx = items.indexOf(active as HTMLElement);
  }
  if (currentIdx < 0) {
    const stateAttr = options.mode === 'radiogroup' ? 'aria-checked' : 'aria-selected';
    currentIdx = items.findIndex((el) => el.getAttribute?.(stateAttr) === 'true');
  }

  let nextIdx = 0;
  if (key === 'ArrowRight' || key === 'ArrowDown') {
    nextIdx = currentIdx >= 0 ? (currentIdx + 1) % items.length : 0;
  } else if (key === 'ArrowLeft' || key === 'ArrowUp') {
    nextIdx = currentIdx >= 0 ? (currentIdx - 1 + items.length) % items.length : items.length - 1;
  } else if (key === 'End') {
    nextIdx = items.length - 1;
  }

  event.preventDefault();
  const nextEl = items[nextIdx]!;
  nextEl.focus?.();
  if (options.mode === 'radiogroup' && (nextIdx !== currentIdx || nextEl.getAttribute?.('aria-checked') !== 'true')) {
    if (options.onSelect) options.onSelect(nextEl, nextIdx);
    else nextEl.click?.();
  }
  return true;
}

export type MenuAccessibleName =
  | { ariaLabel: string; ariaLabelledBy?: string }
  | { ariaLabel?: string; ariaLabelledBy: string };

export interface MenuContainerProps {
  readonly role: 'menu';
  readonly tabIndex: -1;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

export type BuildMenuContainerPropsOptions = MenuAccessibleName & {
  onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void;
};

export type UseMenuPopoverKeyboardOptions = MenuAccessibleName & {
  open: boolean;
  menuRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onStepBack?: () => boolean;
  onOpenSubmenu?: (item: HTMLElement) => boolean;
};

const MENU_ITEM_SELECTOR =
  '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])';

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container?.querySelectorAll) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR));
}

export function handleMenuNavigationKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  container: HTMLElement | null = event.currentTarget,
): boolean {
  if (event.defaultPrevented || isImeComposingEvent(event)) return false;
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
    return false;
  }
  const items = getEnabledMenuItems(container);
  if (items.length === 0) return false;
  event.preventDefault();
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  let currentIdx = items.indexOf(active as HTMLElement);
  if (currentIdx < 0 && event.target) {
    currentIdx = items.indexOf(event.target as HTMLElement);
  }
  let nextIdx = 0;
  if (event.key === 'ArrowDown') nextIdx = currentIdx >= 0 ? (currentIdx + 1) % items.length : 0;
  else if (event.key === 'ArrowUp') nextIdx = currentIdx >= 0 ? (currentIdx - 1 + items.length) % items.length : items.length - 1;
  else if (event.key === 'End') nextIdx = items.length - 1;
  items[nextIdx]?.focus({ preventScroll: true });
  items[nextIdx]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  return true;
}

export function buildMenuContainerProps(options: BuildMenuContainerPropsOptions): MenuContainerProps {
  const { ariaLabel, ariaLabelledBy, onKeyDown } = options;
  return {
    role: 'menu',
    tabIndex: -1,
    ...(ariaLabel !== undefined ? { 'aria-label': ariaLabel } : {}),
    ...(ariaLabelledBy !== undefined ? { 'aria-labelledby': ariaLabelledBy } : {}),
    onKeyDown: onKeyDown ?? ((event) => { handleMenuNavigationKeyDown(event); }),
  };
}

export function useMenuPopoverKeyboard({
  open,
  menuRef,
  triggerRef,
  onClose,
  onStepBack,
  onOpenSubmenu,
  ariaLabel,
  ariaLabelledBy,
}: UseMenuPopoverKeyboardOptions): {
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  closeAndRestoreFocus: () => void;
  menuProps: MenuContainerProps;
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
      if (onStepBack?.()) return;
      closeAndRestoreFocus();
      return;
    }
    if (event.key === 'ArrowLeft') {
      if (onStepBack?.()) event.preventDefault();
      return;
    }
    if (event.key === 'ArrowRight') {
      if (onOpenSubmenu) {
        const items = getEnabledMenuItems(menuRef.current);
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const item = (active && items.includes(active as HTMLElement)
          ? active
          : (event.target && items.includes(event.target as HTMLElement) ? event.target : null)) as HTMLElement | null;
        if (item?.getAttribute?.('aria-haspopup') === 'menu' && onOpenSubmenu(item)) {
          event.preventDefault();
        }
      }
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      closeAndRestoreFocus();
      return;
    }
    handleMenuNavigationKeyDown(event, menuRef.current);
  }, [closeAndRestoreFocus, menuRef, onOpenSubmenu, onStepBack]);

  const menuProps = useMemo(
    () => buildMenuContainerProps(
      ariaLabel !== undefined
        ? { ariaLabel, ariaLabelledBy, onKeyDown }
        : { ariaLabelledBy: ariaLabelledBy!, onKeyDown },
    ),
    [ariaLabel, ariaLabelledBy, onKeyDown],
  );

  return { onKeyDown, closeAndRestoreFocus, menuProps };
}

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

export interface UseOverlayPanelFocusOptions {
  open: boolean;
  isOverlay: boolean;
  isModal?: boolean;
  focusOnOpen: boolean;
  panelRef: RefObject<HTMLElement | null>;
  tabKey?: string;
  ariaLabelledBy?: string;
  fallbackTriggerSelector?: string;
}

export interface OverlayPanelAriaProps {
  readonly role?: 'dialog';
  readonly 'aria-modal'?: true;
  readonly 'aria-labelledby'?: string;
  readonly tabIndex: -1;
}

function isFocusableRestoreTarget(el: HTMLElement | null): el is HTMLElement {
  return Boolean(
    el &&
    el.isConnected !== false &&
    !(el as HTMLButtonElement).disabled &&
    el.getAttribute?.('aria-disabled') !== 'true' &&
    !el.closest?.('[inert]'),
  );
}

function hasValidExternalFocus(panel: HTMLElement, prevPanel: HTMLElement | null): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body || active === document.documentElement) return false;
  if (active.isConnected === false) return false;
  if (panel.contains(active) || prevPanel?.contains(active)) return false;
  if (active.closest?.('[inert]')) return false;
  return true;
}

export function useOverlayPanelFocus({
  open,
  isOverlay,
  isModal,
  focusOnOpen,
  panelRef,
  tabKey,
  ariaLabelledBy,
  fallbackTriggerSelector,
}: UseOverlayPanelFocusOptions): { panelProps: OverlayPanelAriaProps } {
  const activeFocus = open && focusOnOpen;
  const modal = isOverlay && (isModal ?? true);
  const triggerRef = useRef<HTMLElement | null>(null);
  const activePanelRef = useRef<HTMLElement | null>(null);
  const wasModalRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const panel = panelRef.current;
    if (!activeFocus || !panel) {
      triggerRef.current = null;
      return;
    }
    const active = document.activeElement;
    const externalActive =
      active &&
      active !== document.body &&
      active !== document.documentElement &&
      typeof (active as HTMLElement).focus === 'function' &&
      !panel.contains(active as Node)
        ? (active as HTMLElement)
        : null;
    triggerRef.current =
      externalActive ?? (fallbackTriggerSelector ? document.querySelector<HTMLElement>(fallbackTriggerSelector) : null);

    return () => {
      const trigger = triggerRef.current;
      const currentPanel = panelRef.current ?? activePanelRef.current ?? panel;
      triggerRef.current = null;
      if (typeof document === 'undefined' || !trigger || !currentPanel.contains(document.activeElement)) return;
      const restore = () => {
        if (typeof document === 'undefined') return;
        const current = document.activeElement;
        if ((current !== document.body && current !== null) || currentPanel.isConnected || panelRef.current?.isConnected) return;
        const mobileSidebarFallback =
          trigger.closest?.('[inert]') && trigger.closest?.('#osmat-remote-sidebar')
            ? document.querySelector<HTMLElement>('.mobile-menu-btn')
            : null;
        const fallback = fallbackTriggerSelector ? document.querySelector<HTMLElement>(fallbackTriggerSelector) : null;
        const target = isFocusableRestoreTarget(mobileSidebarFallback)
          ? mobileSidebarFallback
          : isFocusableRestoreTarget(trigger)
            ? trigger
            : isFocusableRestoreTarget(fallback)
              ? fallback
              : null;
        target?.focus?.({ preventScroll: true });
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
      else restore();
    };
  }, [activeFocus, panelRef, fallbackTriggerSelector]);

  useIsomorphicLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    if (!activeFocus) {
      activePanelRef.current = null;
      wasModalRef.current = false;
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;
    const prevPanel = activePanelRef.current;
    const prevModal = wasModalRef.current;
    activePanelRef.current = panel;
    wasModalRef.current = modal;

    const panelReplaced = Boolean(prevPanel && prevPanel !== panel);
    const enteredModal = Boolean(prevPanel && !prevModal && modal);
    if (!panelReplaced && !enteredModal) return;
    if (panel.contains(document.activeElement as Node | null)) return;

    if (modal || !hasValidExternalFocus(panel, prevPanel)) {
      panel.focus?.({ preventScroll: true });
    }
  });

  useEffect(() => {
    const panel = panelRef.current;
    if (!activeFocus || !panel) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active && active !== panel && panel.contains(active as Node)) return;
    panel.focus?.({ preventScroll: true });
  }, [activeFocus, tabKey, panelRef]);

  const panelProps = useMemo<OverlayPanelAriaProps>(
    () => ({
      tabIndex: -1,
      ...(isOverlay ? { role: 'dialog' as const } : {}),
      ...(modal ? { 'aria-modal': true as const } : {}),
      ...(ariaLabelledBy !== undefined ? { 'aria-labelledby': ariaLabelledBy } : {}),
    }),
    [isOverlay, modal, ariaLabelledBy],
  );

  return { panelProps };
}

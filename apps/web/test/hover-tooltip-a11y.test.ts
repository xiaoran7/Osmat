/**
 * Osmat — Behavioral WCAG 2.2 SC 1.4.13 tests for `HoverTooltip`, `HelpTip`,
 * `ContextUsageButton`, and `ComposerEffortOptions` (`.ah-effort-infinity`).
 * Verifies Dismissible (capture-phase Escape + IME guard + parent overlay preservation),
 * Hoverable (pointer transfer across close grace window), Persistent (no auto-hide),
 * touch-pointer guards, click toggle, outside pointerdown, and Android back dismissal.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectEntry = {
  deps: readonly unknown[] | undefined;
  effect: () => void | (() => void);
  cleanup: (() => void) | void;
};

interface HarnessState {
  hookIndex: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: readonly unknown[] | undefined }>;
  memos: Array<{ value: unknown; deps: readonly unknown[] | undefined }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: number[];
}

const harness: HarnessState = {
  hookIndex: 0,
  states: [],
  refs: [],
  callbacks: [],
  memos: [],
  effects: [],
  pendingEffects: [],
};

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHarness() {
  for (const entry of harness.effects) {
    if (entry && typeof entry.cleanup === 'function') entry.cleanup();
  }
  harness.hookIndex = 0;
  harness.states = [];
  harness.refs = [];
  harness.callbacks = [];
  harness.memos = [];
  harness.effects = [];
  harness.pendingEffects = [];
}

function flushEffects() {
  const queue = harness.pendingEffects.splice(0);
  for (const idx of queue) {
    const entry = harness.effects[idx];
    if (!entry) continue;
    if (typeof entry.cleanup === 'function') entry.cleanup();
    entry.cleanup = entry.effect();
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = harness.hookIndex++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = harness.states[idx] as T;
        harness.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [harness.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = harness.hookIndex++;
      if (!(idx in harness.refs)) {
        harness.refs[idx] = { current: initial };
      }
      return harness.refs[idx] as { current: T };
    },
    useCallback: <T extends Function>(fn: T, deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.callbacks[idx] = { fn, deps };
      }
      return harness.callbacks[idx]!.fn as T;
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.memos[idx] = { value: factory(), deps };
      }
      return harness.memos[idx]!.value as T;
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.effects[idx] = { deps, effect, cleanup: prev?.cleanup };
        harness.pendingEffects.push(idx);
      }
    },
    useLayoutEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.effects[idx] = { deps, effect, cleanup: prev?.cleanup };
        harness.pendingEffects.push(idx);
      }
    },
    useId: () => {
      const idx = harness.hookIndex++;
      return `test-id-${idx}`;
    },
  };
});

import { ContextUsageButton } from '../src/components/ComposerContextRing';
import { ComposerEffortOptions } from '../src/components/ComposerEffortOptions';
import { HoverTooltip, useHoverTooltip } from '../src/components/HoverTooltip';
import { HelpTip, consumeTopOverlayBack, registerOverlayBackHandler } from '../src/components/Primitives';

interface WindowListener {
  type: string;
  capture: boolean;
  fn: (event: KeyboardEvent) => void;
}

function installFakeWindow() {
  const listeners: WindowListener[] = [];
  const fakeWindow = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, fn: (event: KeyboardEvent) => void, capture = false) => {
      listeners.push({ type, capture: Boolean(capture), fn });
    },
    removeEventListener: (type: string, fn: (event: KeyboardEvent) => void, capture = false) => {
      const idx = listeners.findIndex(
        (item) => item.type === type && item.fn === fn && item.capture === Boolean(capture),
      );
      if (idx !== -1) listeners.splice(idx, 1);
    },
    matchMedia: () => ({ matches: false }),
    innerWidth: 1440,
    innerHeight: 900,
  };
  vi.stubGlobal('window', fakeWindow);

  const dispatchKeyDown = (init: Partial<KeyboardEvent> & { key: string }) => {
    let defaultPrevented = false;
    let propagationStopped = false;
    const event = {
      key: init.key,
      isComposing: init.isComposing ?? false,
      keyCode: init.keyCode ?? 0,
      get defaultPrevented() {
        return defaultPrevented;
      },
      preventDefault: () => {
        defaultPrevented = true;
      },
      stopPropagation: () => {
        propagationStopped = true;
      },
    } as unknown as KeyboardEvent;

    for (const listener of [...listeners]) {
      if (listener.type === 'keydown' && listener.capture) {
        listener.fn(event);
      }
    }
    if (!propagationStopped) {
      for (const listener of [...listeners]) {
        if (listener.type === 'keydown' && !listener.capture) {
          listener.fn(event);
        }
      }
    }
    return { defaultPrevented, propagationStopped };
  };

  return { listeners, dispatchKeyDown };
}

function renderWithHooks<T>(fn: () => T): T {
  harness.hookIndex = 0;
  const result = fn();
  flushEffects();
  return result;
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    return findElement(rendered, predicate);
  }
  if (el.props && predicate(el)) return el;
  const portalChildren = (el as unknown as { children?: ReactNode }).children;
  return findElement(el.props?.children as ReactNode, predicate) ?? findElement(portalChildren, predicate);
}

const mouseEvent = { pointerType: 'mouse' } as never;
const touchEvent = { pointerType: 'touch' } as never;
const focusVisibleEvent = { currentTarget: { matches: (sel: string) => sel === ':focus-visible' } } as never;
const focusMouseEvent = { currentTarget: { matches: () => false } } as never;

describe('WCAG 2.2 SC 1.4.13 composer hover tooltip primitive', () => {
  let dispatchKeyDown: ReturnType<typeof installFakeWindow>['dispatchKeyDown'];

  beforeEach(() => {
    vi.useFakeTimers();
    resetHarness();
    ({ dispatchKeyDown } = installFakeWindow());
  });

  afterEach(() => {
    resetHarness();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps tooltip hoverable across the 200ms close grace window, persistent while hovered, and ignores touch pointers', () => {
    let tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(false);

    // Touch pointer hover is ignored
    tip.triggerProps.onPointerEnter(touchEvent);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(false);

    // Mouse hover opens immediately
    tip.triggerProps.onPointerEnter(mouseEvent);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(true);

    // Leaving trigger starts 200ms close grace timer; still open at 150ms
    tip.triggerProps.onPointerLeave(mouseEvent);
    vi.advanceTimersByTime(150);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(true);

    // Moving pointer onto tooltip cancels close timer and stays persistent indefinitely
    tip.tooltipProps.onPointerEnter(mouseEvent);
    vi.advanceTimersByTime(10_000);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(true);

    // Leaving tooltip closes after 200ms
    tip.tooltipProps.onPointerLeave(mouseEvent);
    vi.advanceTimersByTime(199);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(true);
    vi.advanceTimersByTime(1);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(false);
  });

  it('dismisses on capture-phase Escape without closing parent overlays, ignores IME, and suppresses reopen until hover/focus cycle', () => {
    const parentClose = vi.fn();
    const unregisterParent = registerOverlayBackHandler(parentClose);
    const parentBubbleListener = vi.fn((event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
        consumeTopOverlayBack();
      }
    });
    window.addEventListener('keydown', parentBubbleListener);

    try {
      let tip = renderWithHooks(() => useHoverTooltip());
      tip.triggerProps.onFocus(focusMouseEvent);
      tip = renderWithHooks(() => useHoverTooltip());
      expect(tip.open).toBe(false);

      // Keyboard :focus-visible opens tooltip
      tip.triggerProps.onFocus(focusVisibleEvent);
      tip = renderWithHooks(() => useHoverTooltip());
      expect(tip.open).toBe(true);

      // IME composing Escape must be ignored
      dispatchKeyDown({ key: 'Escape', isComposing: true });
      dispatchKeyDown({ key: 'Escape', keyCode: 229 });
      tip = renderWithHooks(() => useHoverTooltip());
      expect(tip.open).toBe(true);
      expect(parentClose).not.toHaveBeenCalled();

      // Real Escape closes only the tooltip and stops propagation to parent dialog
      parentBubbleListener.mockClear();
      const firstEsc = dispatchKeyDown({ key: 'Escape' });
      expect(firstEsc.defaultPrevented).toBe(true);
      expect(firstEsc.propagationStopped).toBe(true);
      tip = renderWithHooks(() => useHoverTooltip());
      expect(tip.open).toBe(false);
      expect(parentClose).not.toHaveBeenCalled();
      expect(parentBubbleListener).not.toHaveBeenCalled();

      // Suppressed on same focus cycle until blur
      tip.triggerProps.onPointerEnter(mouseEvent);
      tip = renderWithHooks(() => useHoverTooltip());
      expect(tip.open).toBe(false);

      // Second Escape propagates normally and closes the parent dialog
      dispatchKeyDown({ key: 'Escape' });
      expect(parentClose).toHaveBeenCalledTimes(1);

      // After leaving/blurring, hovering re-opens normally
      tip.triggerProps.onPointerLeave(mouseEvent);
      tip.triggerProps.onBlur();
      tip = renderWithHooks(() => useHoverTooltip());
      tip.triggerProps.onPointerEnter(mouseEvent);
      tip = renderWithHooks(() => useHoverTooltip());
      expect(tip.open).toBe(true);
    } finally {
      window.removeEventListener('keydown', parentBubbleListener);
      unregisterParent();
    }
  });

  it('ContextUsageButton renders hoverable role="tooltip", dismisses on Escape, and closes immediately on dialog open or click', () => {
    const onToggle = vi.fn();
    const renderBtn = (open: boolean) =>
      renderWithHooks(() =>
        ContextUsageButton({
          open,
          onToggle,
          isEn: true,
          isMobile: false,
          card: { current: null },
          value: '42k / 200k',
          pct: 21,
          footnote: 'Estimated',
          children: null,
        }),
      );

    let tree = renderBtn(false);
    const trigger = findElement(tree, (el) => el.type === 'button' && el.props.className === 'ctx-ring-btn')!;
    expect(trigger.props['aria-label']).toContain('42k / 200k');
    expect(trigger.props['aria-describedby']).toBeUndefined();
    expect(findElement(tree, (el) => el.props.role === 'tooltip')).toBeNull();

    // Hover opens .ctx-ring-hover-tip with role="tooltip"
    (trigger.props.onPointerEnter as (e: unknown) => void)(mouseEvent);
    tree = renderBtn(false);
    const tipEl = findElement(tree, (el) => el.props.role === 'tooltip');
    expect(tipEl).not.toBeNull();
    expect(tipEl!.props.className).toContain('ctx-ring-hover-tip');

    // Moving pointer onto tooltip keeps it open past 200ms
    (trigger.props.onPointerLeave as (e: unknown) => void)(mouseEvent);
    (tipEl!.props.onPointerEnter as (e: unknown) => void)(mouseEvent);
    vi.advanceTimersByTime(1000);
    tree = renderBtn(false);
    expect(findElement(tree, (el) => el.props.role === 'tooltip')).not.toBeNull();

    // Clicking button immediately closes tooltip and invokes onToggle
    const trigger2 = findElement(tree, (el) => el.type === 'button' && el.props.className === 'ctx-ring-btn')!;
    (trigger2.props.onClick as () => void)();
    expect(onToggle).toHaveBeenCalledTimes(1);
    tree = renderBtn(true);
    expect(findElement(tree, (el) => el.props.role === 'tooltip')).toBeNull();

    // Hovering while dialog is open does not show tooltip
    const triggerOpen = findElement(tree, (el) => el.type === 'button' && el.props.className === 'ctx-ring-btn')!;
    (triggerOpen.props.onPointerEnter as (e: unknown) => void)(mouseEvent);
    tree = renderBtn(true);
    expect(findElement(tree, (el) => el.props.role === 'tooltip')).toBeNull();
  });

  it('ContextUsageButton wires triggerRef and panelRef for keyboard open, popover focus entry, and focus restore on close while preserving useHoverTooltip', () => {
    const body = { tagName: 'BODY', nodeType: 1 } as unknown as HTMLElement;
    const docEl = { tagName: 'HTML', style: { zoom: '' } } as unknown as HTMLElement;
    const fakeDoc: {
      body: HTMLElement;
      documentElement: HTMLElement;
      activeElement: Element | null;
      addEventListener: () => void;
      removeEventListener: () => void;
    } = {
      body,
      documentElement: docEl,
      activeElement: body,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('document', fakeDoc);
    const triggerNode = {
      tagName: 'BUTTON',
      isConnected: true,
      disabled: false,
      matches: (sel: string) => sel.includes('button') || sel === ':focus-visible',
      focus: vi.fn(() => { fakeDoc.activeElement = triggerNode as unknown as Element; }),
    } as unknown as HTMLButtonElement;
    const panelNode = {
      hasAttribute: (name: string) => name === 'tabindex',
      querySelectorAll: () => [],
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      contains: (node: Node | null) => node === (panelNode as unknown as Node),
      focus: vi.fn(() => { fakeDoc.activeElement = panelNode as unknown as Element; }),
    } as unknown as HTMLDivElement;
    const cardRef = {
      current: {
        closest: () => null,
        getBoundingClientRect: () => ({ left: 100, right: 620, top: 700, bottom: 760, width: 520, height: 60 }),
      } as unknown as HTMLElement,
    };

    const onToggle = vi.fn();
    const renderBtn = (open: boolean) =>
      renderWithHooks(() => {
        const tree = ContextUsageButton({
          open,
          onToggle,
          isEn: true,
          isMobile: false,
          card: cardRef,
          value: '42k / 200k',
          pct: 21,
          footnote: 'Estimated',
          children: null,
        });
        const trigger = findElement(tree, (el) => el.type === 'button' && el.props.className === 'ctx-ring-btn');
        const refObj = trigger?.props.ref as { current: HTMLButtonElement | null } | undefined;
        if (refObj && !refObj.current) refObj.current = triggerNode;
        const portal = findElement(tree, (el) => el.props['data-composer-popover'] === 'context');
        const panelRefObj = portal?.props.ref as { current: HTMLDivElement | null } | undefined;
        if (panelRefObj) panelRefObj.current = open ? panelNode : null;
        return tree;
      });

    // 1. Keyboard focus on trigger opens tooltip; Escape dismisses tooltip cleanly
    let tree = renderBtn(false);
    const trigger = findElement(tree, (el) => el.type === 'button' && el.props.className === 'ctx-ring-btn')!;
    fakeDoc.activeElement = triggerNode as unknown as Element;
    (trigger.props.onFocus as (e: unknown) => void)(focusVisibleEvent);
    tree = renderBtn(false);
    expect(findElement(tree, (el) => el.props.role === 'tooltip')).not.toBeNull();
    dispatchKeyDown({ key: 'Escape' });
    tree = renderBtn(false);
    expect(findElement(tree, (el) => el.props.role === 'tooltip')).toBeNull();

    // 2. Keyboard open (click) closes tooltip and moves focus into portaled dialog once positioned
    (trigger.props.onClick as () => void)();
    expect(onToggle).toHaveBeenCalledTimes(1);
    tree = renderBtn(true);
    // Second render applies computed popover style from useLayoutEffect so ready=true
    tree = renderBtn(true);
    expect(findElement(tree, (el) => el.props.role === 'tooltip')).toBeNull();
    expect(panelNode.focus).toHaveBeenCalledTimes(1);
    expect(fakeDoc.activeElement).toBe(panelNode);

    // 3. Closing dialog (e.g. via Escape) restores focus to trigger button
    renderBtn(false);
    expect(triggerNode.focus).toHaveBeenCalledTimes(1);
    expect(fakeDoc.activeElement).toBe(triggerNode);
  });

  it('ComposerEffortOptions renders real role="tooltip" for .ah-effort-infinity and Escape preserves parent effort dialog', () => {
    const parentDialogClose = vi.fn();
    const unregisterDialog = registerOverlayBackHandler(parentDialogClose);
    const parentEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) consumeTopOverlayBack();
    };
    window.addEventListener('keydown', parentEscape);

    const renderOptions = () =>
      renderWithHooks(() =>
        ComposerEffortOptions({
          value: 'high',
          supported: ['low', 'high', 'persistent'],
          isEn: true,
          modelLabel: 'GPT-5.4',
          onOpenModel: () => {},
          onSelect: () => {},
        }),
      );

    try {
      let tree = renderOptions();
      const btn = findElement(tree, (el) => el.type === 'button' && el.props.className === 'ah-effort-infinity')!;
      expect(btn.props['aria-label']).toBe('Persistent');
      expect(btn.props['aria-describedby']).toBeUndefined();
      expect(findElement(tree, (el) => el.props.role === 'tooltip')).toBeNull();

      // Hover opens real role="tooltip" sibling element
      (btn.props.onPointerEnter as (e: unknown) => void)(mouseEvent);
      tree = renderOptions();
      const tipEl = findElement(tree, (el) => el.props.role === 'tooltip');
      expect(tipEl).not.toBeNull();
      expect(tipEl!.props.className).toBe('ah-effort-infinity-tip');
      expect(tipEl!.props.children).toBe('Persistent');

      // Moving pointer from button onto tooltip keeps it visible
      (btn.props.onPointerLeave as (e: unknown) => void)(mouseEvent);
      (tipEl!.props.onPointerEnter as (e: unknown) => void)(mouseEvent);
      vi.advanceTimersByTime(2000);
      tree = renderOptions();
      expect(findElement(tree, (el) => el.props.role === 'tooltip')).not.toBeNull();

      // Escape closes ONLY the tooltip and keeps the parent effort dialog open
      dispatchKeyDown({ key: 'Escape' });
      tree = renderOptions();
      expect(findElement(tree, (el) => el.props.role === 'tooltip')).toBeNull();
      expect(parentDialogClose).not.toHaveBeenCalled();

      // Second Escape closes the parent effort dialog
      dispatchKeyDown({ key: 'Escape' });
      expect(parentDialogClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', parentEscape);
      unregisterDialog();
    }
  });

  it('HoverTooltip returns null when closed and renders role="tooltip" when open', () => {
    expect(HoverTooltip({ open: false, tooltipProps: { role: 'tooltip', onPointerEnter: () => {}, onPointerLeave: () => {} }, className: 'demo', children: 'Tip' })).toBeNull();
    const el = HoverTooltip({ open: true, tooltipProps: { role: 'tooltip', onPointerEnter: () => {}, onPointerLeave: () => {} }, className: 'demo', children: 'Tip' });
    expect(el?.props.role).toBe('tooltip');
    expect(el?.props.className).toBe('demo');
    expect(el?.props.children).toBe('Tip');
  });

  it('useHoverTooltip.toggle clears Escape reopen suppression and respects disabled', () => {
    let tip = renderWithHooks(() => useHoverTooltip());
    tip.triggerProps.onPointerEnter(mouseEvent);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(true);

    // Escape dismisses and suppresses hover reopen
    dispatchKeyDown({ key: 'Escape' });
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(false);
    tip.triggerProps.onPointerEnter(mouseEvent);
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(false);

    // Explicit toggle clears suppression and reopens immediately, then closes on second toggle
    tip.toggle();
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(true);
    tip.toggle();
    tip = renderWithHooks(() => useHoverTooltip());
    expect(tip.open).toBe(false);

    // Disabled tooltip ignores toggle
    let disabledTip = renderWithHooks(() => useHoverTooltip({ disabled: true }));
    disabledTip.toggle();
    disabledTip = renderWithHooks(() => useHoverTooltip({ disabled: true }));
    expect(disabledTip.open).toBe(false);
  });

  it('HelpTip satisfies WCAG 2.2 SC 1.4.13 (hoverable, persistent, capture-phase Escape, IME guard, reopen suppression)', () => {
    const parentClose = vi.fn();
    const unregisterParent = registerOverlayBackHandler(parentClose);
    const parentEscape = vi.fn((event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
        consumeTopOverlayBack();
      }
    });
    window.addEventListener('keydown', parentEscape);

    const renderHelpTip = () =>
      renderWithHooks(() => HelpTip({ label: 'Shizuku 说明', content: '帮助详情' }));

    try {
      let tree = renderHelpTip();
      const trigger = () => findElement(tree, (el) => el.type === 'button' && el.props.className === 'helptip-trigger')!;
      const popover = () => findElement(tree, (el) => el.props.className === 'helptip-popover');

      expect(trigger().props['aria-label']).toBe('Shizuku 说明');
      expect(trigger().props['aria-expanded']).toBe(false);
      expect(trigger().props['aria-describedby']).toBeUndefined();
      expect(popover()).toBeNull();

      // Mouse hover opens after 150ms delay and links via aria-describedby + role="tooltip"
      (trigger().props.onPointerEnter as (e: unknown) => void)(mouseEvent);
      vi.advanceTimersByTime(149);
      tree = renderHelpTip();
      expect(popover()).toBeNull();
      vi.advanceTimersByTime(1);
      tree = renderHelpTip();
      const pop = popover()!;
      expect(pop).not.toBeNull();
      expect(pop.props.role).toBe('tooltip');
      expect(trigger().props['aria-expanded']).toBe(true);
      expect(trigger().props['aria-describedby']).toBe(pop.props.id);

      // Moving pointer from trigger onto .helptip-popover within 220ms keeps it persistent
      (trigger().props.onPointerLeave as (e: unknown) => void)(mouseEvent);
      vi.advanceTimersByTime(180);
      (pop.props.onPointerEnter as (e: unknown) => void)(mouseEvent);
      vi.advanceTimersByTime(5_000);
      tree = renderHelpTip();
      expect(popover()).not.toBeNull();

      // Leaving popover closes after 220ms
      (popover()!.props.onPointerLeave as (e: unknown) => void)(mouseEvent);
      vi.advanceTimersByTime(220);
      tree = renderHelpTip();
      expect(popover()).toBeNull();

      // Keyboard :focus-visible opens immediately; mouse focus is ignored
      (trigger().props.onFocus as (e: unknown) => void)(focusMouseEvent);
      tree = renderHelpTip();
      expect(popover()).toBeNull();
      (trigger().props.onFocus as (e: unknown) => void)(focusVisibleEvent);
      tree = renderHelpTip();
      expect(popover()).not.toBeNull();

      // IME composing Escape does not dismiss HelpTip
      dispatchKeyDown({ key: 'Escape', isComposing: true });
      dispatchKeyDown({ key: 'Escape', keyCode: 229 });
      tree = renderHelpTip();
      expect(popover()).not.toBeNull();

      // Capture-phase Escape closes HelpTip, stops propagation, preserves parent overlay, and suppresses reopen
      parentEscape.mockClear();
      const esc = dispatchKeyDown({ key: 'Escape' });
      expect(esc.defaultPrevented).toBe(true);
      expect(esc.propagationStopped).toBe(true);
      tree = renderHelpTip();
      expect(popover()).toBeNull();
      expect(parentClose).not.toHaveBeenCalled();
      expect(parentEscape).not.toHaveBeenCalled();

      // Hover while still focused stays suppressed until focus + hover leave
      (trigger().props.onPointerEnter as (e: unknown) => void)(mouseEvent);
      vi.advanceTimersByTime(200);
      tree = renderHelpTip();
      expect(popover()).toBeNull();

      // Explicit click toggle reopens even while suppressed
      const stopPropagation = vi.fn();
      (trigger().props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation });
      expect(stopPropagation).toHaveBeenCalledTimes(1);
      tree = renderHelpTip();
      expect(popover()).not.toBeNull();

      // Second Escape after HelpTip closes propagates to parent overlay
      dispatchKeyDown({ key: 'Escape' });
      tree = renderHelpTip();
      expect(popover()).toBeNull();
      dispatchKeyDown({ key: 'Escape' });
      expect(parentClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', parentEscape);
      unregisterParent();
    }
  });

  it('HelpTip supports touch click toggle, outside pointerdown dismissal, and Android back dismissal', () => {
    class FakeNode {}
    const insideNode = new FakeNode();
    const outsideNode = new FakeNode();
    const docListeners: Array<{ type: string; fn: (e: PointerEvent) => void }> = [];
    vi.stubGlobal('Node', FakeNode);
    vi.stubGlobal('document', {
      addEventListener: (type: string, fn: (e: PointerEvent) => void) => docListeners.push({ type, fn }),
      removeEventListener: (type: string, fn: (e: PointerEvent) => void) => {
        const idx = docListeners.findIndex((item) => item.type === type && item.fn === fn);
        if (idx !== -1) docListeners.splice(idx, 1);
      },
    });
    const dispatchPointerDown = (target: FakeNode) => {
      for (const listener of [...docListeners]) {
        if (listener.type === 'pointerdown') listener.fn({ target } as unknown as PointerEvent);
      }
    };
    const wrapNode = { contains: (node: unknown) => node === insideNode };
    const renderHelpTip = () =>
      renderWithHooks(() => {
        const tree = HelpTip({ label: '说明', content: '移动端说明' });
        const wrapRef = tree.props.ref as { current: unknown } | undefined;
        if (wrapRef) wrapRef.current = wrapNode;
        return tree;
      });

    let tree = renderHelpTip();
    const trigger = () => findElement(tree, (el) => el.type === 'button' && el.props.className === 'helptip-trigger')!;
    const popover = () => findElement(tree, (el) => el.props.className === 'helptip-popover');

    // Touch pointerEnter is ignored; tap (onClick) opens
    (trigger().props.onPointerEnter as (e: unknown) => void)(touchEvent);
    vi.advanceTimersByTime(200);
    tree = renderHelpTip();
    expect(popover()).toBeNull();

    (trigger().props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    tree = renderHelpTip();
    expect(popover()).not.toBeNull();

    // Inside pointerdown keeps it open; outside pointerdown closes it
    dispatchPointerDown(insideNode);
    tree = renderHelpTip();
    expect(popover()).not.toBeNull();

    dispatchPointerDown(outsideNode);
    tree = renderHelpTip();
    expect(popover()).toBeNull();

    // Reopen via tap and close via Android overlay back without closing parent
    const parentBack = vi.fn();
    const unregisterParent = registerOverlayBackHandler(parentBack);
    try {
      (trigger().props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
      tree = renderHelpTip();
      expect(popover()).not.toBeNull();

      expect(consumeTopOverlayBack()).toBe(true);
      tree = renderHelpTip();
      expect(popover()).toBeNull();
      expect(parentBack).not.toHaveBeenCalled();
    } finally {
      unregisterParent();
    }
  });
});

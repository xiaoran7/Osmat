/**
 * Osmat — Sidechat Scroll Stage & JumpToLatest Regression Suite (`sidechat-scroll-stage.test.ts`).
 * Behavioral tests for scroll follow guard, host remount restoration, clear reset,
 * disclosure/inner-scroll pause, JumpToLatest, and keyboard focus handoff.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: ReactNode) => node,
  };
});

import { Sidechat } from '../src/components/Sidechat';
import { JumpToLatest } from '../src/components/TimelineMessageActions';
import type { OsmatProductStore } from '../src/types/product';
import { handoffJumpToLatestFocus, resolveJumpToLatestFallback } from '../src/utils/readingControlFocus';
import { useSidechatScrollStage } from '../src/utils/useSidechatScrollStage';

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function runRender<T>(h: HookHarness, render: () => T): T {
  h.cursor = 0;
  h.pendingEffects = [];
  activeHarness = h;
  let result: T;
  try {
    result = render();
  } finally {
    activeHarness = null;
  }
  for (const eff of h.pendingEffects) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = {
        deps: eff.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
    }
  }
  return result;
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff?.cleanup?.();
}

interface FakeListener {
  fn: (event: Event) => void;
  capture: boolean;
}

class FakeElement {
  scrollTop = 0;
  scrollHeight = 1600;
  clientHeight = 400;
  style: Record<string, string> = {};
  scrollToCalls: ScrollToOptions[] = [];
  listeners = new Map<string, FakeListener[]>();
  private selectors = new Map<string, FakeElement | null>();
  private closestMap = new Map<string, FakeElement | null>();
  focusCalls: Array<FocusOptions | undefined> = [];
  disabled = false;
  isConnected = true;

  setClosest(selector: string, target: FakeElement | null) {
    this.closestMap.set(selector, target);
  }

  setQuerySelector(selector: string, target: FakeElement | null) {
    this.selectors.set(selector, target);
  }

  closest(selector: string): FakeElement | null {
    for (const [key, val] of this.closestMap.entries()) {
      if (selector.includes(key) || key === selector) return val;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    return this.selectors.get(selector) ?? null;
  }

  hasAttribute(): boolean {
    return false;
  }

  focus(options?: FocusOptions): void {
    this.focusCalls.push(options);
  }

  addEventListener(type: string, fn: (event: Event) => void, options?: boolean | AddEventListenerOptions) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (event: Event) => void, options?: boolean | AddEventListenerOptions) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((item) => item.fn !== fn || item.capture !== capture));
  }

  dispatch(type: string, target: unknown = this, captureFilter?: boolean) {
    const list = this.listeners.get(type) ?? [];
    for (const item of [...list]) {
      if (captureFilter !== undefined && item.capture !== captureFilter) continue;
      item.fn({ target } as unknown as Event);
    }
  }

  scrollTo(options?: ScrollToOptions) {
    if (options) {
      this.scrollToCalls.push(options);
      if (typeof options.top === 'number') {
        const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
        this.scrollTop = Math.max(0, Math.min(options.top, maxTop));
      }
    }
  }
}

function collectElements(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    if (predicate(node)) out.push(node);
    const props = node.props as { children?: ReactNode };
    if (props.children) collectElements(props.children, predicate, out);
  }
  return out;
}

const originalElement = globalThis.Element;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.Element = originalElement;
  globalThis.window = originalWindow;
  vi.restoreAllMocks();
});

describe('@osmat/web Sidechat Scroll Stage & JumpToLatest', () => {
  it('auto-follows new pending and reply content when pinned at bottom', () => {
    const h = createHarness();
    const logEl = new FakeElement();
    const hostEl = new FakeElement();
    const logRef = { current: logEl as unknown as HTMLDivElement };

    let stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '2::' }),
    );
    expect(logEl.scrollTop).toBe(1200);
    expect(stage.showScrollToBottom).toBe(false);

    // Pending flips on and grows log height
    logEl.scrollHeight = 1900;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '2:next q:' }),
    );
    expect(logEl.scrollTop).toBe(1500);
    expect(stage.showScrollToBottom).toBe(false);

    // Reply arrives and grows log height further
    logEl.scrollHeight = 2600;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    expect(logEl.scrollTop).toBe(2200);
    expect(stage.showScrollToBottom).toBe(false);
    unmountHarness(h);
  });

  it('preserves scrolled-up reading position (0px yank) on pending flip and reply arrival, and re-engages at bottom', () => {
    const h = createHarness();
    const logEl = new FakeElement();
    const hostEl = new FakeElement();
    const logRef = { current: logEl as unknown as HTMLDivElement };

    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    expect(logEl.scrollTop).toBe(1200);

    // User scrolls up to read an earlier reply
    logEl.scrollTop = 320;
    logEl.dispatch('scroll', logEl, false);
    let stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    expect(stage.showScrollToBottom).toBe(true);

    // Pending flips on
    logEl.scrollHeight = 2000;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4:follow up:' }),
    );
    expect(logEl.scrollTop).toBe(320);
    expect(stage.showScrollToBottom).toBe(true);

    // Reply arrives
    logEl.scrollHeight = 2800;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    expect(logEl.scrollTop).toBe(320);
    expect(stage.showScrollToBottom).toBe(true);

    // User scrolls manually back to bottom -> re-engages live follow
    logEl.scrollTop = 2400;
    logEl.dispatch('scroll', logEl, false);
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    expect(stage.showScrollToBottom).toBe(false);

    // Next reply now auto-follows
    logEl.scrollHeight = 3200;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '8::' }),
    );
    expect(logEl.scrollTop).toBe(2800);
    expect(stage.showScrollToBottom).toBe(false);
    unmountHarness(h);
  });

  it('restores saved offset across right-rail close/reopen and tab switches (clamped to maxTop)', () => {
    const h = createHarness();
    const firstLog = new FakeElement();
    const firstHost = new FakeElement();
    const logRef = { current: firstLog as unknown as HTMLDivElement | null };

    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: firstHost as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    firstLog.scrollTop = 410;
    firstLog.dispatch('scroll', firstLog, false);

    // Close right rail or switch tab -> host becomes null, log unmounts
    logRef.current = null;
    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: null, hasContent: true, contentVersion: '6::' }),
    );

    // Reopen right rail -> brand-new host & log element starting at scrollTop = 0
    const secondLog = new FakeElement();
    secondLog.scrollHeight = 1600;
    secondLog.clientHeight = 400;
    secondLog.scrollTop = 0;
    const secondHost = new FakeElement();
    logRef.current = secondLog as unknown as HTMLDivElement;

    const stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: secondHost as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    expect(secondLog.scrollTop).toBe(410);
    expect(stage.showScrollToBottom).toBe(true);

    // Reopen into a shorter viewport -> clamps to maxTop (300)
    logRef.current = null;
    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: null, hasContent: true, contentVersion: '6::' }),
    );
    const shortLog = new FakeElement();
    shortLog.scrollHeight = 700;
    shortLog.clientHeight = 400;
    shortLog.scrollTop = 0;
    const thirdHost = new FakeElement();
    logRef.current = shortLog as unknown as HTMLDivElement;
    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: thirdHost as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    expect(shortLog.scrollTop).toBe(300);
    unmountHarness(h);
  });

  it('resets saved offset and hides JumpToLatest when Sidechat is cleared', () => {
    const h = createHarness();
    const logEl = new FakeElement();
    const hostEl = new FakeElement();
    const logRef = { current: logEl as unknown as HTMLDivElement };

    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    logEl.scrollTop = 250;
    logEl.dispatch('scroll', logEl, false);
    let stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    expect(stage.showScrollToBottom).toBe(true);

    // Clear Sidechat -> history empty and pending empty
    logEl.scrollHeight = 400;
    logEl.scrollTop = 0;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: false, contentVersion: '0::' }),
    );
    expect(stage.showScrollToBottom).toBe(false);

    // New conversation starts -> follows bottom again instead of jumping back to stale 250
    logEl.scrollHeight = 1400;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '2::' }),
    );
    expect(logEl.scrollTop).toBe(1000);
    expect(stage.showScrollToBottom).toBe(false);
    unmountHarness(h);
  });

  it('pauses live follow on disclosure click and vertically overflowing inner code-block scroll', () => {
    globalThis.Element = FakeElement as unknown as typeof Element;
    const h = createHarness();
    const logEl = new FakeElement();
    const hostEl = new FakeElement();
    const logRef = { current: logEl as unknown as HTMLDivElement };

    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '2::' }),
    );
    expect(logEl.scrollTop).toBe(1200);

    // Horizontal-only code block scroll should NOT pause live follow
    const horizontalCode = new FakeElement();
    horizontalCode.scrollHeight = 120;
    horizontalCode.clientHeight = 120;
    horizontalCode.setClosest('.md-code-card', horizontalCode);
    logEl.dispatch('scroll', horizontalCode, true);

    logEl.scrollHeight = 1800;
    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    expect(logEl.scrollTop).toBe(1400);

    // Vertically overflowing code block scroll pauses follow at 1400
    const verticalCode = new FakeElement();
    verticalCode.scrollHeight = 420;
    verticalCode.clientHeight = 180;
    verticalCode.setClosest('.md-code-card', verticalCode);
    logEl.dispatch('scroll', verticalCode, true);

    logEl.scrollHeight = 2400;
    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    const stageAfterInner = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    expect(logEl.scrollTop).toBe(1400);
    expect(stageAfterInner.showScrollToBottom).toBe(true);

    // Scroll back to bottom, then click a disclosure toggle to pause live follow
    logEl.scrollTop = 2000;
    logEl.dispatch('scroll', logEl, false);
    const disclosureToggle = new FakeElement();
    disclosureToggle.setClosest('button[data-code-preview-toggle]', disclosureToggle);
    logEl.dispatch('click', disclosureToggle, true);

    logEl.scrollHeight = 2600;
    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '8::' }),
    );
    const stageAfterClick = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '8::' }),
    );
    expect(logEl.scrollTop).toBe(2000);
    expect(stageAfterClick.showScrollToBottom).toBe(true);
    unmountHarness(h);
  });

  it('respects prefers-reduced-motion on JumpToLatest, cancels smooth scroll on wheel, and hands focus to Sidechat textarea', async () => {
    const h = createHarness();
    const logEl = new FakeElement();
    const hostEl = new FakeElement();
    const textareaEl = new FakeElement();
    const jumpBtn = new FakeElement();
    jumpBtn.setClosest('.remote-scroll-bottom-btn', jumpBtn);
    logEl.setClosest('.sidechat', hostEl);
    hostEl.setQuerySelector('form textarea:not(:disabled)', textareaEl);

    // Verify resolveJumpToLatestFallback & handoffJumpToLatestFocus directly
    expect(resolveJumpToLatestFallback(logEl as unknown as HTMLElement)).toBe(textareaEl);
    const handedOff = handoffJumpToLatestFocus(logEl as unknown as HTMLElement, {
      activeElement: jumpBtn as unknown as Element,
      body: {} as HTMLElement,
      documentElement: {} as HTMLElement,
    });
    expect(handedOff).toBe(true);
    expect(textareaEl.focusCalls).toEqual([{ preventScroll: true }]);

    // Reduced motion -> instant scrollTo
    globalThis.window = {
      matchMedia: () => ({ matches: true }),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    } as unknown as Window & typeof globalThis;

    const logRef = { current: logEl as unknown as HTMLDivElement };
    runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    logEl.scrollTop = 200;
    logEl.dispatch('scroll', logEl, false);
    let stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    expect(stage.showScrollToBottom).toBe(true);

    stage.scrollToBottom();
    await Promise.resolve();
    expect(logEl.scrollToCalls.at(-1)).toEqual({ top: 1600, behavior: 'instant' });
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    expect(stage.showScrollToBottom).toBe(false);

    // Smooth scroll interrupted mid-flight by wheel pauses at current scrollTop
    globalThis.window = {
      matchMedia: () => ({ matches: false }),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    } as unknown as Window & typeof globalThis;
    logEl.scrollTop = 200;
    logEl.dispatch('scroll', logEl, false);
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '4::' }),
    );
    // Simulate smooth scroll that has only progressed partway before wheel interrupts
    logEl.scrollTo = ((opts?: ScrollToOptions) => {
      if (opts) logEl.scrollToCalls.push(opts);
      if (opts?.behavior === 'smooth') logEl.scrollTop = 450;
    }) as typeof logEl.scrollTo;
    stage.scrollToBottom();
    logEl.dispatch('wheel', logEl, false);
    expect(logEl.scrollToCalls.at(-1)).toEqual({ top: 450, behavior: 'instant' });

    // Subsequent reply preserves interrupted position 450
    logEl.scrollHeight = 2200;
    stage = runRender(h, () =>
      useSidechatScrollStage({ logRef, host: hostEl as unknown as HTMLDivElement, hasContent: true, contentVersion: '6::' }),
    );
    expect(logEl.scrollTop).toBe(450);
    expect(stage.showScrollToBottom).toBe(true);
    unmountHarness(h);
  });

  it('renders Sidechat with .sidechat-log-wrap and shows JumpToLatest when scrolled away from bottom', () => {
    const h = createHarness();
    const hostEl = new FakeElement() as unknown as HTMLDivElement;
    const store = { activeSession: null, connectionMode: 'local-hub' } as unknown as OsmatProductStore;

    let tree = runRender(h, () => Sidechat({ host: hostEl, store, isEn: true }));
    const wraps = collectElements(tree, (el) => el.type === 'div' && (el.props as { className?: string }).className === 'sidechat-log-wrap');
    expect(wraps).toHaveLength(1);
    const buttonsEmpty = collectElements(tree, (el) => el.type === JumpToLatest);
    expect(buttonsEmpty).toHaveLength(0);

    // Seed history + pending + scrolled-away state (cursor: 0=log ref, 1=request ref, 2=history, 5=pending)
    const logEl = new FakeElement();
    logEl.scrollHeight = 2000;
    logEl.clientHeight = 400;
    h.refs[0] = { current: logEl };
    h.states[2] = [
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1' },
    ];
    h.states[5] = 'Q2';
    tree = runRender(h, () => Sidechat({ host: hostEl, store, isEn: true }));
    logEl.scrollTop = 180;
    logEl.dispatch('scroll', logEl, false);
    tree = runRender(h, () => Sidechat({ host: hostEl, store, isEn: true }));
    const jumpButtons = collectElements(tree, (el) => el.type === JumpToLatest);
    expect(jumpButtons).toHaveLength(1);
    expect((jumpButtons[0].props as { isEn: boolean; running: boolean }).isEn).toBe(true);
    expect((jumpButtons[0].props as { isEn: boolean; running: boolean }).running).toBe(true);
    unmountHarness(h);
  });

  it('scrolls error-only alert into view after first-turn failure with empty history', () => {
    const h = createHarness();
    const firstHost = new FakeElement() as unknown as HTMLDivElement;
    const store = { activeSession: null, connectionMode: 'local-hub' } as unknown as OsmatProductStore;

    // Initial empty render
    runRender(h, () => Sidechat({ host: firstHost, store, isEn: true }));
    const logEl = new FakeElement();
    logEl.clientHeight = 400;
    logEl.scrollHeight = 400;
    logEl.scrollTop = 0;
    h.refs[0] = { current: logEl };

    // First question enters pending state
    h.states[5] = 'First side question';
    runRender(h, () => Sidechat({ host: firstHost, store, isEn: true }));

    // First question fails: history=[], pending='', error non-empty; .sidechat-empty (100%) + role=alert overflows to 440px
    h.states[2] = [];
    h.states[5] = '';
    h.states[6] = 'Configure a default model first.';
    logEl.scrollHeight = 440;
    logEl.scrollTop = 0;
    const tree = runRender(h, () => Sidechat({ host: firstHost, store, isEn: true }));

    expect(logEl.scrollTop).toBe(40);
    const alerts = collectElements(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect(alerts).toHaveLength(1);
    expect((alerts[0].props as { children?: ReactNode }).children).toBe('Configure a default model first.');

    // Closing and reopening the right rail while error-only still scrolls the alert into view
    h.refs[0] = { current: null };
    runRender(h, () => Sidechat({ host: null, store, isEn: true }));
    const reopenedLog = new FakeElement();
    reopenedLog.clientHeight = 400;
    reopenedLog.scrollHeight = 440;
    reopenedLog.scrollTop = 0;
    const secondHost = new FakeElement() as unknown as HTMLDivElement;
    h.refs[0] = { current: reopenedLog };
    runRender(h, () => Sidechat({ host: secondHost, store, isEn: true }));
    expect(reopenedLog.scrollTop).toBe(40);

    // Clearing the error returns to empty state cleanly
    h.states[6] = '';
    reopenedLog.scrollHeight = 400;
    reopenedLog.scrollTop = 0;
    const clearedTree = runRender(h, () => Sidechat({ host: secondHost, store, isEn: true }));
    expect(collectElements(clearedTree, (el) => el.type === JumpToLatest)).toHaveLength(0);
    unmountHarness(h);
  });
});

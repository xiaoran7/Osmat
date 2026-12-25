/**
 * Osmat — Behavioral regression tests for `DetailHelpToggletip` fallback positioning
 * when CSS Anchor Positioning (`position-area: block-start`) is unsupported.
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
  effects: Array<EffectEntry | undefined>;
  pendingEffects: number[];
}

const harness: HarnessState = {
  hookIndex: 0,
  states: [],
  refs: [],
  callbacks: [],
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
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.effects[idx] = { deps, effect, cleanup: prev?.cleanup };
        harness.pendingEffects.push(idx);
      }
    },
    useId: () => {
      const idx = harness.hookIndex++;
      return `:tip-${idx}:`;
    },
    useContext: <T,>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
  };
});

import { DetailHelpToggletip } from '../src/components/DetailHelpTip';

interface RectInput {
  left: number;
  top: number;
  width: number;
  height: number;
}

function makeRect({ left, top, width, height }: RectInput): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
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
  if (el.props && predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

function createFakePopoverNode(getRect: () => DOMRect) {
  const attrs = new Map<string, string>();
  const style = { left: '', top: '' };
  let isOpen = false;
  let onToggleCb: ((ev: { newState: string }) => void) | null = null;
  return {
    popover: 'hint',
    style,
    attrs,
    setOnToggle(cb: (ev: { newState: string }) => void) {
      onToggleCb = cb;
    },
    togglePopover(force?: boolean) {
      const next = force === undefined ? !isOpen : force;
      if (next === isOpen) return;
      isOpen = next;
      onToggleCb?.({ newState: isOpen ? 'open' : 'closed' });
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    getBoundingClientRect: getRect,
  };
}

interface WindowListener {
  type: string;
  capture: boolean;
  fn: () => void;
}

function installEnvironment(opts: { innerWidth: number; innerHeight: number; supportsPositionArea: boolean }) {
  const listeners: WindowListener[] = [];
  const fakeWindow = {
    innerWidth: opts.innerWidth,
    innerHeight: opts.innerHeight,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, fn: () => void, capture = false) => {
      listeners.push({ type, capture: Boolean(capture), fn });
    },
    removeEventListener: (type: string, fn: () => void, capture = false) => {
      const idx = listeners.findIndex(
        (item) => item.type === type && item.fn === fn && item.capture === Boolean(capture),
      );
      if (idx !== -1) listeners.splice(idx, 1);
    },
  };
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', {
    documentElement: { lang: 'en' },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('CSS', {
    supports: vi.fn((condition: string) =>
      condition === 'position-area: block-start' ? opts.supportsPositionArea : false,
    ),
  });
  return {
    fakeWindow,
    listeners,
    dispatch(type: 'resize' | 'scroll') {
      for (const listener of [...listeners]) {
        if (listener.type === type) listener.fn();
      }
    },
  };
}

function mountTip(btnRect: () => DOMRect, popRect: () => DOMRect) {
  const btnNode = { getBoundingClientRect: btnRect };
  const popNode = createFakePopoverNode(popRect);

  const render = () => {
    harness.hookIndex = 0;
    const tree = DetailHelpToggletip({ title: 'Help', detail: 'Detailed explanation', isEn: true });
    const trigger = findElement(tree, (el) => el.type === 'button')!;
    const popover = findElement(tree, (el) => el.props.role === 'tooltip')!;
    (trigger.props.ref as { current: unknown }).current = btnNode;
    (popover.props.ref as { current: unknown }).current = popNode;
    popNode.setOnToggle(popover.props.onToggle as (ev: { newState: string }) => void);
    flushEffects();
    return { trigger, popover };
  };

  return { btnNode, popNode, render };
}

describe('DetailHelpToggletip position-area fallback positioning', () => {
  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    resetHarness();
    vi.unstubAllGlobals();
  });

  it('places popover 6px above trigger when position-area is unsupported and room above is sufficient', () => {
    const env = installEnvironment({ innerWidth: 1440, innerHeight: 900, supportsPositionArea: false });
    let btnRect = makeRect({ left: 400, top: 300, width: 32, height: 32 });
    const popRect = makeRect({ left: 0, top: 0, width: 240, height: 80 });
    const { popNode, render } = mountTip(() => btnRect, () => popRect);

    let { trigger } = render();
    (trigger.props.onClick as (e: { stopPropagation: () => void; preventDefault: () => void }) => void)({
      stopPropagation: () => {},
      preventDefault: () => {},
    });
    render();

    expect(popNode.getAttribute('data-fallback-pos')).toBe('anchored');
    expect(popNode.style.left).toBe('400px');
    // 300 - 80 - 6 = 214
    expect(popNode.style.top).toBe('214px');
    expect(env.listeners.some((l) => l.type === 'resize' && !l.capture)).toBe(true);
    expect(env.listeners.some((l) => l.type === 'scroll' && l.capture)).toBe(true);

    // Reposition on capture-phase scroll and resize
    btnRect = makeRect({ left: 520, top: 260, width: 32, height: 32 });
    env.dispatch('scroll');
    expect(popNode.style.left).toBe('520px');
    expect(popNode.style.top).toBe('174px');

    // Cleanup on close
    ({ trigger } = render());
    (trigger.props.onClick as (e: { stopPropagation: () => void; preventDefault: () => void }) => void)({
      stopPropagation: () => {},
      preventDefault: () => {},
    });
    render();

    expect(popNode.getAttribute('data-fallback-pos')).toBeNull();
    expect(popNode.style.left).toBe('');
    expect(popNode.style.top).toBe('');
    expect(env.listeners).toHaveLength(0);
  });

  it('flips 6px below trigger when top space is insufficient', () => {
    installEnvironment({ innerWidth: 1440, innerHeight: 900, supportsPositionArea: false });
    const btnRect = makeRect({ left: 200, top: 40, width: 32, height: 32 });
    const popRect = makeRect({ left: 0, top: 0, width: 220, height: 80 });
    const { popNode, render } = mountTip(() => btnRect, () => popRect);

    const { trigger } = render();
    (trigger.props.onClick as (e: { stopPropagation: () => void; preventDefault: () => void }) => void)({
      stopPropagation: () => {},
      preventDefault: () => {},
    });
    render();

    expect(popNode.getAttribute('data-fallback-pos')).toBe('anchored');
    expect(popNode.style.left).toBe('200px');
    // btnRect.bottom (72) + 6 = 78
    expect(popNode.style.top).toBe('78px');
  });

  it('clamps horizontal coordinates within 14px viewport margin on narrow and right-edge triggers', () => {
    const env = installEnvironment({ innerWidth: 390, innerHeight: 844, supportsPositionArea: false });
    let btnRect = makeRect({ left: 340, top: 300, width: 32, height: 32 });
    const popRect = makeRect({ left: 0, top: 0, width: 280, height: 70 });
    const { popNode, render } = mountTip(() => btnRect, () => popRect);

    const { trigger } = render();
    (trigger.props.onClick as (e: { stopPropagation: () => void; preventDefault: () => void }) => void)({
      stopPropagation: () => {},
      preventDefault: () => {},
    });
    render();

    // 390 - 280 - 14 = 96
    expect(popNode.style.left).toBe('96px');
    expect(popNode.style.top).toBe('224px');

    // Near left edge clamps to 14px
    btnRect = makeRect({ left: 4, top: 300, width: 32, height: 32 });
    env.dispatch('resize');
    expect(popNode.style.left).toBe('14px');
  });

  it('skips anchored attribute when measured dimensions are zero so CSS bottom-anchored fallback applies', () => {
    installEnvironment({ innerWidth: 1440, innerHeight: 900, supportsPositionArea: false });
    const btnRect = makeRect({ left: 400, top: 300, width: 32, height: 32 });
    const popRect = makeRect({ left: 0, top: 0, width: 0, height: 0 });
    const { popNode, render } = mountTip(() => btnRect, () => popRect);

    const { trigger } = render();
    (trigger.props.onClick as (e: { stopPropagation: () => void; preventDefault: () => void }) => void)({
      stopPropagation: () => {},
      preventDefault: () => {},
    });
    render();

    expect(popNode.getAttribute('data-fallback-pos')).toBeNull();
    expect(popNode.style.left).toBe('');
    expect(popNode.style.top).toBe('');
  });

  it('is a no-op when CSS.supports("position-area: block-start") is true', () => {
    const env = installEnvironment({ innerWidth: 1440, innerHeight: 900, supportsPositionArea: true });
    const btnRect = makeRect({ left: 400, top: 300, width: 32, height: 32 });
    const popRect = makeRect({ left: 0, top: 0, width: 240, height: 80 });
    const { popNode, render } = mountTip(() => btnRect, () => popRect);

    const { trigger } = render();
    (trigger.props.onClick as (e: { stopPropagation: () => void; preventDefault: () => void }) => void)({
      stopPropagation: () => {},
      preventDefault: () => {},
    });
    render();

    expect(popNode.getAttribute('data-fallback-pos')).toBeNull();
    expect(popNode.style.left).toBe('');
    expect(popNode.style.top).toBe('');
    expect(env.listeners).toHaveLength(0);
  });
});

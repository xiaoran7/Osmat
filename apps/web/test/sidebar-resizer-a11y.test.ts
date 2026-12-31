/**
 * WCAG 2.2 SC 2.5.7 / 2.5.8 Accessibility Regression Tests for SidebarResizer
 * (`sidebar-resizer-a11y.test.ts`).
 * Covers click-activated single-pointer resize controls, 4px drag threshold,
 * clamping on left/right sidebars (including narrow desktop viewport limit),
 * Escape / outside-pointerdown / double-click dismissal, and arrow-key preservation.
 * Author: Tanner
 */
import type { PointerEvent as ReactPointerEvent, ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;
let mockedLocale: 'en' | 'zh' = 'en';

function depsChanged(prev?: unknown[], next?: unknown[]) {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [] };
}

function flushEffects(harness: HookHarness) {
  const queue = harness.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = harness.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = item.create();
      harness.effects[item.index] = { deps: item.deps, cleanup };
    }
  }
}

function unmountHarness(harness: HookHarness) {
  for (const effect of harness.effects) {
    if (typeof effect?.cleanup === 'function') effect.cleanup();
  }
  harness.effects = [];
  harness.pendingEffects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n() {
      return activeHarness
        ? { locale: mockedLocale, setLocale: () => {}, t: {} }
        : actual.useI18n();
    },
  };
});

import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n/messages';
import {
  LEFT_SIDEBAR_DEFAULT_WIDTH,
  LEFT_SIDEBAR_MAX_WIDTH,
  LEFT_SIDEBAR_MIN_WIDTH,
  SidebarResizer,
  resolveEffectiveMaxWidth,
} from '../src/components/SidebarResizer';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  RIGHT_SIDEBAR_MAX_WIDTH,
  RIGHT_SIDEBAR_MIN_WIDTH,
} from '../src/state/useProductStoreAux';

type AnyEl = ReactElement<Record<string, unknown>>;

function findElements(node: ReactNode, predicate: (el: AnyEl) => boolean): AnyEl[] {
  const out: AnyEl[] = [];
  const visit = (n: ReactNode) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const child of n) visit(child);
      return;
    }
    const el = n as AnyEl;
    if (el.props) {
      if (predicate(el)) out.push(el);
      visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function createDocStub() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const doc = {
    activeElement: null as unknown,
    documentElement: { style: { zoom: '' } },
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return doc;
}

function makePointerEvent(
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'lostpointercapture',
  clientX: number,
  parentStyle: { width: string },
  opts: { clientY?: number; pointerId?: number; button?: number; isPrimary?: boolean } = {},
) {
  return {
    type,
    pointerId: opts.pointerId ?? 1,
    button: opts.button ?? 0,
    isPrimary: opts.isPrimary ?? true,
    clientX,
    clientY: opts.clientY ?? 200,
    preventDefault: vi.fn(),
    currentTarget: {
      setPointerCapture: vi.fn(),
      parentElement: { style: parentStyle },
    },
  } as unknown as ReactPointerEvent<HTMLDivElement>;
}

function mountResizer(initial: { side: 'left' | 'right'; width: number; locale?: 'en' | 'zh' }) {
  mockedLocale = initial.locale ?? 'en';
  const harness = createHookHarness();
  const onResize = vi.fn();
  const state = { side: initial.side, width: initial.width };
  const parentStyle = { width: `${initial.width}px` };

  const render = () => {
    activeHarness = harness;
    harness.cursor = 0;
    const tree = SidebarResizer({ side: state.side, width: state.width, onResize }) as AnyEl;
    flushEffects(harness);
    activeHarness = null;
    return tree;
  };

  const getParts = (tree: AnyEl) => {
    const separator = findElements(tree, el => el.props.role === 'separator')[0]!;
    const group = findElements(tree, el => el.props.role === 'group')[0] ?? null;
    const buttons = group ? findElements(group, el => el.type === 'button') : [];
    return { separator, group, buttons };
  };

  const clickSeparator = (tree: AnyEl, dx = 0, dy = 0) => {
    const { separator } = getParts(tree);
    const down = separator.props.onPointerDown as (e: ReactPointerEvent<HTMLDivElement>) => void;
    const move = separator.props.onPointerMove as (e: ReactPointerEvent<HTMLDivElement>) => void;
    const up = separator.props.onPointerUp as (e: ReactPointerEvent<HTMLDivElement>) => void;
    down(makePointerEvent('pointerdown', 100, parentStyle, { clientY: 200 }));
    if (dx !== 0 || dy !== 0) {
      move(makePointerEvent('pointermove', 100 + dx, parentStyle, { clientY: 200 + dy }));
    }
    up(makePointerEvent('pointerup', 100 + dx, parentStyle, { clientY: 200 + dy }));
  };

  return {
    harness,
    state,
    parentStyle,
    onResize,
    render,
    getParts,
    clickSeparator,
    unmount: () => unmountHarness(harness),
  };
}

afterEach(() => {
  activeHarness = null;
  vi.unstubAllGlobals();
});

describe('SidebarResizer WCAG 2.2 SC 2.5.7 single-pointer controls', () => {
  it('renders an uncluttered resting separator with click-control tooltip and no popover', () => {
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SidebarResizer, { side: 'left', width: 280, onResize: () => {} }),
      ),
    );
    expect(enHtml).toContain('role="separator"');
    expect(enHtml).toContain('click for width controls');
    expect(enHtml).not.toContain('role="group"');
    expect(enHtml).not.toContain('<button');

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SidebarResizer, { side: 'right', width: 356, onResize: () => {} }),
      ),
    );
    expect(zhHtml).toContain('role="separator"');
    expect(zhHtml).toContain('点击展开宽度控制');
    expect(zhHtml).not.toContain('role="group"');
  });

  it('toggles a sibling role="group" popover on click within 4px without triggering drag resize', () => {
    const doc = createDocStub();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { innerWidth: 1440 });

    const r = mountResizer({ side: 'left', width: 280 });
    const treeClosed = r.render();
    expect(treeClosed.type).toBe(Fragment);
    expect(r.getParts(treeClosed).group).toBeNull();

    // Pointer release within 4px (3px horizontal) opens the popover as a sibling.
    r.clickSeparator(treeClosed, 3, 0);
    expect(r.onResize).not.toHaveBeenCalled();
    expect(r.parentStyle.width).toBe('280px');

    const treeOpen = r.render();
    const { separator, group, buttons } = r.getParts(treeOpen);
    expect(findElements(separator, el => el.type === 'button')).toHaveLength(0);
    expect(group).not.toBeNull();
    expect(group?.props['aria-label']).toBe('Sidebar width controls');
    expect(String(group?.props.className)).toContain('is-left');
    expect(buttons).toHaveLength(3);
    for (const btn of buttons) {
      expect(btn.props.type).toBe('button');
      expect(btn.props.children).toBeTruthy();
    }

    // Second click closes the popover and cleans up document listeners.
    r.clickSeparator(treeOpen, 0, 0);
    const treeClosedAgain = r.render();
    expect(r.getParts(treeClosedAgain).group).toBeNull();
    expect(doc.listenerCount('pointerdown')).toBe(0);
    expect(doc.listenerCount('keydown')).toBe(0);
    r.unmount();
  });

  it('suppresses click toggle and closes open popover when pointer movement exceeds 4px', () => {
    const doc = createDocStub();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { innerWidth: 1440 });
    const request = vi.fn((_paint: FrameRequestCallback) => 42);
    const cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('cancelAnimationFrame', cancel);

    const r = mountResizer({ side: 'left', width: 280 });
    let tree = r.render();
    r.clickSeparator(tree, 0, 0);
    tree = r.render();
    expect(r.getParts(tree).group).not.toBeNull();

    const { separator } = r.getParts(tree);
    (separator.props.onPointerDown as (e: ReactPointerEvent<HTMLDivElement>) => void)(
      makePointerEvent('pointerdown', 100, r.parentStyle),
    );
    const move = separator.props.onPointerMove as (event: ReactPointerEvent<HTMLDivElement>) => void;
    for (let offset = 5; offset <= 20; offset++) move(makePointerEvent('pointermove', 100 + offset, r.parentStyle));
    expect(request).toHaveBeenCalledTimes(1);
    expect(r.parentStyle.width).toBe('280px');
    request.mock.calls[0]![0](0);
    expect(r.parentStyle.width).toBe('300px');
    move(makePointerEvent('pointermove', 130, r.parentStyle));
    (separator.props.onPointerUp as (e: ReactPointerEvent<HTMLDivElement>) => void)(
      makePointerEvent('pointerup', 140, r.parentStyle),
    );

    expect(cancel).toHaveBeenCalledWith(42);
    expect(r.parentStyle.width).toBe('320px');
    expect(r.onResize).toHaveBeenCalledExactlyOnceWith(320);
    tree = r.render();
    expect(r.getParts(tree).group).toBeNull();
    r.unmount();
  });

  it('cancels a pending right sidebar preview when pointer capture is lost', () => {
    vi.stubGlobal('document', createDocStub());
    vi.stubGlobal('window', { innerWidth: 1440 });
    vi.stubGlobal('requestAnimationFrame', () => 7);
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const panel = mountResizer({ side: 'right', width: 356 });
    const { separator } = panel.getParts(panel.render());
    const handlers = separator.props as Record<string, (event: ReactPointerEvent<HTMLDivElement>) => void>;
    handlers.onPointerDown!(makePointerEvent('pointerdown', 100, panel.parentStyle));
    handlers.onPointerMove!(makePointerEvent('pointermove', 90, panel.parentStyle));
    handlers.onLostPointerCapture!(makePointerEvent('lostpointercapture', 90, panel.parentStyle));
    expect(cancel).toHaveBeenCalledWith(7);
    expect(panel.parentStyle.width).toBe('356px');
    expect(panel.onResize).not.toHaveBeenCalled();
    panel.unmount();
  });

  it('steps and clamps narrower, reset, and wider buttons for left and right sidebars including narrow viewport limit', () => {
    const doc = createDocStub();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { innerWidth: 1440 });

    // Left sidebar: min 248, default 280, max 400.
    const left = mountResizer({ side: 'left', width: LEFT_SIDEBAR_DEFAULT_WIDTH });
    left.clickSeparator(left.render());
    let parts = left.getParts(left.render());
    expect(parts.buttons[0]!.props.disabled).toBe(false);
    expect(parts.buttons[1]!.props.disabled).toBe(true);
    expect(parts.buttons[2]!.props.disabled).toBe(false);

    (parts.buttons[0]!.props.onClick as () => void)();
    expect(left.onResize).toHaveBeenLastCalledWith(248);
    (parts.buttons[2]!.props.onClick as () => void)();
    expect(left.onResize).toHaveBeenLastCalledWith(312);

    left.state.width = LEFT_SIDEBAR_MIN_WIDTH;
    parts = left.getParts(left.render());
    expect(parts.buttons[0]!.props.disabled).toBe(true);
    expect(parts.buttons[1]!.props.disabled).toBe(false);
    (parts.buttons[1]!.props.onClick as () => void)();
    expect(left.onResize).toHaveBeenLastCalledWith(LEFT_SIDEBAR_DEFAULT_WIDTH);

    left.state.width = 390;
    parts = left.getParts(left.render());
    (parts.buttons[2]!.props.onClick as () => void)();
    expect(left.onResize).toHaveBeenLastCalledWith(LEFT_SIDEBAR_MAX_WIDTH);

    left.state.width = LEFT_SIDEBAR_MAX_WIDTH;
    parts = left.getParts(left.render());
    expect(parts.buttons[2]!.props.disabled).toBe(true);
    left.unmount();

    // Right sidebar on narrow desktop viewport (800px * 0.56 = 448px < 580px).
    vi.stubGlobal('window', { innerWidth: 800 });
    expect(resolveEffectiveMaxWidth('right', 356, 1, 800)).toBe(448);
    expect(resolveEffectiveMaxWidth('right', 500, 1, 800)).toBe(500);

    const right = mountResizer({ side: 'right', width: RIGHT_SIDEBAR_DEFAULT_WIDTH });
    right.clickSeparator(right.render());
    let rParts = right.getParts(right.render());
    expect(String(rParts.group?.props.className)).toContain('is-right');
    expect(rParts.buttons[1]!.props.disabled).toBe(true);

    (rParts.buttons[0]!.props.onClick as () => void)();
    expect(right.onResize).toHaveBeenLastCalledWith(324);

    // Near narrow-viewport clamp (440 + 32 -> 448).
    right.state.width = 440;
    rParts = right.getParts(right.render());
    expect(rParts.buttons[2]!.props.disabled).toBe(false);
    (rParts.buttons[2]!.props.onClick as () => void)();
    expect(right.onResize).toHaveBeenLastCalledWith(448);

    // At narrow-viewport clamp (448), wider is disabled.
    right.state.width = 448;
    rParts = right.getParts(right.render());
    expect(rParts.buttons[2]!.props.disabled).toBe(true);

    // Saved width above viewport clamp (500 > 448): wider disabled, narrower steps cleanly without snapping.
    right.state.width = 500;
    rParts = right.getParts(right.render());
    expect(rParts.buttons[2]!.props.disabled).toBe(true);
    (rParts.buttons[0]!.props.onClick as () => void)();
    expect(right.onResize).toHaveBeenLastCalledWith(468);

    // At min width (280), narrower is disabled and reset restores 356.
    right.state.width = RIGHT_SIDEBAR_MIN_WIDTH;
    rParts = right.getParts(right.render());
    expect(rParts.buttons[0]!.props.disabled).toBe(true);
    (rParts.buttons[1]!.props.onClick as () => void)();
    expect(right.onResize).toHaveBeenLastCalledWith(RIGHT_SIDEBAR_DEFAULT_WIDTH);

    // Wide viewport allows up to RIGHT_SIDEBAR_MAX_WIDTH (580).
    vi.stubGlobal('window', { innerWidth: 1440 });
    right.state.width = RIGHT_SIDEBAR_MAX_WIDTH;
    rParts = right.getParts(right.render());
    expect(rParts.buttons[2]!.props.disabled).toBe(true);
    right.unmount();
  });

  it('dismisses popover on Escape, outside pointerdown, and double-click while preserving arrow-key resizing', () => {
    const doc = createDocStub();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { innerWidth: 1440 });

    const r = mountResizer({ side: 'right', width: 356 });
    r.clickSeparator(r.render());
    expect(r.getParts(r.render()).group).not.toBeNull();

    // Wire fake refs to verify focus restoration on Escape and inside/outside containment.
    const focusSpy = vi.fn();
    const insidePopoverTarget = { id: 'btn' };
    const outsideTarget = { id: 'outside' };
    r.harness.refs[1]!.current = { contains: () => false, focus: focusSpy };
    r.harness.refs[2]!.current = { contains: (node: unknown) => node === insidePopoverTarget };
    doc.activeElement = insidePopoverTarget;

    // Escape closes popover and returns focus to separator.
    const escPrevent = vi.fn();
    doc.dispatch('keydown', { key: 'Escape', preventDefault: escPrevent });
    expect(escPrevent).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(r.getParts(r.render()).group).toBeNull();

    // Re-open, verify inside pointerdown keeps popover open, outside pointerdown closes it.
    r.clickSeparator(r.render());
    expect(r.getParts(r.render()).group).not.toBeNull();
    doc.dispatch('pointerdown', { target: insidePopoverTarget });
    expect(r.getParts(r.render()).group).not.toBeNull();
    doc.dispatch('pointerdown', { target: outsideTarget });
    expect(r.getParts(r.render()).group).toBeNull();

    // Double-click resets width to default and closes popover even if pointerup just opened it.
    r.state.width = 420;
    r.clickSeparator(r.render());
    const openTree = r.render();
    expect(r.getParts(openTree).group).not.toBeNull();
    (r.getParts(openTree).separator.props.onDoubleClick as () => void)();
    expect(r.onResize).toHaveBeenLastCalledWith(RIGHT_SIDEBAR_DEFAULT_WIDTH);
    expect(r.getParts(r.render()).group).toBeNull();

    // Preserved ArrowLeft / ArrowRight 16px stepping (inverted direction on right sidebar).
    const sep = r.getParts(r.render()).separator;
    const onKeyDown = sep.props.onKeyDown as (e: { key: string; preventDefault: () => void }) => void;
    const keyPrevent = vi.fn();
    onKeyDown({ key: 'ArrowLeft', preventDefault: keyPrevent });
    expect(keyPrevent).toHaveBeenCalledTimes(1);
    expect(r.onResize).toHaveBeenLastCalledWith(436);
    onKeyDown({ key: 'ArrowRight', preventDefault: keyPrevent });
    expect(r.onResize).toHaveBeenLastCalledWith(404);
    r.unmount();
  });
});

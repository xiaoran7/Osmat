/**
 * Regression suite for mobile keyboard clearance, dialog ARIA / unmount-safe focus return,
 * and Sidechat backdrop / IME / mobile Enter guards (`mobile-overlay-keyboard-focus.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { createElement, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  states: unknown[];
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  refIdx: number;
  stateIdx: number;
  effIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setState = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setState] as const;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, []);
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effIdx++;
      const prev = h.effects[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) return;
      prev?.cleanup?.();
      const cleanup = fn();
      h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effIdx++;
      const prev = h.effects[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) return;
      prev?.cleanup?.();
      const cleanup = fn();
      h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    },
  };
});

import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { Sidechat } from '../src/components/Sidechat';
import { I18nProvider } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';
import { capturePendingSheetTrigger, useBottomSheetPhysics } from '../src/utils/useBottomSheetPhysics';

const activeHarnesses: HookHarness[] = [];

function createHarness(): HookHarness {
  const h: HookHarness = { refs: [], states: [], effects: [], refIdx: 0, stateIdx: 0, effIdx: 0 };
  activeHarnesses.push(h);
  return h;
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

function findElement(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props.children as ReactNode, predicate);
}

function createMinimalSidebarStore(): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    rightSidebarOpen: true,
    rightSidebarTab: 'steps',
    rightSidebarWidth: 356,
    setRightSidebarOpen: vi.fn(),
    setRightSidebarWidth: vi.fn(),
    activeSession: {
      sessionId: 'sess-1',
      title: 'Test Session',
      workspacePath: '/tmp/ws',
      workspaceLabel: 'ws',
      entries: [],
      todos: [{ id: 't1', title: 'Step 1', status: 'in_progress' }],
    },
    checkpoints: [],
    streamingRun: null,
    selectedWorkspacePath: '/tmp/ws',
  } as unknown as OsmatProductStore;
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
const originalHTMLDialogElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLDialogElement');
const originalFetch = globalThis.fetch;

afterEach(() => {
  harnessBox.current = null;
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop();
    if (h) unmountHarness(h);
  }
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else delete (globalThis as Record<string, unknown>).window;
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else delete (globalThis as Record<string, unknown>).document;
  if (originalHTMLElement) Object.defineProperty(globalThis, 'HTMLElement', originalHTMLElement);
  else delete (globalThis as Record<string, unknown>).HTMLElement;
  if (originalHTMLDialogElement) Object.defineProperty(globalThis, 'HTMLDialogElement', originalHTMLDialogElement);
  else delete (globalThis as Record<string, unknown>).HTMLDialogElement;
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('OsmatContextSidebar ARIA & unmount-safe focus restoration', () => {
  it('marks mobile sheet as modal dialog, compact overlay as non-modal dialog, and docked sidebar as aside', () => {
    const store = createMinimalSidebarStore();

    const mobileHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en' }, createElement(OsmatContextSidebar, { store, isMobile: true, isOverlay: true })),
    );
    expect(mobileHtml).toContain('id="osmat-context-sidebar"');
    expect(mobileHtml).toContain('role="dialog"');
    expect(mobileHtml).toContain('aria-modal="true"');

    const compactOverlayHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en' }, createElement(OsmatContextSidebar, { store, isMobile: false, isOverlay: true })),
    );
    expect(compactOverlayHtml).toContain('id="osmat-context-sidebar"');
    expect(compactOverlayHtml).toContain('role="dialog"');
    expect(compactOverlayHtml).not.toContain('aria-modal');

    const dockedHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en' }, createElement(OsmatContextSidebar, { store, isMobile: false, isOverlay: false })),
    );
    expect(dockedHtml).toContain('id="osmat-context-sidebar"');
    expect(dockedHtml).not.toContain('role="dialog"');
    expect(dockedHtml).not.toContain('aria-modal');
  });

  it('restores opener focus via requestAnimationFrame when unmounted on close (mobile & compact overlay)', () => {
    class FakeElement {
      isConnected = true;
      classList = { add: vi.fn(), remove: vi.fn() };
      style: Record<string, string> = {};
      focus = vi.fn();
      contains = vi.fn(() => false);
      querySelector = vi.fn(() => null);
    }

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const flushRaf = () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(16);
    };

    (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      }),
      cancelAnimationFrame: vi.fn((id: number) => {
        rafQueue.delete(id);
      }),
    };

    for (const enabled of [true, false]) {
      const opener = new FakeElement();
      const panel = new FakeElement();
      (globalThis as Record<string, unknown>).document = { activeElement: opener };

      const h = createHarness();
      const panelRef: RefObject<HTMLElement | null> = { current: panel as unknown as HTMLElement };
      harnessBox.current = h;
      h.refIdx = 0;
      h.stateIdx = 0;
      h.effIdx = 0;
      useBottomSheetPhysics({ open: true, enabled, panelRef, onDismiss: vi.fn() });
      harnessBox.current = null;

      flushRaf();
      expect(panel.focus).toHaveBeenCalledWith({ preventScroll: true });

      // Simulate App.tsx unmounting OsmatContextSidebar on close
      (globalThis as Record<string, unknown>).document = { activeElement: null };
      unmountHarness(h);

      // Focus restoration is deferred to rAF so App.tsx clears `inert` first
      expect(opener.focus).not.toHaveBeenCalled();
      flushRaf();
      expect(opener.focus).toHaveBeenCalledTimes(1);
      expect(opener.focus).toHaveBeenCalledWith({ preventScroll: true });
    }
  });

  it('does not steal focus when compact overlay closes after keyboard focus moved to an uncovered header control', () => {
    class FakeElement {
      isConnected = true;
      classList = { add: vi.fn(), remove: vi.fn() };
      style: Record<string, string> = {};
      focus = vi.fn();
      contains = vi.fn(() => false);
      querySelector = vi.fn(() => null);
    }

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const flushRaf = () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(16);
    };

    const body = new FakeElement();
    const opener = new FakeElement();
    const headerBtn = new FakeElement();
    const panel = new FakeElement();
    (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      }),
      cancelAnimationFrame: vi.fn((id: number) => {
        rafQueue.delete(id);
      }),
    };

    (globalThis as Record<string, unknown>).document = { activeElement: opener, body };
    const h = createHarness();
    const panelRef: RefObject<HTMLElement | null> = { current: panel as unknown as HTMLElement };
    harnessBox.current = h;
    h.refIdx = 0;
    h.stateIdx = 0;
    h.effIdx = 0;
    // Compact desktop / tablet overlay: open=true, enabled=false
    useBottomSheetPhysics({ open: true, enabled: false, panelRef, onDismiss: vi.fn() });
    harnessBox.current = null;

    flushRaf();
    expect(panel.focus).toHaveBeenCalledWith({ preventScroll: true });

    // User Tabs out of the non-modal compact overlay to an uncovered top-header button, which closes the sidebar
    (globalThis as Record<string, unknown>).document = { activeElement: headerBtn, body };
    unmountHarness(h);
    flushRaf();

    expect(opener.focus).not.toHaveBeenCalled();
  });

  it('restores pre-captured opener focus when inert blurs document.activeElement to body before mount', () => {
    class FakeElement {
      isConnected = true;
      classList = { add: vi.fn(), remove: vi.fn() };
      style: Record<string, string> = {};
      focus = vi.fn();
      contains = vi.fn(() => false);
      querySelector = vi.fn(() => null);
    }

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const flushRaf = () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(16);
    };

    const body = new FakeElement();
    const opener = new FakeElement();
    const panel = new FakeElement();
    (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      }),
      cancelAnimationFrame: vi.fn((id: number) => {
        rafQueue.delete(id);
      }),
    };

    // 1. Capture opener before App.tsx sets `inert` on header or lazy-loads OsmatContextSidebar
    (globalThis as Record<string, unknown>).document = { activeElement: opener, body };
    capturePendingSheetTrigger();

    // 2. Browser blurs opener to document.body once header becomes `inert`
    (globalThis as Record<string, unknown>).document = { activeElement: body, body };

    const h = createHarness();
    const panelRef: RefObject<HTMLElement | null> = { current: panel as unknown as HTMLElement };
    harnessBox.current = h;
    h.refIdx = 0;
    h.stateIdx = 0;
    h.effIdx = 0;
    useBottomSheetPhysics({ open: true, enabled: true, panelRef, onDismiss: vi.fn() });
    harnessBox.current = null;
    flushRaf();
    expect(panel.focus).toHaveBeenCalledWith({ preventScroll: true });

    // 3. Unmount on close restores focus to the captured opener (not document.body)
    unmountHarness(h);
    flushRaf();
    expect(opener.focus).toHaveBeenCalledTimes(1);
    expect(opener.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(body.focus).not.toHaveBeenCalled();
  });
});

describe('Sidechat drawer, IME guard & mobile Enter newline behavior', () => {
  function mountSidechat(opts: { mobile: boolean; initialDraft?: string }) {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    (globalThis as Record<string, unknown>).window = {
      matchMedia: vi.fn(() => ({ matches: opts.mobile })),
      location: {
        origin: 'http://127.0.0.1:4390',
        href: 'http://127.0.0.1:4390/',
        pathname: '/',
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: '4390',
      },
    };

    const h = createHarness();
    const store = createMinimalSidebarStore();
    const host = { nodeType: 1 } as HTMLDivElement;

    const render = () => {
      harnessBox.current = h;
      h.refIdx = 0;
      h.stateIdx = 0;
      h.effIdx = 0;
      const tree = Sidechat({ host, store, isEn: true })?.children;
      harnessBox.current = null;
      return tree;
    };

    let tree = render();
    if (opts.initialDraft) {
      const textarea = findElement(tree, (el) => el.type === 'textarea');
      expect(textarea).not.toBeNull();
      (textarea!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: opts.initialDraft } });
      tree = render();
    }

    return { tree, render, fetchMock, unmount: () => unmountHarness(h) };
  }

  it('renders the log in the sidebar host without opening a second dialog', () => {
    const { tree, unmount } = mountSidechat({ mobile: true });
    expect(findElement(tree, el => el.props.role === 'log')).not.toBeNull();
    expect(findElement(tree, el => el.type === 'dialog')).toBeNull();
    unmount();
  });

  it('allows plain Enter newline on mobile touch viewports while Ctrl+Enter submits', () => {
    const { tree, fetchMock, unmount } = mountSidechat({ mobile: true, initialDraft: 'hello mobile' });
    const textarea = findElement(tree, (el) => el.type === 'textarea')!;
    const onKeyDown = textarea.props.onKeyDown as (e: Record<string, unknown>) => void;

    const plainPrevent = vi.fn();
    onKeyDown({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault: plainPrevent,
    });
    expect(plainPrevent).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    const ctrlPrevent = vi.fn();
    onKeyDown({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: true,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault: ctrlPrevent,
    });
    expect(ctrlPrevent).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('keeps desktop Enter-to-send, Shift+Enter newline, and suppresses post-compositionend trailing Enter', () => {
    const { tree, fetchMock, unmount } = mountSidechat({ mobile: false, initialDraft: 'hello desktop' });
    const textarea = findElement(tree, (el) => el.type === 'textarea')!;
    const onCompositionStart = textarea.props.onCompositionStart as () => void;
    const onCompositionEnd = textarea.props.onCompositionEnd as (e?: { timeStamp?: number }) => void;
    const onKeyDown = textarea.props.onKeyDown as (e: Record<string, unknown>) => void;

    // Trailing Enter within post-compositionend window must not submit
    onCompositionStart();
    onCompositionEnd({ timeStamp: 1000 });
    const imePrevent = vi.fn();
    onKeyDown({
      key: 'Enter',
      timeStamp: 1020,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault: imePrevent,
    });
    expect(imePrevent).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Shift+Enter inserts newline without submitting
    const shiftPrevent = vi.fn();
    onKeyDown({
      key: 'Enter',
      timeStamp: 1300,
      shiftKey: true,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault: shiftPrevent,
    });
    expect(shiftPrevent).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Plain Enter on desktop submits
    const desktopPrevent = vi.fn();
    onKeyDown({
      key: 'Enter',
      timeStamp: 1500,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault: desktopPrevent,
    });
    expect(desktopPrevent).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe('Visual viewport CSS rules for mobile context sheet and Sidechat', () => {
  it('lifts the mobile sheet and chat drawer with --vv-bottom-inset and --vvh', () => {
    const ctxCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/context-sidebar.css'), 'utf8');
    const mobileSheetBlock = ctxCss.match(/\.osmat-context-sidebar\.is-mobile-sheet\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(mobileSheetBlock).toContain('bottom: var(--vv-bottom-inset, 0px)');
    expect(mobileSheetBlock).toContain('max-height: min(80dvh, calc(var(--vvh, 100dvh) - var(--safe-top, 0px) - 16px))');
    expect(mobileSheetBlock).not.toContain('!important');

    const drawer = ctxCss.match(/\.osmat-context-sidebar\.is-chat-drawer\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(drawer).toContain('var(--vv-bottom-inset, 0px)');
    expect(drawer).toContain('height: var(--vvh, calc(100dvh / var(--osmat-css-zoom, 1)))');
    expect(drawer).toContain('padding-top: var(--safe-top)');
    expect(drawer).not.toContain('!important');
  });
});

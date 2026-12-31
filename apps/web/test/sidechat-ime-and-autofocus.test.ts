/**
 * Behavioral regression tests for Sidechat CJK IME guard, mobile Enter-to-newline,
 * modifier/repeat guards, desktop autofocus, and OsmatContextSidebar focus handoff/return.
 * Author: Tanner
 */
import type { Context, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  kind: 'layout' | 'effect';
  deps?: unknown[];
  cb: () => void | (() => void);
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const fetchProductJsonMock = vi.hoisted(() => vi.fn());

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (kind: 'layout' | 'effect', cb: () => void | (() => void), deps?: unknown[]) => {
    const h = harnessBox.current;
    if (!h) return kind === 'layout' ? actual.useLayoutEffect(cb, deps) : actual.useEffect(cb, deps);
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { kind, deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useState: <T,>(init: T | (() => T)) => {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (harnessBox.current ? fn() : actual.useMemo(fn, deps)),
    useEffect: (cb: () => void | (() => void), deps?: unknown[]) => scheduleEffect('effect', cb, deps),
    useLayoutEffect: (cb: () => void | (() => void), deps?: unknown[]) => scheduleEffect('layout', cb, deps),
    useContext: <T,>(ctx: Context<T>) => {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (children: ReactNode) => children,
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    fetchProductJson: (...args: unknown[]) => fetchProductJsonMock(...args),
    resolveHubApiUrl: (path: string) => `http://127.0.0.1:4390${path}`,
  };
});

import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { Sidechat } from '../src/components/Sidechat';
import { I18nContext, getMessages } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';
import {
  FakeNode,
  attachRef,
  findElement,
  installFakeDocument,
  makeKeyEvent,
} from './a11y-sidebar-test-helpers';

class FakeButton extends FakeNode {
  disabled = false;
  constructor(attrs: Record<string, string> = {}) {
    super('button', attrs);
  }
}

class FakePanelNode extends FakeNode {
  classList = { add: vi.fn(), remove: vi.fn() };
}

function createHarness(locale: 'zh' | 'en' = 'en'): HookHarness {
  return { locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessBox.current;
  harnessBox.current = h;
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = prev;
  }
}

function flushEffects(h: HookHarness, kind?: 'layout' | 'effect'): void {
  for (const eff of h.effects) {
    if (!eff.pending || (kind && eff.kind !== kind)) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    rightSidebarOpen: true,
    rightSidebarTab: 'sidechat',
    rightSidebarWidth: 360,
    setRightSidebarOpen: vi.fn(),
    setRightSidebarWidth: vi.fn(),
    activeSession: null,
    checkpoints: [],
    streamingRun: null,
    selectedWorkspacePath: '',
    ...overrides,
  } as unknown as OsmatProductStore;
}

function stubViewportMedia(mobileOrCoarse: boolean) {
  vi.stubGlobal('window', {
    matchMedia: vi.fn().mockReturnValue({ matches: mobileOrCoarse }),
  });
}

function renderSidechatWithDraft(options: {
  draft: string;
  isMobile?: boolean;
  host?: HTMLDivElement | null;
}) {
  const h = createHarness('en');
  const host = options.host === undefined ? ({} as HTMLDivElement) : options.host;
  const store = makeStore();
  const textareaNode = new FakeNode('textarea');

  const renderOnce = () => {
    const tree = renderWithHarness(h, () =>
      Sidechat({ host, store, isEn: true, isMobile: options.isMobile }),
    );
    const textarea = findElement(tree, (el) => el.type === 'textarea');
    if (textarea) attachRef(textarea, textareaNode);
    return { tree, textarea };
  };

  let rendered = renderOnce();
  flushEffects(h);
  if (rendered.textarea && options.draft) {
    (rendered.textarea.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: options.draft },
    });
    rendered = renderOnce();
    flushEffects(h);
  }
  return { h, store, textareaNode, renderOnce, getTextarea: () => rendered.textarea! };
}

afterEach(() => {
  harnessBox.current = null;
  fetchProductJsonMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Sidechat IME composition, mobile Enter, and modifier/repeat guards', () => {
  it('blocks post-compositionend confirming Enter within 100ms and allows subsequent Enter to submit', async () => {
    stubViewportMedia(false);
    fetchProductJsonMock.mockResolvedValue({ ok: true, status: 200, data: { text: 'Answer' } });

    const { getTextarea } = renderSidechatWithDraft({ draft: '你好世界', isMobile: false });
    const textarea = getTextarea();
    const onCompositionStart = textarea.props.onCompositionStart as () => void;
    const onCompositionEnd = textarea.props.onCompositionEnd as (ev: { timeStamp: number }) => void;
    const onKeyDown = textarea.props.onKeyDown as (ev: unknown) => void;

    // Safari / WebKit / Android WebView sequence: compositionstart -> compositionend -> keydown(Enter) 10ms later
    onCompositionStart();
    onCompositionEnd({ timeStamp: 1000 });

    const confirmingEnter = makeKeyEvent('Enter', {
      timeStamp: 1010,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
    });
    onKeyDown(confirmingEnter);
    expect(confirmingEnter.preventDefault).not.toHaveBeenCalled();
    expect(fetchProductJsonMock).not.toHaveBeenCalled();

    // Pressing Enter again after composition ends submits the complete question on desktop
    const submitEnter = makeKeyEvent('Enter', {
      timeStamp: 1040,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
    });
    onKeyDown(submitEnter);
    expect(submitEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(fetchProductJsonMock).toHaveBeenCalledTimes(1);
    expect(fetchProductJsonMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:4390/v1/sidechat');
  });

  it('blocks Process, isComposing, keyCode 229, Shift+Enter, Alt+Enter, and repeat Enter', () => {
    stubViewportMedia(false);
    fetchProductJsonMock.mockResolvedValue({ ok: true, status: 200, data: { text: 'Answer' } });

    const { getTextarea } = renderSidechatWithDraft({ draft: 'Check guards', isMobile: false });
    const onKeyDown = getTextarea().props.onKeyDown as (ev: unknown) => void;

    const nonSubmittingEvents = [
      makeKeyEvent('Process', { nativeEvent: { isComposing: false, keyCode: 0 } }),
      makeKeyEvent('Enter', { nativeEvent: { isComposing: true, keyCode: 13 } }),
      makeKeyEvent('Enter', { nativeEvent: { isComposing: false, keyCode: 229 } }),
      makeKeyEvent('Enter', { shiftKey: true, nativeEvent: { isComposing: false, keyCode: 13 } }),
      makeKeyEvent('Enter', { altKey: true, nativeEvent: { isComposing: false, keyCode: 13 } }),
    ];

    for (const ev of nonSubmittingEvents) {
      onKeyDown(ev);
      expect(ev.preventDefault).not.toHaveBeenCalled();
    }

    const repeatEnter = makeKeyEvent('Enter', {
      repeat: true,
      shiftKey: false,
      altKey: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
    });
    onKeyDown(repeatEnter);
    expect(repeatEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(fetchProductJsonMock).not.toHaveBeenCalled();
  });

  it('inserts newline on mobile plain Enter and submits once on Ctrl+Enter or Meta+Enter', () => {
    stubViewportMedia(true);
    fetchProductJsonMock.mockResolvedValue({ ok: true, status: 200, data: { text: 'Mobile reply' } });

    const first = renderSidechatWithDraft({ draft: 'Line one', isMobile: true });
    const onKeyDown1 = first.getTextarea().props.onKeyDown as (ev: unknown) => void;

    const plainEnter = makeKeyEvent('Enter', {
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
    });
    onKeyDown1(plainEnter);
    expect(plainEnter.preventDefault).not.toHaveBeenCalled();
    expect(fetchProductJsonMock).not.toHaveBeenCalled();

    const ctrlEnter = makeKeyEvent('Enter', {
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
    });
    onKeyDown1(ctrlEnter);
    expect(ctrlEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(fetchProductJsonMock).toHaveBeenCalledTimes(1);

    fetchProductJsonMock.mockClear();

    const second = renderSidechatWithDraft({ draft: 'Line two', isMobile: true });
    const onKeyDown2 = second.getTextarea().props.onKeyDown as (ev: unknown) => void;
    const metaEnter = makeKeyEvent('Enter', {
      ctrlKey: false,
      metaKey: true,
      shiftKey: false,
      altKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
    });
    onKeyDown2(metaEnter);
    expect(metaEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(fetchProductJsonMock).toHaveBeenCalledTimes(1);
  });
});

describe('Sidechat desktop autofocus and OsmatContextSidebar focus handoff/return', () => {
  it('focuses Sidechat textarea on desktop without sidebar stealing focus back, and restores trigger focus on close', () => {
    stubViewportMedia(false);
    const doc = installFakeDocument();
    vi.stubGlobal('HTMLButtonElement', FakeButton);

    const rafQueue: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const triggerBtn = new FakeButton({ class: 'session-sidechat-btn' });
    const asideNode = new FakePanelNode('aside', { id: 'osmat-context-sidebar' });
    const hostNode = new FakeNode('div', { class: 'sidechat' });
    const textareaNode = new FakeNode('textarea');
    hostNode.append(textareaNode);
    asideNode.append(hostNode);
    doc.body.append(triggerBtn, asideNode);
    triggerBtn.focus();
    expect(doc.activeElement).toBe(triggerBtn);

    const sidebarHarness = createHarness('en');
    const sidechatHarness = createHarness('en');
    let sidechatHost: HTMLDivElement | null = null;
    const store = makeStore({ rightSidebarOpen: true, rightSidebarTab: 'sidechat' });

    const renderSidebar = (open: boolean) => {
      store.rightSidebarOpen = open;
      const tree = renderWithHarness(sidebarHarness, () =>
        OsmatContextSidebar({
          store,
          isMobile: false,
          setSidechatHost: (el) => { sidechatHost = el; },
        }),
      );
      const asideEl = findElement(tree, (el) => el.type === 'aside' && el.props.id === 'osmat-context-sidebar');
      if (asideEl) attachRef(asideEl, asideNode);
      const hostEl = findElement(tree, (el) => el.type === 'div' && el.props.className === 'sidechat');
      if (hostEl) attachRef(hostEl, hostNode);
      return tree;
    };

    const renderSidechat = () => {
      const tree = renderWithHarness(sidechatHarness, () =>
        Sidechat({ host: sidechatHost, store, isEn: true, isMobile: false }),
      );
      const textareaEl = findElement(tree, (el) => el.type === 'textarea');
      if (textareaEl) attachRef(textareaEl, textareaNode);
      return tree;
    };

    // Open sidebar -> captures triggerBtn and enters panel before Sidechat mounts into portal host
    renderSidebar(true);
    flushEffects(sidebarHarness);
    expect(sidechatHost).toBe(hostNode as unknown as HTMLDivElement);
    expect(doc.activeElement).toBe(asideNode);
    expect(asideNode.focusCalls).toBe(1);

    // Sidechat mounts into host and autofocuses textarea on desktop
    renderSidechat();
    flushEffects(sidechatHarness);
    expect(doc.activeElement).toBe(textareaNode);
    expect(textareaNode.focusCalls).toBe(1);

    // Re-running sidebar passive focus effect while focus is already inside textarea must not steal focus back
    const lastSidebarEffect = sidebarHarness.effects[sidebarHarness.effects.length - 1];
    lastSidebarEffect?.cb();
    expect(doc.activeElement).toBe(textareaNode);
    expect(asideNode.focusCalls).toBe(1);

    // Close sidebar while focus is in textarea -> simulates DOM unmount and restores trigger focus
    renderSidebar(false);
    flushEffects(sidebarHarness);
    asideNode.isConnected = false;
    doc.activeElement = doc.body;
    while (rafQueue.length) rafQueue.shift()!();
    expect(doc.activeElement).toBe(triggerBtn);
  });

  it('keeps focus on dialog container on mobile when canAutoFocusInput() is false and does not steal external focus on close', () => {
    stubViewportMedia(true);
    const doc = installFakeDocument();
    vi.stubGlobal('HTMLButtonElement', FakeButton);

    const rafQueue: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const triggerBtn = new FakeButton({ class: 'session-sidechat-btn' });
    const outsideBtn = new FakeButton({ class: 'outside-control' });
    const panelNode = new FakePanelNode('div', { id: 'osmat-context-sidebar' });
    const hostNode = new FakeNode('div', { class: 'sidechat' });
    const textareaNode = new FakeNode('textarea');
    hostNode.append(textareaNode);
    panelNode.append(hostNode);
    doc.body.append(triggerBtn, outsideBtn, panelNode);
    triggerBtn.focus();

    const sidebarHarness = createHarness('en');
    const sidechatHarness = createHarness('en');
    let sidechatHost: HTMLDivElement | null = null;
    const store = makeStore({ rightSidebarOpen: true, rightSidebarTab: 'sidechat' });

    const renderSidebar = (open: boolean) => {
      store.rightSidebarOpen = open;
      const tree = renderWithHarness(sidebarHarness, () =>
        OsmatContextSidebar({
          store,
          isMobile: true,
          setSidechatHost: (el) => { sidechatHost = el; },
        }),
      );
      const panelEl = findElement(tree, (el) => el.type === 'div' && el.props.id === 'osmat-context-sidebar');
      if (panelEl) attachRef(panelEl, panelNode);
      const hostEl = findElement(tree, (el) => el.type === 'div' && el.props.className === 'sidechat');
      if (hostEl) attachRef(hostEl, hostNode);
      return tree;
    };

    renderSidebar(true);
    flushEffects(sidebarHarness);
    expect(doc.activeElement).toBe(panelNode);

    const sidechatTree = renderWithHarness(sidechatHarness, () =>
      Sidechat({ host: sidechatHost, store, isEn: true, isMobile: true }),
    );
    const textareaEl = findElement(sidechatTree, (el) => el.type === 'textarea');
    if (textareaEl) attachRef(textareaEl, textareaNode);
    flushEffects(sidechatHarness);

    // Mobile must NOT autofocus textarea (avoids popping soft keyboard); focus remains on dialog panel
    expect(textareaNode.focusCalls).toBe(0);
    expect(doc.activeElement).toBe(panelNode);

    // Move focus outside the sidebar before closing -> closing must not steal focus back to trigger
    outsideBtn.focus();
    expect(doc.activeElement).toBe(outsideBtn);

    renderSidebar(false);
    flushEffects(sidebarHarness);
    panelNode.isConnected = false;
    while (rafQueue.length) rafQueue.shift()!();
    expect(doc.activeElement).toBe(outsideBtn);
  });
});

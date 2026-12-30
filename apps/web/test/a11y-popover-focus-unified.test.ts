/**
 * Behavioral regression tests for unified `useComposerPopoverFocus`:
 * - Submenu Escape returns to upper level first, second Escape closes and restores trigger button focus (`ComposerAddMenuPopover`).
 * - `ContextUsageButton` uses the same unified hook for focus entry, Escape dismissal, and trigger focus restoration.
 * - Container `tabIndex={-1}` fallback when a popover has no focusable child buttons.
 * - CJK IME composition events (`isComposing`, `keyCode === 229`, `key === 'Process'`) do not dismiss popovers.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cb: () => void | (() => void); cleanup?: () => void; pending: boolean }>;
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

let activeHarness: HookHarness | null = null;

function createHookHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  activeHarness = h;
  try { return fn(); } finally { activeHarness = null; }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = activeHarness!;
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    useState: (init: unknown) => {
      const h = activeHarness!;
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setState = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setState];
    },
    useRef: (init: unknown) => {
      const h = activeHarness!;
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T) => fn(),
    useId: () => 'test-a11y-id',
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  };
});

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return { ...actual, createPortal: (node: unknown) => node };
});

vi.mock('../src/i18n/messages', async () => {
  const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
  return { ...actual, useI18n: () => ({ locale: 'en' as const, setLocale: () => {}, t: actual.MESSAGES.en }) };
});

import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { ContextUsageButton } from '../src/components/ComposerContextRing';
import { useComposerPopoverFocus } from '../src/components/ComposerModelPopover';
import { ComposerAddMenuPopover } from '../src/components/ComposerToolsPopovers';
import { CdsSelect } from '../src/components/CdsSelect';
import type { OsmatProductStore } from '../src/types/product';

class FakeElement {
  readonly tagName: string;
  readonly props: Record<string, unknown>;
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly isConnected = true;
  open = false;
  returnValue = '';
  private readonly onFocus: (el: FakeElement) => void;

  constructor(tag: string, props: Record<string, unknown>, onFocus: (el: FakeElement) => void) {
    this.tagName = tag.toUpperCase();
    this.props = props;
    this.onFocus = onFocus;
  }
  showModal(): void { this.open = true; }
  close(): void { this.open = false; }
  get disabled(): boolean { return Boolean(this.props.disabled); }
  get hidden(): boolean { return Boolean(this.props.hidden); }
  get tabIndex(): number { return typeof this.props.tabIndex === 'number' ? this.props.tabIndex : -1; }
  hasAttribute(name: string): boolean {
    if (name === 'tabindex') return this.props.tabIndex !== undefined;
    return this.props[name] !== undefined;
  }
  append(...kids: FakeElement[]): this {
    for (const k of kids) { k.parentElement = this; this.children.push(k); }
    return this;
  }
  focus(): void { this.onFocus(this); }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const i = arr.indexOf(cb);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatch(type: string, event: Record<string, unknown>): void {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb(event);
  }
  getBoundingClientRect() { return { left: 40, top: 600, right: 160, bottom: 632, width: 120, height: 32 }; }
  closest() { return null; }
  querySelector<T = FakeElement>(selector: string): T | null { return this.querySelectorAll<T>(selector)[0] ?? null; }
  querySelectorAll<T = FakeElement>(selector: string): T[] {
    const parts = selector.split(',').map((s) => s.trim());
    const out: FakeElement[] = [];
    const matchesPart = (el: FakeElement, p: string): boolean => {
      if (p.includes(':not(:disabled)') && el.disabled) return false;
      const base = p.replace(':not(:disabled)', '');
      if (base.startsWith('button')) {
        if (el.tagName !== 'BUTTON') return false;
        const m = base.match(/\[([^=\]]+)="([^"]+)"\]/);
        if (m) return String(el.props[m[1]!] ?? '') === m[2];
        return true;
      }
      if (base.startsWith('input')) {
        if (el.tagName !== 'INPUT') return false;
        const m = base.match(/\[type="([^"]+)"\]/);
        return !m || el.props.type === m[1];
      }
      return false;
    };
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (parts.some((p) => matchesPart(child, p))) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out as unknown as T[];
  }
}

function setupFakeDom() {
  let active: FakeElement | null = null;
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const makeEl = (tag: string, props: Record<string, unknown> = {}) => new FakeElement(tag, props, (el) => { active = el; });
  const fakeDoc = {
    documentElement: { style: {} },
    get activeElement() { return active; },
    addEventListener(type: string, cb: (ev: unknown) => void) {
      const arr = docListeners.get(type) ?? [];
      arr.push(cb);
      docListeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(cb);
      if (i >= 0) arr.splice(i, 1);
    },
  };
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { hostname: 'localhost', port: '4390', pathname: '/', search: '', protocol: 'http:', origin: 'http://localhost:4390', href: 'http://localhost:4390/' },
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    visualViewport: { width: 1280, height: 800, offsetTop: 0, addEventListener: () => {}, removeEventListener: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  };
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('window', fakeWin);
  return {
    makeEl,
    getActive: () => active,
    setActive: (el: FakeElement | null) => { active = el; },
  };
}

function buildFakeTree(node: unknown, makeEl: (tag: string, props?: Record<string, unknown>) => FakeElement): FakeElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    const frag = makeEl('div');
    for (const c of node) { const built = buildFakeTree(c, makeEl); if (built) frag.append(built); }
    return frag;
  }
  const el = node as ReactElement<Record<string, unknown> & { children?: unknown; ref?: { current: unknown } }>;
  if (typeof el.type === 'string') {
    const fake = makeEl(el.type, el.props ?? {});
    const refProp = el.props?.ref;
    if (refProp && typeof refProp === 'object') (refProp as { current: unknown }).current = fake;
    const appendChild = (c: unknown) => {
      if (Array.isArray(c)) {
        for (const nested of c) appendChild(nested);
        return;
      }
      const built = buildFakeTree(c, makeEl);
      if (built) fake.append(built);
    };
    const children = el.props?.children;
    if (children && typeof children === 'object') appendChild(children);
    return fake;
  }
  if ((typeof el.type === 'function' || typeof el.type === 'symbol') && el.props) {
    return buildFakeTree(el.props.children, makeEl);
  }
  return null;
}

function findNode(root: FakeElement | null, pred: (n: FakeElement) => boolean): FakeElement | null {
  if (!root) return null;
  if (pred(root)) return root;
  for (const child of root.children) {
    const found = findNode(child, pred);
    if (found) return found;
  }
  return null;
}

afterEach(() => {
  activeHarness = null;
  vi.unstubAllGlobals();
});

describe('Unified useComposerPopoverFocus regressions', () => {
  it('handles ComposerAddMenuPopover submenu Escape -> overview first, then second Escape closes and restores trigger focus', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const triggerBtn = makeEl('button');
    const triggerWrap = makeEl('div').append(triggerBtn);
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };
    const onClose = vi.fn();
    const store = {
      skills: [], checkpoints: [],
      listWorkspaceTree: vi.fn(async () => [{ path: 'README.md', isDir: false }]),
      readWorkspaceFile: vi.fn(async () => ({ ok: false })),
      openContextSidebar: vi.fn(), addQuote: vi.fn(), pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        ComposerAddMenuPopover({
          store, onTriggerFileUpload: () => {}, onTriggerPhotoUpload: () => {}, onOpenWorkspacePicker: () => {},
          isMobile: false, anchorRef: { current: triggerWrap as unknown as HTMLElement }, composerCardRef: cardRef, onClose,
        }),
      );
      const root = buildFakeTree(tree, makeEl);
      flushEffects(h);
      return root;
    };

    setActive(triggerBtn);
    let root = render();
    root = render(); // boxStyle measured on first flush
    const container = findNode(root, (n) => n.listeners.has('keydown'))!;
    expect(container).not.toBeNull();
    expect(container.contains(getActive())).toBe(true);

    // Enter 'files' submenu by clicking "Context Mentions" button
    const filesBtn = container.querySelectorAll<FakeElement>('button').find((b) =>
      JSON.stringify(b.props.children).includes('Context Mentions'),
    );
    expect(filesBtn).toBeDefined();
    (filesBtn!.props.onClick as () => void)();
    root = render();
    expect(findNode(root, (n) => n.props.className === 'composer-ws-browser')).not.toBeNull();
    expect(root!.contains(getActive())).toBe(true);

    // First Escape returns to overview submenu without closing popover
    const firstPrevent = vi.fn();
    findNode(root, (n) => n.listeners.has('keydown'))!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: firstPrevent });
    expect(firstPrevent).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    root = render();
    expect(findNode(root, (n) => n.props.className === 'composer-ws-browser')).toBeNull();
    expect(root!.contains(getActive())).toBe(true);

    // Second Escape closes popover and restores focus to trigger button on unmount
    const secondPrevent = vi.fn();
    findNode(root, (n) => n.listeners.has('keydown'))!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: secondPrevent });
    expect(secondPrevent).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    unmountHarness(h);
    expect(getActive()).toBe(triggerBtn);
  });

  it('unifies ContextUsageButton on useComposerPopoverFocus for focus entry, Escape close, and trigger restoration', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };
    const h = createHookHarness();
    let open = true;
    const onToggle = vi.fn(() => { open = !open; });
    let triggerBtn: FakeElement | null = null;

    const render = () => {
      const tree = renderWithHarness(h, () =>
        ContextUsageButton({
          open, onToggle, isEn: true, isMobile: false, card: cardRef,
          value: '12k / 200k', pct: 6, footnote: 'Estimated',
          children: { type: 'div', props: { children: 'Breakdown' } } as unknown as ReactElement,
        }),
      );
      const root = buildFakeTree(tree, makeEl);
      triggerBtn = findNode(root, (n) => n.props['data-composer-popover'] === 'context-trigger');
      flushEffects(h);
      return root;
    };

    let root = render();
    expect(triggerBtn).not.toBeNull();
    setActive(triggerBtn);
    root = render(); // style measured -> portal mounted
    const panel = findNode(root, (n) => n.props['data-composer-popover'] === 'context');
    expect(panel).not.toBeNull();
    expect(panel!.contains(getActive())).toBe(true);

    const preventDefault = vi.fn();
    panel!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledTimes(1);
    render();
    expect(getActive()).toBe(triggerBtn);
    unmountHarness(h);
  });

  it('falls back to tabindex=-1 container focus when empty and ignores CJK IME composing Escape', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const triggerBtn = makeEl('button');
    const emptyPanel = makeEl('div', { tabIndex: -1 });
    setActive(triggerBtn);

    const h = createHookHarness();
    let open = true;
    const onEscape = vi.fn(() => { open = false; });
    const containerRef = { current: emptyPanel as unknown as HTMLElement };
    const triggerRef = { current: triggerBtn as unknown as HTMLElement };

    const render = () => {
      renderWithHarness(h, () => useComposerPopoverFocus({ open, ready: true, containerRef, triggerRef, onEscape }));
      flushEffects(h);
    };

    render();
    expect(getActive()).toBe(emptyPanel);

    // IME composing events must NOT trigger Escape dismissal
    emptyPanel.dispatch('keydown', { key: 'Escape', isComposing: true, preventDefault: vi.fn() });
    emptyPanel.dispatch('keydown', { key: 'Process', preventDefault: vi.fn() });
    emptyPanel.dispatch('keydown', { key: 'Escape', keyCode: 229, preventDefault: vi.fn() });
    expect(onEscape).not.toHaveBeenCalled();

    // Non-composing Escape closes and restores trigger focus
    emptyPanel.dispatch('keydown', { key: 'Escape', isComposing: false, preventDefault: vi.fn() });
    expect(onEscape).toHaveBeenCalledTimes(1);
    render();
    expect(getActive()).toBe(triggerBtn);
    unmountHarness(h);
  });

  it('renders CommandPaletteModal cross-session message hits in role=group with messages label, snippet highlight, and combobox ARIA', async () => {
    const { makeEl } = setupFakeDom();
    const originalFetch = globalThis.fetch;
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
        ok: true,
        query: 'SQLite',
        hits: [
          {
            sessionId: 'sess-9',
            title: 'Search Index Notes',
            updatedAt: '2026-12-23T15:00:00.000Z',
            snippet: 'Use SQLite FTS5 virtual table',
            entryId: 'entry-42',
          },
        ],
        count: 1,
        offset: 0,
        limit: 20,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;

      const jumpToSessionEntry = vi.fn(async () => true);
      const store = {
        commandPaletteOpen: true,
        connectionMode: 'server-hub',
        hostCapabilities: { platform: 'windows', workspaceRoot: '/tmp/osmat' },
        sessions: [],
        skills: [],
        checkpoints: [],
        setCommandPaletteOpen: vi.fn(),
        setActivePage: vi.fn(),
        selectSession: vi.fn(),
        jumpToSessionEntry,
        openContextSidebar: vi.fn(),
        openWelcome: vi.fn(),
        setSettingsOpen: vi.fn(),
      } as unknown as OsmatProductStore;

      const h = createHookHarness();
      const render = () => {
        const tree = renderWithHarness(h, () =>
          CommandPaletteModal({ store, themeMode: 'light', onToggleQuickTheme: () => {} }),
        );
        const root = buildFakeTree(tree, makeEl);
        flushEffects(h);
        return root;
      };

      let root = render();
      const input = findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!;
      (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'SQLite' } });
      render();
      await vi.advanceTimersByTimeAsync(250);
      root = render();

      const updatedInput = findNode(root, (n) => n.tagName === 'INPUT' && n.props.type === 'search')!;
      const listbox = findNode(root, (n) => n.props.role === 'listbox')!;
      expect(updatedInput.props.role).toBe('combobox');
      expect(updatedInput.props['aria-expanded']).toBe(true);
      expect(updatedInput.props['aria-controls']).toBe(listbox.props.id);

      const msgGroup = listbox.children.find((g) => g.props.role === 'group' && String(g.props['aria-labelledby']).includes('-grp-messages-'));
      expect(msgGroup).toBeDefined();
      const groupLabel = msgGroup!.children[0];
      expect(groupLabel?.props.id).toBe(msgGroup!.props['aria-labelledby']);
      expect(groupLabel?.props.role).toBe('presentation');
      expect(groupLabel?.props.children).toBe('Message matches');

      const msgOption = msgGroup!.children[1];
      expect(msgOption?.tagName).toBe('BUTTON');
      expect(msgOption?.props.role).toBe('option');
      expect(String(msgOption?.props.className)).toContain('cmdk-item-with-snippet');
      expect(updatedInput.props['aria-activedescendant']).toBe(msgOption?.props.id);

      const markEl = findNode(msgOption!, (n) => n.tagName === 'MARK');
      expect(markEl?.props.children).toBe('SQLite');

      (msgOption!.props.onClick as () => void)();
      expect(jumpToSessionEntry).toHaveBeenCalledWith('sess-9', 'entry-42', 'SQLite');
      unmountHarness(h);
    } finally {
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });
});


it('keeps dropdown aria focus in range when options shrink', () => {
  const { makeEl } = setupFakeDom();
  const h = createHookHarness();
  const onChange = vi.fn();
  const options = ['all', 'b', 'c', 'd'].map(value => ({ value, label: value }));
  const render = (rows = options) => {
    const tree = renderWithHarness(h, () => CdsSelect({ value:'all', options: rows, onChange, label: 'Devices' }));
    const root = buildFakeTree(tree, makeEl);
    flushEffects(h);
    return findNode(root, node => node.props.role === 'combobox')!;
  };
  let trigger = render();
  (trigger.props.onClick as () => void)();
  trigger = render();
  (trigger.props.onKeyDown as (e: unknown) => void)({key:'End', preventDefault:vi.fn()});
  expect(render().props['aria-activedescendant']).toBe('test-a11y-id-opt-3');
  trigger = render(options.slice(0,2));
  expect(trigger.props['aria-activedescendant']).toBe('test-a11y-id-opt-0');
  (trigger.props.onKeyDown as (e: unknown) => void)({key:'Enter', preventDefault:vi.fn()});
  expect(onChange).toHaveBeenCalledWith('all');
  unmountHarness(h);
});

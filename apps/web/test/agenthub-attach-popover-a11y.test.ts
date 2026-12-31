/**
 * Behavioral accessibility regression tests for AgentHubComposerPopover attach mode
 * and MemoryDraftItem (`agenthub-attach-popover-a11y.test.ts`).
 * Covers WCAG 2.2 SC 4.1.2 (valid dialog + named scrollable region semantics, no invalid
 * menu children) and SC 2.1.1 (keyboard focus, button arrow navigation, non-intercepted
 * arrow scrolling inside ScrollableCodeRegion, and Escape focus restoration).
 * Author: Tanner
 */
import { Fragment, type ReactElement } from 'react';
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

const mockConnection = vi.hoisted(() => ({
  mode: 'server-hub' as 'server-hub' | 'android-standalone' | 'gateway',
}));
const mockFetchProductJson = vi.hoisted(() =>
  vi.fn<(url: string) => Promise<{ ok: boolean; data?: { memory?: { text?: string } } }>>(),
);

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
    useId: () => 'test-attach-a11y-id',
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  };
});

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return { ...actual, createPortal: (node: unknown) => node };
});

vi.mock('../src/state/productApiClient', () => ({
  getActiveConnectionInfo: () => ({ mode: mockConnection.mode }),
  resolveHubApiUrl: (path: string) => path,
  fetchProductJson: (url: string) => mockFetchProductJson(url),
}));

import { AgentHubComposerPopover } from '../src/components/ComposerRemoteControls';

class FakeElement {
  readonly tagName: string;
  props: Record<string, unknown>;
  readonly children: FakeElement[] = [];
  readonly textParts: string[] = [];
  parentElement: FakeElement | null = null;
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  readonly isConnected = true;
  private readonly onFocus: (el: FakeElement) => void;

  constructor(tag: string, props: Record<string, unknown>, onFocus: (el: FakeElement) => void) {
    this.tagName = tag.toUpperCase();
    this.props = props;
    this.onFocus = onFocus;
  }
  get disabled(): boolean { return Boolean(this.props.disabled); }
  get hidden(): boolean { return Boolean(this.props.hidden); }
  get tabIndex(): number { return typeof this.props.tabIndex === 'number' ? this.props.tabIndex : -1; }
  get textContent(): string {
    return [...this.textParts, ...this.children.map((c) => c.textContent)].join('');
  }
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
        return !m || String(el.props[m[1]!] ?? '') === m[2];
      }
      if (base.startsWith('[role="')) {
        const m = base.match(/\[role="([^"]+)"\]/);
        return Boolean(m && el.props.role === m[1]);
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
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', {
    body: {},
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
  });
  return {
    makeEl,
    getActive: () => active,
    setActive: (el: FakeElement | null) => { active = el; },
  };
}

function buildFakeTree(
  node: unknown,
  makeEl: (tag: string, props?: Record<string, unknown>) => FakeElement,
): FakeElement[] {
  if (node == null || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [];
  if (Array.isArray(node)) {
    return node.flatMap((child) => buildFakeTree(child, makeEl));
  }
  if (typeof node !== 'object') return [];
  const el = node as ReactElement<Record<string, unknown> & { children?: unknown; ref?: { current: unknown } }>;
  if (el.type === Fragment) {
    return buildFakeTree(el.props?.children, makeEl);
  }
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {});
    return buildFakeTree(rendered, makeEl);
  }
  if (typeof el.type === 'string') {
    const refProp = el.props?.ref;
    const existing = refProp && typeof refProp === 'object' ? (refProp as { current: unknown }).current : null;
    let fake: FakeElement;
    if (existing instanceof FakeElement && existing.tagName === el.type.toUpperCase()) {
      fake = existing;
      fake.props = { ...(el.props ?? {}) };
      fake.children.length = 0;
      fake.textParts.length = 0;
    } else {
      fake = makeEl(el.type, el.props ?? {});
      if (refProp && typeof refProp === 'object') (refProp as { current: unknown }).current = fake;
    }
    const collectChildren = (c: unknown) => {
      if (c == null || typeof c === 'boolean') return;
      if (typeof c === 'string' || typeof c === 'number') {
        fake.textParts.push(String(c));
        return;
      }
      if (Array.isArray(c)) {
        for (const nested of c) collectChildren(nested);
        return;
      }
      for (const built of buildFakeTree(c, makeEl)) fake.append(built);
    };
    collectChildren(el.props?.children);
    return [fake];
  }
  return [];
}

function collectAll(root: FakeElement): FakeElement[] {
  return [root, ...root.children.flatMap(collectAll)];
}

afterEach(() => {
  vi.unstubAllGlobals();
  mockFetchProductJson.mockReset();
  mockConnection.mode = 'server-hub';
});

describe('AgentHubComposerPopover attach dialog & ScrollableCodeRegion a11y', () => {
  it('renders attach popover as role="dialog" with tabIndex={-1} and no menuitem roles, while keeping perm as role="menu"', () => {
    const { makeEl } = setupFakeDom();
    const hAttach = createHookHarness();
    const attachRef = { current: null as HTMLDivElement | null };

    const attachRoot = renderWithHarness(hAttach, () =>
      buildFakeTree(
        AgentHubComposerPopover({
          openPopover: 'attach',
          popoverRef: attachRef,
          popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
          isEn: true,
          permissionMode: 'auto',
          onUploadImages: () => {},
          onUploadFiles: () => {},
          memoryWorkspace: '/workspace/demo',
          onInsertMemory: () => {},
          onOpenSlash: () => {},
          onStop: () => {},
          onSelectPermission: () => {},
          onClose: () => {},
        }),
        makeEl,
      )[0]!,
    );
    flushEffects(hAttach);

    expect(attachRoot.props.role).toBe('dialog');
    expect(attachRoot.props.tabIndex).toBe(-1);
    expect(attachRoot.props.onKeyDown).toBeUndefined();
    expect(attachRoot.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
    expect(attachRoot.querySelectorAll('button')).toHaveLength(5);
    unmountHarness(hAttach);

    const hPerm = createHookHarness();
    const permRef = { current: null as HTMLDivElement | null };
    const permRoot = renderWithHarness(hPerm, () =>
      buildFakeTree(
        AgentHubComposerPopover({
          openPopover: 'perm',
          popoverRef: permRef,
          popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
          isEn: true,
          permissionMode: 'auto',
          onUploadImages: () => {},
          onUploadFiles: () => {},
          onSelectPermission: () => {},
          onClose: () => {},
        }),
        makeEl,
      )[0]!,
    );
    flushEffects(hPerm);

    expect(permRoot.props.role).toBe('menu');
    expect(typeof permRoot.props.onKeyDown).toBe('function');
    expect(permRoot.querySelectorAll('[role="menuitemradio"]').length).toBeGreaterThan(0);
    unmountHarness(hPerm);
  });

  it('mounts ScrollableCodeRegion with localized aria-label when memory summary loads, and skips arrow interception while focused', async () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const triggerBtn = makeEl('button');
    const popoverRef = { current: null as HTMLDivElement | null };
    const insertSpy = vi.fn();
    let openPopover: 'attach' | 'perm' | null = 'attach';
    const onClose = vi.fn(() => { openPopover = null; });

    mockFetchProductJson.mockResolvedValueOnce({
      ok: true,
      data: { memory: { text: 'Line 1\nLine 2\nLong memory summary content.' } },
    });

    const h = createHookHarness();
    const renderPopover = (isEn = true) => {
      const root = renderWithHarness(h, () =>
        buildFakeTree(
          AgentHubComposerPopover({
            openPopover,
            popoverRef,
            triggerRef: { current: triggerBtn as unknown as HTMLElement },
            popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
            isEn,
            permissionMode: 'auto',
            onUploadImages: () => {},
            onUploadFiles: () => {},
            memoryWorkspace: '/workspace/demo',
            onInsertMemory: insertSpy,
            onOpenSlash: () => {},
            onSelectPermission: () => {},
            onClose,
          }),
          makeEl,
        )[0] ?? null,
      );
      flushEffects(h);
      return root;
    };

    setActive(triggerBtn);
    const initialRoot = renderPopover(true)!;
    const initialButtons = initialRoot.querySelectorAll('button');
    expect(getActive()).toBe(initialButtons[0]);

    // ArrowDown on button moves focus via useComposerPopoverFocus
    const arrowDownOnBtn = vi.fn();
    initialRoot.dispatch('keydown', { key: 'ArrowDown', target: initialButtons[0], preventDefault: arrowDownOnBtn });
    expect(arrowDownOnBtn).toHaveBeenCalledTimes(1);
    expect(getActive()).toBe(initialButtons[1]);

    // Trigger memory summary load
    const summaryBtn = initialButtons.find((b) => b.textContent.includes('Workspace summary'))!;
    expect(summaryBtn).toBeDefined();
    (summaryBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    const loadedRoot = renderPopover(true)!;
    const region = collectAll(loadedRoot).find((el) => el.props.role === 'region');
    expect(region).toBeDefined();
    expect(region!.tagName).toBe('DIV');
    expect(region!.props.tabIndex).toBe(0);
    expect(region!.props.className).toBe('scrollable-code-region');
    expect(region!.props['aria-label']).toBe('Workspace summary preview');
    expect(region!.props.style).toEqual({
      maxHeight: 140,
      overflow: 'auto',
      overflowWrap: 'anywhere',
      padding: 8,
    });
    expect(region!.textContent).toBe('Line 1\nLine 2\nLong memory summary content.');
    expect(loadedRoot.querySelectorAll('[role="menuitem"]')).toHaveLength(0);

    // Focus the scrollable preview region: ArrowDown/ArrowUp must NOT be intercepted so native scrolling works
    region!.focus();
    expect(getActive()).toBe(region);
    const arrowDownOnRegion = vi.fn();
    const arrowUpOnRegion = vi.fn();
    loadedRoot.dispatch('keydown', { key: 'ArrowDown', target: region, preventDefault: arrowDownOnRegion });
    loadedRoot.dispatch('keydown', { key: 'ArrowUp', target: region, preventDefault: arrowUpOnRegion });
    expect(arrowDownOnRegion).not.toHaveBeenCalled();
    expect(arrowUpOnRegion).not.toHaveBeenCalled();
    expect(getActive()).toBe(region);

    // Insert into draft button still works
    const insertBtn = loadedRoot.querySelectorAll('button').find((b) => b.textContent.includes('Insert into draft'))!;
    (insertBtn.props.onClick as () => void)();
    expect(insertSpy).toHaveBeenCalledWith('Workspace summary\nLine 1\nLine 2\nLong memory summary content.');

    // Escape from the focused ScrollableCodeRegion closes popover and restores focus to attach trigger
    const escPrevent = vi.fn();
    loadedRoot.dispatch('keydown', { key: 'Escape', target: region, preventDefault: escPrevent });
    expect(escPrevent).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openPopover).toBeNull();

    renderPopover(true);
    expect(getActive()).toBe(triggerBtn);
    unmountHarness(h);
  });

  it.each([
    ['empty', { ok: true, data: { memory: { text: '' } } }],
    ['failed', { ok: false }],
  ] as const)('labels the phone preview in Chinese and discards stale results on %s refresh', async (_, refresh) => {
    const { makeEl } = setupFakeDom();
    mockConnection.mode = 'android-standalone';
    const success = { ok: true, data: { memory: { text: '手机端摘要正文' } } };
    const previous = Promise.withResolvers<typeof success>();
    mockFetchProductJson
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce(success)
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(refresh);

    const h = createHookHarness();
    const popoverRef = { current: null as HTMLDivElement | null };
    const renderZh = () => {
      const root = renderWithHarness(h, () =>
        buildFakeTree(
          AgentHubComposerPopover({
            openPopover: 'attach',
            popoverRef,
            popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
            isEn: false,
            permissionMode: 'auto',
            onUploadImages: () => {},
            onUploadFiles: () => {},
            onInsertMemory: () => {},
            onSelectPermission: () => {},
            onClose: () => {},
          }),
          makeEl,
        )[0]!,
      );
      flushEffects(h);
      return root;
    };

    const click = (root: FakeElement, label: string) => {
      const button = root.querySelectorAll('button').find((b) => b.textContent.includes(label))!;
      (button.props.onClick as () => void)();
    };
    click(renderZh(), '手机记忆摘要');
    await Promise.resolve();
    await Promise.resolve();

    const failedRoot = renderZh();
    expect(collectAll(failedRoot).find((el) => el.props.role === 'region')).toBeUndefined();
    expect(failedRoot.querySelectorAll('button').some((b) => b.textContent.includes('本机没有匹配的摘要'))).toBe(true);

    // Retry succeeds and renders localized Chinese aria-label
    click(failedRoot, '本机没有匹配的摘要');
    await Promise.resolve();
    await Promise.resolve();

    const loadedRoot = renderZh();
    const region = collectAll(loadedRoot).find((el) => el.props.role === 'region');
    expect(region).toBeDefined();
    expect(region!.props['aria-label']).toBe('手机记忆摘要预览');
    expect(region!.props.tabIndex).toBe(0);
    expect(loadedRoot.textContent).toContain('插入当前草稿');

    click(loadedRoot, '手机记忆摘要');
    const pending = renderZh();
    expect(pending.textContent).not.toMatch(/手机端摘要正文|插入当前草稿/);
    click(pending, '加载中');
    await Promise.resolve();
    await Promise.resolve();
    expect(renderZh().textContent).toContain('本机没有匹配的摘要');
    previous.resolve(success);
    await previous.promise;
    const refreshed = renderZh();
    expect(refreshed.textContent).toContain('本机没有匹配的摘要');
    expect(refreshed.textContent).not.toMatch(/手机端摘要正文|插入当前草稿/);
    unmountHarness(h);
  });
});

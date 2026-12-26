/**
 * Behavioral regression tests for composer preferences, popover focus, file picker, and lightbox:
 * 1. `rememberLocalMode` persists permission mode & strength profile for empty workspace (`""`, "No Project").
 * 2. `useComposerPopoverFocus` keeps the opening trigger when `triggerRef` flips on close render (`AgentHubComposerPopover`).
 * 3. `ComposerWorkspaceMenu` exposes `role="dialog"`, preserves desktop search focus, steps back on Escape, and restores anchor focus.
 * 4. `RemoteMessageImages` resets/clamps `activeIndex`, supports `ArrowLeft`/`ArrowRight`, and closes via Android Back (`useNativeModalDialog`).
 * 5. `ComposerAddMenuPopover` filters `!f.isDir` before slicing and `OsmatRemoteComposer` passes remote `workspaceLabel` during `activeRemoteLaunch`.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    return fn();
  } finally {
    activeHarness = prev;
  }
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
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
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
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useId() {
      return activeHarness ? `:r${activeHarness.cursor++}:` : actual.useId();
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || !Object.is(prev.deps?.[0], subscribe)) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        h.effects[idx] = { deps: [subscribe], cleanup: subscribe(() => {}) };
      }
      return getSnapshot();
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (children: unknown) => children };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return { ...actual, useI18n: () => ({ locale: 'en' as const, setLocale: () => {}, t: actual.MESSAGES.en }) };
});

import { AgentHubComposerPopover } from '../src/components/ComposerRemoteControls';
import { ComposerAddMenuPopover } from '../src/components/ComposerToolsPopovers';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { RemoteMessageImages } from '../src/components/RemoteMessageImages';
import { localComposerDefaults, readLocalMode, rememberLocalMode } from '../src/state/composerPreferences';
import type { OsmatProductStore } from '../src/types/product';
import { consumeTopOverlayBack, hasActiveOverlayBack } from '../src/utils/overlayBackStack';

class FakeElement {
  tagName: string;
  props: Record<string, unknown>;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  disabled: boolean;
  hidden: boolean;
  open = false;
  returnValue = '';
  tabIndex: number;
  isConnected = true;
  listeners = new Map<string, Set<(event: unknown) => void>>();
  private onFocusCb?: (el: FakeElement) => void;

  constructor(tagName: string, props: Record<string, unknown> = {}, onFocusCb?: (el: FakeElement) => void) {
    this.tagName = tagName.toUpperCase();
    this.props = props;
    this.disabled = Boolean(props.disabled);
    this.hidden = Boolean(props.hidden);
    this.tabIndex = typeof props.tabIndex === 'number'
      ? props.tabIndex
      : (this.tagName === 'BUTTON' || this.tagName === 'INPUT' ? 0 : -1);
    this.onFocusCb = onFocusCb;
  }

  hasAttribute(name: string): boolean {
    if (name === 'tabindex') return this.props.tabIndex !== undefined;
    return this.props[name] !== undefined;
  }

  setAttribute(name: string, value: string): void {
    this.props[name] = value;
    if (name === 'open') this.open = true;
  }

  removeAttribute(name: string): void {
    delete this.props[name];
    if (name === 'open') this.open = false;
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch('close', {});
  }

  append(...nodes: FakeElement[]): this {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  focus(): void {
    if (!this.disabled) this.onFocusCb?.(this);
  }

  contains(node: unknown): boolean {
    return node === this || this.children.some((child) => child.contains(node));
  }

  getBoundingClientRect() {
    return { left: 100, top: 600, width: 120, height: 32, right: 220, bottom: 632 };
  }

  closest() { return null; }

  addEventListener(type: string, fn: (event: unknown) => void) {
    (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(fn);
  }

  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown>) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  private matchesSimple(sel: string): boolean {
    const s = sel.trim();
    if (s === 'input[type="search"]:not(:disabled)') return this.tagName === 'INPUT' && this.props.type === 'search' && !this.disabled;
    if (s === 'input[type="range"]:not(:disabled)') return this.tagName === 'INPUT' && this.props.type === 'range' && !this.disabled;
    if (s === 'button:not(:disabled)') return this.tagName === 'BUTTON' && !this.disabled;
    const ariaMatch = s.match(/^button\[(aria-\w+)="true"\]:not\(:disabled\)$/);
    return Boolean(ariaMatch && this.tagName === 'BUTTON' && !this.disabled && String(this.props[ariaMatch[1]!]) === 'true');
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector.split(',').map((part) => part.trim());
    const matches: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (parts.some((part) => child.matchesSimple(part))) matches.push(child);
        walk(child);
      }
    };
    walk(this);
    return matches;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function setupFakeDom() {
  const docListeners = new Map<string, Set<(event: unknown) => void>>();
  const winListeners = new Map<string, Set<(event: unknown) => void>>();
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  let activeElement: FakeElement | null = null;
  const setActive = (el: FakeElement | null) => { activeElement = el; };
  const makeEl = (tag: string, props?: Record<string, unknown>) => new FakeElement(tag, props, setActive);

  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', {
    body: makeEl('body'),
    documentElement: { style: {} },
    get activeElement() { return activeElement; },
    addEventListener: (t: string, fn: (e: unknown) => void) => (docListeners.get(t) ?? docListeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => docListeners.get(t)?.delete(fn),
    querySelector: () => null,
  });
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: storage,
    sessionStorage: storage,
    getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    visualViewport: { width: 1280, height: 800, offsetTop: 0, addEventListener: () => {}, removeEventListener: () => {} },
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    addEventListener: (t: string, fn: (e: unknown) => void) => (winListeners.get(t) ?? winListeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => winListeners.get(t)?.delete(fn),
  });

  return { makeEl, getActive: () => activeElement, setActive, storageMap };
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) { for (const item of cur) walk(item); return; }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) results.push(el);
      if (el.props && 'children' in el.props) walk(el.props.children);
    }
  };
  walk(node);
  return results;
}

function extractText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const el = node as ReactElement<{ children?: unknown }>;
  return extractText(el.props?.children);
}

function buildFakeTree(
  node: unknown,
  makeEl: (tag: string, props?: Record<string, unknown>) => FakeElement,
): FakeElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    const wrapper = makeEl('div');
    for (const child of node) {
      const built = buildFakeTree(child, makeEl);
      if (built) wrapper.append(built);
    }
    return wrapper;
  }
  const el = node as ReactElement<Record<string, unknown>> & { ref?: { current: unknown } };
  if (typeof el.type === 'string') {
    const props = el.props ?? {};
    const fake = makeEl(el.type, props);
    const refObj = (props.ref ?? el.ref) as { current: unknown } | undefined;
    if (refObj && typeof refObj === 'object' && 'current' in refObj) refObj.current = fake;
    const appendChild = (c: unknown) => {
      if (Array.isArray(c)) { for (const nested of c) appendChild(nested); return; }
      const built = buildFakeTree(c, makeEl);
      if (built) fake.append(built);
    };
    if (props.children) appendChild(props.children);
    return fake;
  }
  if ((typeof el.type === 'function' || typeof el.type === 'symbol') && el.props) {
    return buildFakeTree(el.props.children, makeEl);
  }
  return null;
}

function findListeningContainer(node: FakeElement | null): FakeElement | null {
  if (!node) return null;
  if (node.listeners.has('keydown')) return node;
  for (const child of node.children) {
    const found = findListeningContainer(child);
    if (found) return found;
  }
  return null;
}

afterEach(() => {
  activeHarness = null;
  vi.unstubAllGlobals();
});

describe('1. rememberLocalMode empty workspace persistence', () => {
  it('persists pi-sovereign and strong-pi for empty workspace ("") and reloads cleanly', () => {
    setupFakeDom();
    rememberLocalMode('osmat', '', 'pi-sovereign', 'strong-pi');
    expect(readLocalMode('osmat', '', 'omo-guarded')).toEqual({
      harnessMode: 'pi-sovereign',
      strengthProfile: 'strong-pi',
    });

    const defaults = localComposerDefaults(
      {
        models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai', contextWindow: 128_000, supportsVision: true, supportsTools: true }],
        agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
        settings: { defaultModelId: 'gpt-5', defaultHarnessMode: 'omo-guarded' } as OsmatProductStore['settings'],
        workspaces: [],
        hostCapabilities: { workspaceRoot: '/repo', platform: 'win32' } as OsmatProductStore['hostCapabilities'],
      },
      'osmat',
      '',
    );
    expect(defaults.workspacePath).toBe('');
    expect(defaults.harnessMode).toBe('pi-sovereign');
    expect(defaults.strengthProfile).toBe('strong-pi');
  });
});

describe('2. useComposerPopoverFocus Escape trigger restoration on triggerRef flip', () => {
  it('restores focus to plusBtnRef when AgentHubComposerPopover switches triggerRef to permBtnRef on close', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const plusBtn = makeEl('button');
    const permBtn = makeEl('button');
    const plusBtnRef = { current: plusBtn as unknown as HTMLElement };
    const permBtnRef = { current: permBtn as unknown as HTMLElement };
    const popoverRef = { current: null as HTMLDivElement | null };

    const h = createHookHarness();
    let openPopover: 'attach' | 'perm' | null = 'attach';
    const onClose = vi.fn(() => { openPopover = null; });

    const render = () => {
      const tree = renderWithHarness(h, () =>
        AgentHubComposerPopover({
          openPopover,
          popoverRef,
          // Mirrors AgentHubComposer.tsx:L768-L771
          triggerRef: openPopover === 'attach' ? plusBtnRef : permBtnRef,
          popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
          isEn: true,
          permissionMode: 'auto',
          onUploadImages: () => {},
          onUploadFiles: () => {},
          onOpenSlash: () => {},
          onSelectPermission: () => {},
          onClose,
        }),
      );
      const root = buildFakeTree(tree, makeEl);
      flushEffects(h);
      return root;
    };

    setActive(plusBtn);
    const root = render();
    const container = findListeningContainer(root);
    expect(container).not.toBeNull();
    expect(container!.contains(getActive())).toBe(true);

    container!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: vi.fn() });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openPopover).toBeNull();

    // Close render flips triggerRef to permBtnRef while open is false
    render();
    expect(getActive()).toBe(plusBtn);
    unmountHarness(h);
  });
});

describe('3. ComposerWorkspaceMenu dialog semantics, search focus, and Escape stepping', () => {
  it('renders role="dialog", focuses desktop search input, steps back sub-views on Escape, and restores anchor focus', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const anchorBtn = makeEl('button');
    const anchorWrap = makeEl('div').append(anchorBtn);
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };
    const onClose = vi.fn();

    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'win32', workspaceRoot: '/repo' },
      workspaces: [{ id: 'ws-1', path: '/repo', label: 'repo', exists: true }],
      selectedWorkspacePath: '/repo',
      activeSession: null,
      browseWorkspaceDir: vi.fn(async () => ({ ok: true, currentPath: '/repo', entries: [], roots: ['/'] })),
      selectWorkspacePath: vi.fn(async () => ({ ok: true })),
      refreshBootstrap: vi.fn(async () => {}),
      openContextSidebar: vi.fn(),
      setSettingsOpen: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    try {
      const render = () => {
        const tree = renderWithHarness(h, () =>
          ComposerWorkspaceMenu({
            store,
            isMobile: false,
            anchorRef: { current: anchorWrap as unknown as HTMLElement },
            composerCardRef: cardRef,
            currentWsPath: '/repo',
            currentWsLabel: 'repo',
            initialMode: 'workspaces',
            onClose,
          }),
        );
        const root = buildFakeTree(tree, makeEl);
        flushEffects(h);
        return { tree, root };
      };

      setActive(anchorBtn);
      // First render measures boxStyle, second render mounts focus hook as ready
      render();
      let { tree, root } = render();

      const dialogEl = findElements(tree, (el) => el.props['data-composer-popover'] === 'workspace')[0]!;
      expect(dialogEl.props.role).toBe('dialog');
      expect(dialogEl.props.tabIndex).toBe(-1);

      const container = findListeningContainer(root);
      expect(container).not.toBeNull();

      const searchEl = root!.querySelector('input[type="search"]:not(:disabled)');
      expect(searchEl).not.toBeNull();
      expect(getActive()).toBe(searchEl);

      // Enter 'browse' sub-view by clicking "New Project"
      const newProjectBtn = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('New Project'))[0]!;
      (newProjectBtn.props.onClick as () => void)();
      ({ tree, root } = render());
      const browserEl = findElements(tree, (el) => typeof el.type === 'function' && (el.type as { name?: string }).name === 'ComposerWorkspaceBrowser')[0];
      expect(browserEl).toBeDefined();
      const browserHarness = createHookHarness();
      try {
        const browserTree = renderWithHarness(browserHarness, () =>
          (browserEl!.type as (p: Record<string, unknown>) => ReactElement)(browserEl!.props),
        );
        expect(extractText(browserTree)).toContain('Browse…');
      } finally {
        unmountHarness(browserHarness);
      }

      // First Escape steps back to 'workspaces' without closing
      container!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: vi.fn() });
      expect(onClose).not.toHaveBeenCalled();

      ({ tree, root } = render());
      const restoredSearch = root!.querySelector('input[type="search"]:not(:disabled)');
      expect(restoredSearch).not.toBeNull();
      expect(getActive()).toBe(restoredSearch);

      // Second Escape closes and restores focus to anchorBtn on unmount
      container!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: vi.fn() });
      expect(onClose).toHaveBeenCalledTimes(1);
      unmountHarness(h);
      expect(getActive()).toBe(anchorBtn);
    } finally {
      unmountHarness(h);
    }
  });
});

describe('4. RemoteMessageImages lightbox reset, clamping, arrow navigation, and Android Back', () => {
  const RawImages = (RemoteMessageImages as unknown as { type: (p: Record<string, unknown>) => ReactElement | null }).type;

  const makeImg = (id: string) => ({ id, media_type: 'image/png' as const, data: `DATA_${id}` });

  it('clamps activeIndex when shrinking, navigates with ArrowLeft/ArrowRight, closes on Android Back, and resets when cleared', () => {
    const { makeEl } = setupFakeDom();
    const h = createHookHarness();
    let images = [makeImg('1'), makeImg('2'), makeImg('3')];
    let dialogNode: FakeElement | null = null;

    const render = () => {
      const tree = renderWithHarness(h, () => RawImages({ images, align: 'composer', isEn: true }));
      const root = buildFakeTree(tree, makeEl);
      const nextDialog = root ? (root.tagName === 'DIALOG' ? root : root.children.find((c) => c.tagName === 'DIALOG') ?? null) : null;
      if (nextDialog) {
        if (dialogNode) {
          // Preserve open state and listeners across re-renders of the same mounted <dialog>
          nextDialog.open = dialogNode.open;
          nextDialog.listeners = dialogNode.listeners;
        }
        dialogNode = nextDialog;
        // Re-bind dialogRef to persistent fake node
        const dialogReact = findElements(tree, (el) => el.type === 'dialog')[0];
        const refObj = dialogReact?.props?.ref as { current: unknown } | undefined;
        if (refObj) refObj.current = dialogNode;
      } else {
        dialogNode = null;
      }
      flushEffects(h);
      return tree;
    };

    // Open lightbox on 3rd image (index 2)
    let tree = render();
    const thumbs = findElements(tree, (el) => el.type === 'button' && el.props.className === 'ah-msg-image-btn');
    expect(thumbs).toHaveLength(3);
    (thumbs[2]!.props.onClick as () => void)();
    tree = render();
    expect(dialogNode?.open).toBe(true);
    let lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_3');

    // Shrink images to 2 items -> activeIndex clamps to 1 (DATA_2)
    images = [makeImg('1'), makeImg('2')];
    tree = render();
    expect(dialogNode?.open).toBe(true);
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_2');

    // ArrowRight cycles 1 -> 0 (DATA_1); ArrowLeft cycles 0 -> 1 (DATA_2)
    let dialogEl = findElements(tree, (el) => el.type === 'dialog')[0]!;
    const preventRight = vi.fn();
    (dialogEl.props.onKeyDown as (e: Record<string, unknown>) => void)({ key: 'ArrowRight', preventDefault: preventRight });
    expect(preventRight).toHaveBeenCalledTimes(1);
    tree = render();
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_1');

    dialogEl = findElements(tree, (el) => el.type === 'dialog')[0]!;
    const preventLeft = vi.fn();
    (dialogEl.props.onKeyDown as (e: Record<string, unknown>) => void)({ key: 'ArrowLeft', preventDefault: preventLeft });
    expect(preventLeft).toHaveBeenCalledTimes(1);
    tree = render();
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_2');

    // Android Back closes dialog via useNativeModalDialog overlay back stack
    expect(hasActiveOverlayBack()).toBe(true);
    expect(consumeTopOverlayBack()).toBe(true);
    expect(dialogNode?.open).toBe(false);
    tree = render();
    expect(findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')).toHaveLength(0);

    // Re-open on index 0, clear images to [], then add a new image -> lightbox must NOT reopen
    const thumbs2 = findElements(tree, (el) => el.type === 'button' && el.props.className === 'ah-msg-image-btn');
    (thumbs2[0]!.props.onClick as () => void)();
    tree = render();
    expect(dialogNode?.open).toBe(true);

    images = [];
    tree = render();
    expect(tree).toBeNull();
    expect(hasActiveOverlayBack()).toBe(false);

    images = [makeImg('4')];
    tree = render();
    expect(dialogNode?.open).toBe(false);
    expect(findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')).toHaveLength(0);
    unmountHarness(h);
  });
});

describe('5. ComposerAddMenuPopover directory-only roots & remote workspace label', () => {
  it('shows empty state on directory-only roots and preserves files appearing after 40 leading directories', async () => {
    const { makeEl } = setupFakeDom();
    const triggerWrap = makeEl('div').append(makeEl('button'));
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };

    let treeEntries: Array<{ path: string; isDir: boolean }> = [
      { path: 'apps', isDir: true },
      { path: 'packages', isDir: true },
    ];
    const store = {
      skills: [],
      checkpoints: [],
      listWorkspaceTree: vi.fn(async () => treeEntries),
      readWorkspaceFile: vi.fn(async () => ({ ok: false })),
      openContextSidebar: vi.fn(),
      addQuote: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        ComposerAddMenuPopover({
          store,
          currentWsLabel: 'Workstation · RemoteApp',
          onTriggerFileUpload: () => {},
          onTriggerPhotoUpload: () => {},
          onOpenWorkspacePicker: () => {},
          isMobile: false,
          anchorRef: { current: triggerWrap as unknown as HTMLElement },
          composerCardRef: cardRef,
          onClose: () => {},
        }),
      );
      buildFakeTree(tree, makeEl);
      flushEffects(h);
      return tree;
    };

    let tree = render();
    // Verify remote workspace label renders on Folder item
    const folderBtn = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Folder'))[0]!;
    expect(extractText(folderBtn)).toContain('Workstation · RemoteApp');

    // Open workspace files on a directory-only root -> shows empty state
    const filesBtn = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!;
    (filesBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    tree = render();
    expect(extractText(tree)).toContain('Select a workspace folder first or connect local hub.');
    expect(findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')).toHaveLength(0);

    // Go back, then open with 45 leading dirs + 2 files -> both files are rendered
    const backBtn = findElements(tree, (el) => el.type === 'button' && el.props.className === 'remote-card-mini-copy')[0]!;
    (backBtn.props.onClick as () => void)();
    tree = render();

    treeEntries = [
      ...Array.from({ length: 45 }, (_, i) => ({ path: `dir-${i}`, isDir: true })),
      { path: 'README.md', isDir: false },
      { path: 'package.json', isDir: false },
    ];
    const filesBtn2 = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!;
    (filesBtn2.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    tree = render();
    const fileRows = findElements(tree, (el) => el.props.className === 'composer-ws-dir-row');
    expect(fileRows.map((row) => extractText(row))).toEqual(['README.md', 'package.json']);
    unmountHarness(h);
  });

  it('passes active remote workspace label from OsmatRemoteComposer to ComposerAddMenuPopover', () => {
    setupFakeDom();
    const RawComposer = (OsmatRemoteComposer as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const h = createHookHarness();
    const store = {
      activeSession: null,
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'win32', workspaceRoot: '/local/osmat' },
      selectedWorkspacePath: '/local/osmat',
      workspaces: [{ id: 'ws-local', path: '/local/osmat', label: 'osmat', exists: true }],
      models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai', contextWindow: 128_000, supportsVision: true, supportsTools: true }],
      agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
      selectedModelId: 'gpt-5',
      selectedAgentId: 'osmat',
      effortLevel: '',
      harnessMode: 'omo-guarded',
      strengthProfile: 'auto',
      skills: [],
      checkpoints: [],
      quotes: [],
      attachedImages: [],
      queuedPrompt: '',
      queuedPrompts: [],
      pendingApproval: null,
      streamingRun: null,
      setComposerText: vi.fn(),
      setSelectedAgentId: vi.fn(),
      setEffortLevel: vi.fn(),
      selectWorkspacePath: vi.fn(async () => ({ ok: true })),
      pushToast: vi.fn(),
      removeQuote: vi.fn(),
      enqueuePrompt: vi.fn(),
      resolvePendingApproval: vi.fn(),
      openContextSidebar: vi.fn(),
      setSettingsOpen: vi.fn(),
      listWorkspaceTree: vi.fn(async () => []),
      readWorkspaceFile: vi.fn(async () => ({ ok: false })),
      abortRun: vi.fn(),
    } as unknown as OsmatProductStore;

    const render = () => {
      const tree = renderWithHarness(h, () =>
        RawComposer({
          store,
          isMobile: false,
          initialRemoteLaunchTarget: {
            runnerId: 'runner-pc',
            runnerName: 'DevPC',
            workspacePath: 'ws-remote',
            displayPath: '/srv/remote-app',
            label: 'remote-app',
            agentType: 'codex',
            agentLabel: 'Codex',
          },
        }),
      );
      flushEffects(h);
      return tree;
    };

    let tree = render();
    // Click the '+' add context button to open ComposerAddMenuPopover
    const addBtn = findElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-add-plus'))[0]!;
    (addBtn.props.onClick as () => void)();
    tree = render();

    const addPopover = findElements(tree, (el) => el.type === ComposerAddMenuPopover)[0]!;
    expect(addPopover).toBeDefined();
    expect(addPopover.props.currentWsLabel).toBe('DevPC · remote-app');
    unmountHarness(h);
  });
});

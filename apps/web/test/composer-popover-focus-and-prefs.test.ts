/**
 * Behavioral regression tests for:
 * - Shared `useComposerPopoverFocus` focus entry, Arrow/Home/End navigation, and Escape trigger restoration
 *   across all 6 portaled composer popovers
 * - `RemoteModelList` IME post-composition Enter suppression via `useImeCompositionGuard`
 * - `ComposerModelControl` closing cleanly when switching from an effort-capable model to a non-effort model
 * - `useRemoteComposerPreferences` preserving pending pre-folder `permissionMode` across model/effort updates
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
    useId() {
      return activeHarness ? `:r${activeHarness.cursor++}:` : actual.useId();
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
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

import { ComposerEffortOptions, ComposerModelControl } from '../src/components/ComposerEffortOptions';
import { findInitialPopoverFocusTarget, useComposerPopoverFocus } from '../src/components/ComposerModelPopover';
import {
  AgentHubComposerPopover,
  ComposerRemoteLaunchPermissionControl,
  RemoteModelControl,
} from '../src/components/ComposerRemoteControls';
import { ComposerRemoteAgentPopover } from '../src/components/ComposerRemoteTargetPicker';
import { ComposerPermissionButton } from '../src/components/ComposerToolbar';
import { ComposerAddMenuPopover, ComposerPermissionPopover } from '../src/components/ComposerToolsPopovers';
import { composerKey } from '../src/state/composerPreferences';
import { getRemotePreferenceScope } from '../src/state/remoteSessionPreferences';
import { useRemoteComposerPreferences } from '../src/state/useRemoteComposerPreferences';
import type { OsmatProductStore } from '../src/types/product';

class FakeElement {
  tagName: string;
  attrs: Record<string, string | boolean | undefined>;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  disabled: boolean;
  hidden: boolean;
  open: boolean;
  tabIndex: number;
  isConnected = true;
  listeners = new Map<string, Set<(event: unknown) => void>>();
  private onFocusCb?: (el: FakeElement) => void;

  constructor(tagName: string, attrs: Record<string, string | boolean | undefined> = {}, onFocusCb?: (el: FakeElement) => void) {
    this.tagName = tagName.toUpperCase();
    this.attrs = attrs;
    this.disabled = Boolean(attrs.disabled);
    this.hidden = Boolean(attrs.hidden);
    this.open = Boolean(attrs.open);
    this.tabIndex = this.tagName === 'BUTTON' || this.tagName === 'INPUT' ? 0 : -1;
    this.onFocusCb = onFocusCb;
  }

  append(...nodes: FakeElement[]): this {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  focus() {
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
    if (s === 'input[type="search"]:not(:disabled)') return this.tagName === 'INPUT' && this.attrs.type === 'search' && !this.disabled;
    if (s === 'input[type="range"]:not(:disabled)') return this.tagName === 'INPUT' && this.attrs.type === 'range' && !this.disabled;
    if (s === 'button:not(:disabled)') return this.tagName === 'BUTTON' && !this.disabled;
    const ariaMatch = s.match(/^button\[(aria-\w+)="true"\]:not\(:disabled\)$/);
    return Boolean(ariaMatch && this.tagName === 'BUTTON' && !this.disabled && String(this.attrs[ariaMatch[1]!]) === 'true');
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

function setupFakeDom(touch = false) {
  const docListeners = new Map<string, Set<(event: unknown) => void>>();
  const winListeners = new Map<string, Set<(event: unknown) => void>>();
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  let activeElement: FakeElement | null = null;
  const setActive = (el: FakeElement) => { activeElement = el; };
  const makeEl = (tag: string, attrs?: Record<string, string | boolean | undefined>) => new FakeElement(tag, attrs, setActive);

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
    matchMedia: (query: string) => ({ matches: query.includes('pointer: coarse') ? touch : !touch }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    addEventListener: (t: string, fn: (e: unknown) => void) => (winListeners.get(t) ?? winListeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => winListeners.get(t)?.delete(fn),
  });

  return {
    makeEl,
    getActive: () => activeElement,
    setActive,
    dispatchDoc: (type: string, event: Record<string, unknown>) => {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
    storageMap,
  };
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

function buildFakeTree(
  node: unknown,
  makeEl: (tag: string, attrs?: Record<string, string | boolean | undefined>) => FakeElement,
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
  if (el.type === ComposerPermissionButton) {
    return buildFakeTree((el.type as (p: unknown) => unknown)(el.props), makeEl);
  }
  if (typeof el.type === 'string') {
    const props = el.props ?? {};
    const fake = makeEl(el.type, {
      type: typeof props.type === 'string' ? props.type : undefined,
      role: typeof props.role === 'string' ? props.role : undefined,
      disabled: Boolean(props.disabled),
      'aria-checked': props['aria-checked'] !== undefined ? String(props['aria-checked']) : undefined,
      'aria-selected': props['aria-selected'] !== undefined ? String(props['aria-selected']) : undefined,
      'aria-pressed': props['aria-pressed'] !== undefined ? String(props['aria-pressed']) : undefined,
    });
    const refObj = (el.props?.ref ?? el.ref) as { current: unknown } | undefined;
    if (refObj && typeof refObj === 'object' && 'current' in refObj) refObj.current = fake;
    const children = props.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const built = buildFakeTree(child, makeEl);
        if (built) fake.append(built);
      }
    } else if (children) {
      const built = buildFakeTree(children, makeEl);
      if (built) fake.append(built);
    }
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

describe('useComposerPopoverFocus & portaled composer popovers', () => {
  it.each([false, true])('prioritizes search only without touch, then checked button, range and enabled button (touch=%s)', touch => {
    const { makeEl } = setupFakeDom(touch);
    const withSearch = makeEl('div').append(makeEl('button', { 'aria-checked': 'true' }), makeEl('input', { type: 'search' }));
    expect(findInitialPopoverFocusTarget(withSearch as unknown as HTMLElement)?.tagName).toBe(touch ? 'BUTTON' : 'INPUT');

    const withChecked = makeEl('div').append(makeEl('button'), makeEl('button', { 'aria-checked': 'true' }));
    expect(findInitialPopoverFocusTarget(withChecked as unknown as HTMLElement)).toBe(withChecked.children[1]);

    const withRange = makeEl('div').append(makeEl('button'), makeEl('input', { type: 'range' }));
    expect(findInitialPopoverFocusTarget(withRange as unknown as HTMLElement)).toBe(withRange.children[1]);

    const withButtons = makeEl('div').append(makeEl('button', { disabled: true }), makeEl('button'));
    expect(findInitialPopoverFocusTarget(withButtons as unknown as HTMLElement)).toBe(withButtons.children[1]);

    const visibleBtn = makeEl('button');
    const closedDetails = makeEl('details', { open: false }).append(
      makeEl('summary'),
      makeEl('div').append(makeEl('button', { 'aria-pressed': 'true' })),
    );
    const withClosedDetails = makeEl('div').append(visibleBtn, closedDetails);
    expect(findInitialPopoverFocusTarget(withClosedDetails as unknown as HTMLElement)).toBe(visibleBtn);
  });

  it('moves focus on open, supports Arrow/Home/End navigation, and restores trigger focus on Escape only', () => {
    const { makeEl, getActive, setActive, dispatchDoc } = setupFakeDom();
    const triggerBtn = makeEl('button');
    const triggerWrap = makeEl('div').append(triggerBtn);
    const firstBtn = makeEl('button');
    const secondBtn = makeEl('button', { 'aria-checked': 'true' });
    const thirdBtn = makeEl('button');
    const container = makeEl('div').append(firstBtn, secondBtn, thirdBtn);
    setActive(triggerBtn);

    const h = createHookHarness();
    const containerRef = { current: container as unknown as HTMLElement };
    const triggerRef = { current: triggerWrap as unknown as HTMLElement };
    let open = true;
    const onEscape = vi.fn(() => { open = false; });

    const render = () => {
      renderWithHarness(h, () => useComposerPopoverFocus({ open, ready: true, containerRef, triggerRef, onEscape }));
      flushEffects(h);
    };

    render();
    expect(getActive()).toBe(secondBtn);

    container.dispatch('keydown', { key: 'ArrowDown', target: secondBtn, preventDefault: vi.fn() });
    expect(getActive()).toBe(thirdBtn);
    container.dispatch('keydown', { key: 'Home', target: thirdBtn, preventDefault: vi.fn() });
    expect(getActive()).toBe(firstBtn);
    container.dispatch('keydown', { key: 'End', target: firstBtn, preventDefault: vi.fn() });
    expect(getActive()).toBe(thirdBtn);

    const preventDefault = vi.fn();
    container.dispatch('keydown', { key: 'Escape', target: thirdBtn, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledTimes(1);
    render();
    expect(getActive()).toBe(triggerBtn);

    // Outside pointerdown dismissal does not steal focus back to triggerBtn
    open = true;
    render();
    expect(getActive()).toBe(secondBtn);
    const outsideEl = makeEl('button');
    dispatchDoc('pointerdown', { target: outsideEl });
    setActive(outsideEl);
    open = false;
    render();
    expect(getActive()).toBe(outsideEl);
    unmountHarness(h);
  });

  it('wires focus entry and Escape focus return across all 6 portaled composer popovers', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };

    const verifyPopover = (
      name: string,
      setup: () => {
        triggerBtn: () => FakeElement;
        renderStep: () => FakeElement | null;
        closeStep: () => void;
        assertClosed: () => void;
      },
    ) => {
      const ctx = setup();
      setActive(ctx.triggerBtn());
      let root = ctx.renderStep();
      let container = findListeningContainer(root);
      if (!container) {
        root = ctx.renderStep();
        container = findListeningContainer(root);
      }
      expect(container, `${name} container should listen for keydown`).not.toBeNull();
      expect(container!.contains(getActive()), `${name} should focus inside popover on open`).toBe(true);

      container!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: vi.fn() });
      ctx.assertClosed();
      ctx.closeStep();
      expect(getActive(), `${name} should restore trigger focus on Escape`).toBe(ctx.triggerBtn());
    };

    // 1. ComposerRemoteLaunchPermissionControl
    verifyPopover('ComposerRemoteLaunchPermissionControl', () => {
      const h = createHookHarness();
      let openMenu: string | null = 'remote-permission';
      const onCloseMenu = vi.fn(() => { openMenu = null; });
      let trigger = makeEl('button');
      const renderStep = () => {
        const tree = renderWithHarness(h, () =>
          ComposerRemoteLaunchPermissionControl({
            permissionMode: 'auto', openMenu, isEn: true, isMobile: false, composerCardRef: cardRef,
            onToggleMenu: () => {}, onSelectPermission: () => {}, onCloseMenu,
          }),
        );
        const root = buildFakeTree(tree, makeEl);
        if (root?.children[0]?.tagName === 'BUTTON') trigger = root.children[0];
        flushEffects(h);
        return root;
      };
      return {
        triggerBtn: () => trigger,
        renderStep,
        closeStep: () => { renderStep(); unmountHarness(h); },
        assertClosed: () => expect(onCloseMenu).toHaveBeenCalledTimes(1),
      };
    });

    // 2. AgentHubComposerPopover
    verifyPopover('AgentHubComposerPopover', () => {
      const h = createHookHarness();
      const trigger = makeEl('button');
      const popoverRef = { current: null as HTMLDivElement | null };
      let openPopover: 'attach' | 'perm' | null = 'perm';
      const onClose = vi.fn(() => { openPopover = null; });
      const renderStep = () => {
        const tree = renderWithHarness(h, () =>
          AgentHubComposerPopover({
            openPopover, popoverRef, triggerRef: { current: trigger as unknown as HTMLElement },
            popoverStyle: { position: 'fixed', bottom: 80, left: 12 }, isEn: true, permissionMode: 'auto',
            onUploadImages: () => {}, onUploadFiles: () => {}, onOpenSlash: () => {}, onSelectPermission: () => {}, onClose,
          }),
        );
        const root = buildFakeTree(tree, makeEl);
        flushEffects(h);
        return root;
      };
      return {
        triggerBtn: () => trigger,
        renderStep,
        closeStep: () => { renderStep(); unmountHarness(h); },
        assertClosed: () => expect(onClose).toHaveBeenCalledTimes(1),
      };
    });

    // 3. ComposerAddMenuPopover
    verifyPopover('ComposerAddMenuPopover', () => {
      const h = createHookHarness();
      const trigger = makeEl('button');
      const triggerWrap = makeEl('div').append(trigger);
      const onClose = vi.fn();
      const store = {
        skills: [], checkpoints: [], listWorkspaceTree: vi.fn(async () => []),
        readWorkspaceFile: vi.fn(async () => ({ ok: false })), openContextSidebar: vi.fn(),
        addQuote: vi.fn(), pushToast: vi.fn(),
      } as unknown as OsmatProductStore;
      const renderStep = () => {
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
      return {
        triggerBtn: () => trigger,
        renderStep,
        closeStep: () => unmountHarness(h),
        assertClosed: () => expect(onClose).toHaveBeenCalledTimes(1),
      };
    });

    // 4. ComposerPermissionPopover
    verifyPopover('ComposerPermissionPopover', () => {
      const h = createHookHarness();
      const trigger = makeEl('button');
      const triggerWrap = makeEl('div').append(trigger);
      const onClose = vi.fn();
      const store = { harnessMode: 'auto', setHarnessMode: vi.fn() } as unknown as OsmatProductStore;
      const renderStep = () => {
        const tree = renderWithHarness(h, () =>
          ComposerPermissionPopover({
            store, isMobile: false, anchorRef: { current: triggerWrap as unknown as HTMLElement }, composerCardRef: cardRef, onClose,
          }),
        );
        const root = buildFakeTree(tree, makeEl);
        flushEffects(h);
        return root;
      };
      return {
        triggerBtn: () => trigger,
        renderStep,
        closeStep: () => unmountHarness(h),
        assertClosed: () => expect(onClose).toHaveBeenCalledTimes(1),
      };
    });

    // 5. ComposerModelControl
    verifyPopover('ComposerModelControl', () => {
      const h = createHookHarness();
      let open = true;
      const onToggle = vi.fn(() => { open = !open; });
      let trigger = makeEl('button');
      const renderStep = () => {
        const tree = renderWithHarness(h, () =>
          ComposerModelControl({
            open, onToggle, isMobile: false, composerCardRef: cardRef, value: '', supported: undefined,
            isEn: true, modelLabel: 'GPT-5', onSelect: () => {},
            children: () => ({ type: 'button', props: { type: 'button', children: 'Model A' } } as unknown as ReactElement),
          }),
        );
        const root = buildFakeTree(tree, makeEl);
        if (root?.children[0]?.tagName === 'BUTTON') trigger = root.children[0];
        flushEffects(h);
        return root;
      };
      return {
        triggerBtn: () => trigger,
        renderStep,
        closeStep: () => { renderStep(); unmountHarness(h); },
        assertClosed: () => expect(onToggle).toHaveBeenCalledTimes(1),
      };
    });

    // 6. ComposerRemoteAgentPopover
    verifyPopover('ComposerRemoteAgentPopover', () => {
      const h = createHookHarness();
      const trigger = makeEl('button');
      const triggerWrap = makeEl('div').append(trigger);
      const onClose = vi.fn();
      const renderStep = () => {
        const tree = renderWithHarness(h, () =>
          ComposerRemoteAgentPopover({
            runners: [],
            localAgents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
            currentAgentId: 'osmat', desktop: true, isEn: true, isMobile: false,
            anchorRef: { current: triggerWrap as unknown as HTMLElement },
            onSelectRemote: () => {}, onSelectLocal: () => {}, onClose,
          }),
        );
        const root = buildFakeTree(tree, makeEl);
        flushEffects(h);
        return root;
      };
      return {
        triggerBtn: () => trigger,
        renderStep,
        closeStep: () => unmountHarness(h),
        assertClosed: () => expect(onClose).toHaveBeenCalledTimes(1),
      };
    });
  });
});

describe('RemoteModelList IME guard', () => {
  it('suppresses Enter during and immediately after IME composition, then allows normal Enter selection', () => {
    setupFakeDom();
    const h = createHookHarness();
    const onSelectModel = vi.fn();
    const onClose = vi.fn();
    const options = [
      { id: 'gpt-5.4', displayName: 'GPT-5.4' },
      { id: 'claude-sonnet', displayName: 'Claude Sonnet' },
    ];

    const renderList = () => {
      const controlTree = RemoteModelControl({
        agentLabel: 'Codex', selectedModelId: '', effort: '', supportedEfforts: undefined,
        modelOptions: options, open: true, isEn: true, isMobile: false,
        composerCardRef: { current: null }, onToggle: onClose, onSelectModel, onSelectEffort: () => {},
      }) as ReactElement<{ children: (back: () => void) => ReactElement }>;
      const listEl = controlTree.props.children(onClose);
      const rendered = renderWithHarness(h, () => (listEl.type as (p: unknown) => ReactElement)(listEl.props));
      flushEffects(h);
      return rendered;
    };

    let tree = renderList();
    let input = findElements(tree, (el) => el.type === 'input' && el.props.type === 'search')[0]!;
    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'gpt' } });
    tree = renderList();
    input = findElements(tree, (el) => el.type === 'input' && el.props.type === 'search')[0]!;

    (input.props.onCompositionStart as () => void)();
    (input.props.onCompositionEnd as (e: { timeStamp: number }) => void)({ timeStamp: 1000 });
    const suppressedPrevent = vi.fn();
    (input.props.onKeyDown as (e: Record<string, unknown>) => void)({
      key: 'Enter', timeStamp: 1020, nativeEvent: { isComposing: false, keyCode: 13 }, preventDefault: suppressedPrevent,
    });
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(suppressedPrevent).not.toHaveBeenCalled();

    const normalPrevent = vi.fn();
    (input.props.onKeyDown as (e: Record<string, unknown>) => void)({
      key: 'Enter', timeStamp: 1200, nativeEvent: { isComposing: false, keyCode: 13 }, preventDefault: normalPrevent,
    });
    expect(normalPrevent).toHaveBeenCalledTimes(1);
    expect(onSelectModel).toHaveBeenCalledWith('gpt-5.4');
    expect(onClose).toHaveBeenCalledTimes(1);
    unmountHarness(h);
  });
});

describe('ComposerModelControl non-effort model close', () => {
  it('closes cleanly when switching from an effort-capable model to a non-effort model, and stays open for effort-capable models', () => {
    const { makeEl } = setupFakeDom();
    const h = createHookHarness();
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };
    let open = true;
    let supported: readonly string[] | undefined = ['low', 'medium', 'high'];
    const onToggle = vi.fn(() => { open = !open; });
    let capturedBack: ((adjustable: boolean) => void) | null = null;

    const renderControl = () => {
      const tree = renderWithHarness(h, () =>
        ComposerModelControl({
          open, onToggle, isMobile: false, composerCardRef: cardRef, value: 'medium', supported,
          isEn: true, modelLabel: supported ? 'Reasoning Model' : 'Fast Model', onSelect: () => {},
          children: (back) => { capturedBack = back; return null; },
        }),
      );
      buildFakeTree(tree, makeEl);
      flushEffects(h);
      return tree;
    };

    renderControl();
    let tree = renderControl();
    expect(findElements(tree, (el) => el.type === ComposerEffortOptions)[0]!.props.modelListOpen).toBe(true);
    expect(capturedBack).not.toBeNull();

    // Switching to another effort-capable model returns to effort view without closing
    supported = ['low', 'high'];
    capturedBack!(true);
    tree = renderControl();
    expect(findElements(tree, (el) => el.type === ComposerEffortOptions)[0]!.props.modelListOpen).toBe(false);
    expect(onToggle).not.toHaveBeenCalled();
    expect(open).toBe(true);

    // Switching to a non-effort model closes cleanly
    tree = renderControl();
    const effortEl2 = findElements(tree, (el) => el.type === ComposerEffortOptions)[0]!;
    (effortEl2.props.onOpenModel as () => void)();
    renderControl();
    supported = undefined;
    capturedBack!(false);
    renderControl();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(open).toBe(false);
    unmountHarness(h);
  });
});

describe('useRemoteComposerPreferences pending pre-folder permission preservation', () => {
  it('keeps pending permissionMode as auto across model and effort updates until folder selection persists it', () => {
    const { storageMap } = setupFakeDom();
    const h = createHookHarness();
    const options = [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', reasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-sonnet', displayName: 'Claude Sonnet', reasoningEfforts: ['low', 'high'] },
    ];

    let workspacePath = '';
    const renderHook = () => {
      const result = renderWithHarness(h, () =>
        useRemoteComposerPreferences({ runnerId: 'runner-1', agent: 'codex', workspacePath }, options, true),
      );
      flushEffects(h);
      return result;
    };

    let state = renderHook();
    expect(state.permissionMode).toBe('bypassPermissions');

    state.setPermissionMode('auto');
    state = renderHook();
    expect(state.permissionMode).toBe('auto');

    state.setSelectedModel('gpt-5.4');
    state = renderHook();
    expect(state.selectedModel).toBe('gpt-5.4');
    expect(state.permissionMode).toBe('auto');

    state.setEffort('high');
    state = renderHook();
    expect(state.effectiveEffort).toBe('high');
    expect(state.permissionMode).toBe('auto');

    workspacePath = '.';
    state = renderHook();
    expect(state.permissionMode).toBe('auto');
    state.setSelectedModel('claude-sonnet');
    state = renderHook();
    expect(state.selectedModel).toBe('claude-sonnet');
    expect(state.permissionMode).toBe('auto');

    workspacePath = '/repo/app';
    state = renderHook();
    expect(state.permissionMode).toBe('auto');
    expect(storageMap.get(composerKey('permission', getRemotePreferenceScope(), 'runner-1', 'codex', '/repo/app'))).toBe('auto');
    unmountHarness(h);
  });
});

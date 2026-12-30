/**
 * Behavioral regression tests for composer popover focus routing & focus-preserving busy controls:
 * 1. Composite widget (`radiogroup` / `listbox` / `tablist`) Arrow/Home/End delegation without preemption
 * 2. Nested `[role="tooltip"].is-open` (`DetailHelpToggletip`) Escape precedence (WCAG 1.4.13)
 * 3. `ComposerAddMenuPopover` `overview -> rules -> overview` remount listener & IME re-attachment
 * 4. `ComposerRulesPopoverContent` & `ComposerModelList` `aria-busy` focus retention + duplicate guard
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

import { ComposerModelList, useComposerPopoverFocus } from '../src/components/ComposerModelPopover';
import { ComposerRemoteAgentPopover } from '../src/components/ComposerRemoteTargetPicker';
import { ComposerRulesPopoverContent } from '../src/components/ComposerRulesPopover';
import { ComposerAddMenuPopover } from '../src/components/ComposerToolsPopovers';
import type { OsmatProductStore } from '../src/types/product';
import { handleRovingSelectionKeyDown } from '../src/utils/useAccessibleOverlay';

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
  private onBlurToBodyCb?: () => void;

  constructor(
    tagName: string,
    attrs: Record<string, string | boolean | undefined> = {},
    onFocusCb?: (el: FakeElement) => void,
    onBlurToBodyCb?: () => void,
  ) {
    this.tagName = tagName.toUpperCase();
    this.attrs = { ...attrs };
    this.disabled = Boolean(attrs.disabled);
    this.hidden = Boolean(attrs.hidden);
    this.open = Boolean(attrs.open);
    this.tabIndex = this.tagName === 'BUTTON' || this.tagName === 'INPUT' ? 0 : -1;
    this.onFocusCb = onFocusCb;
    this.onBlurToBodyCb = onBlurToBodyCb;
  }

  get className(): string {
    return typeof this.attrs.class === 'string' ? this.attrs.class : '';
  }

  set className(val: string) {
    this.attrs.class = val;
  }

  setDisabled(next: boolean) {
    this.disabled = next;
    this.attrs.disabled = next;
    if (next && document.activeElement === (this as unknown)) {
      this.onBlurToBodyCb?.();
    }
  }

  getAttribute(name: string): string | null {
    const val = this.attrs[name];
    if (val === undefined || val === false) return null;
    return val === true ? '' : String(val);
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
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

  private matchesSimple(sel: string): boolean {
    const s = sel.trim();
    if (s === 'input[type="search"]:not(:disabled)') return this.tagName === 'INPUT' && this.attrs.type === 'search' && !this.disabled;
    if (s === 'input[type="range"]:not(:disabled)') return this.tagName === 'INPUT' && this.attrs.type === 'range' && !this.disabled;
    if (s === 'button:not(:disabled)') return this.tagName === 'BUTTON' && !this.disabled;
    if (s === '[role="tooltip"].is-open') {
      return this.getAttribute('role') === 'tooltip' && this.className.split(/\s+/).includes('is-open');
    }
    const roleOnly = s.match(/^\[role="([\w-]+)"\]$/);
    if (roleOnly) return this.getAttribute('role') === roleOnly[1];
    const roleEnabled = s.match(/^\[role="([\w-]+)"\]:not\(\[disabled\]\)$/);
    if (roleEnabled) return this.getAttribute('role') === roleEnabled[1] && !this.disabled;
    const ariaMatch = s.match(/^button\[(aria-\w+)="true"\]:not\(:disabled\)$/);
    return Boolean(ariaMatch && this.tagName === 'BUTTON' && !this.disabled && String(this.attrs[ariaMatch[1]!]) === 'true');
  }

  closest(selector: string): FakeElement | null {
    const parts = selector.split(',').map((part) => part.trim());
    let cur: FakeElement | null = this;
    while (cur) {
      if (parts.some((part) => cur!.matchesSimple(part))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  addEventListener(type: string, fn: (event: unknown) => void) {
    (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(fn);
  }

  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown>) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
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
  const body = new FakeElement('body');
  let activeElement: FakeElement | null = body;
  const setActive = (el: FakeElement) => { activeElement = el; };
  const blurToBody = () => { activeElement = body; };
  const makeEl = (tag: string, attrs?: Record<string, string | boolean | undefined>) =>
    new FakeElement(tag, attrs, setActive, blurToBody);

  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', {
    body,
    documentElement: { style: {}, lang: 'en' },
    get activeElement() { return activeElement; },
    addEventListener: (t: string, fn: (e: unknown) => void) => (docListeners.get(t) ?? docListeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => docListeners.get(t)?.delete(fn),
    querySelector: () => null,
  });
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: (query: string) => ({ matches: !query.includes('pointer: coarse') }),
    addEventListener: (t: string, fn: (e: unknown) => void) => (winListeners.get(t) ?? winListeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => winListeners.get(t)?.delete(fn),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
  });

  return {
    body,
    makeEl,
    getActive: () => activeElement,
    dispatchDoc: (type: string, event: Record<string, unknown>) => {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
  };
}

function makeKeyEvent(key: string, target: FakeElement, extra: Record<string, unknown> = {}) {
  let defaultPrevented = false;
  return {
    key,
    target,
    currentTarget: target.parentElement,
    isComposing: false,
    keyCode: 0,
    get defaultPrevented() { return defaultPrevented; },
    preventDefault() { defaultPrevented = true; },
    stopPropagation() {},
    ...extra,
  };
}

function findElements(node: unknown, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) out.push(el);
      walk(el.props?.children);
    }
  };
  walk(node);
  return out;
}

afterEach(() => {
  activeHarness = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useComposerPopoverFocus composite widget delegation & tooltip Escape precedence', () => {
  it('does not preempt ArrowDown/ArrowUp/Home/End inside radiogroup, listbox, or tablist so roving handlers run', () => {
    const dom = setupFakeDom();
    const trigger = dom.makeEl('button');
    const container = dom.makeEl('div', { role: 'dialog', tabindex: '-1' });

    const radioGroup = dom.makeEl('div', { role: 'radiogroup' });
    const radioA = dom.makeEl('button', { role: 'radio', 'aria-checked': 'true' });
    const radioB = dom.makeEl('button', { role: 'radio', 'aria-checked': 'false' });
    radioGroup.append(radioA, radioB);

    const listbox = dom.makeEl('div', { role: 'listbox' });
    const optA = dom.makeEl('button', { role: 'option', 'aria-selected': 'true' });
    const optB = dom.makeEl('button', { role: 'option', 'aria-selected': 'false' });
    listbox.append(optA, optB);

    const tablist = dom.makeEl('div', { role: 'tablist' });
    const tabA = dom.makeEl('button', { role: 'tab', 'aria-selected': 'true' });
    const tabB = dom.makeEl('button', { role: 'tab', 'aria-selected': 'false' });
    tablist.append(tabA, tabB);

    const footerBtnA = dom.makeEl('button');
    const footerBtnB = dom.makeEl('button');
    container.append(radioGroup, listbox, tablist, footerBtnA, footerBtnB);

    const h = createHookHarness();
    const containerRef = { current: container as unknown as HTMLElement };
    const triggerRef = { current: trigger as unknown as HTMLElement };
    renderWithHarness(h, () => useComposerPopoverFocus({ open: true, containerRef, triggerRef }));
    flushEffects(h);

    // 1. Radiogroup: native popover listener runs first, must NOT preventDefault; React roving handler selects radioB.
    const selectedRadios: number[] = [];
    radioA.focus();
    const radioEv = makeKeyEvent('ArrowDown', radioA, { currentTarget: radioGroup });
    container.dispatch('keydown', radioEv);
    expect(radioEv.defaultPrevented).toBe(false);
    expect(dom.getActive()).toBe(radioA);
    const handledRadio = handleRovingSelectionKeyDown(radioEv, {
      mode: 'radiogroup',
      onSelect: (_el, idx) => selectedRadios.push(idx),
    });
    expect(handledRadio).toBe(true);
    expect(dom.getActive()).toBe(radioB);
    expect(selectedRadios).toEqual([1]);

    // 2. Listbox (as in ComposerRemoteAgentPopover): ArrowDown / End delegated cleanly.
    optA.focus();
    const listEv = makeKeyEvent('End', optA, { currentTarget: listbox });
    container.dispatch('keydown', listEv);
    expect(listEv.defaultPrevented).toBe(false);
    expect(handleRovingSelectionKeyDown(listEv, { mode: 'listbox' })).toBe(true);
    expect(dom.getActive()).toBe(optB);

    // 3. Tablist: ArrowUp / Home delegated cleanly.
    tabB.focus();
    const tabEv = makeKeyEvent('Home', tabB, { currentTarget: tablist });
    container.dispatch('keydown', tabEv);
    expect(tabEv.defaultPrevented).toBe(false);
    expect(dom.getActive()).toBe(tabB);

    // 4. Generic buttons outside composite widgets still use popover ArrowDown navigation.
    footerBtnA.focus();
    const genericEv = makeKeyEvent('ArrowDown', footerBtnA, { currentTarget: container });
    container.dispatch('keydown', genericEv);
    expect(genericEv.defaultPrevented).toBe(true);
    expect(dom.getActive()).toBe(footerBtnB);

    unmountHarness(h);
  });

  it('defers Escape when an open nested [role="tooltip"].is-open is present, then closes popover on second Escape', () => {
    const dom = setupFakeDom();
    const trigger = dom.makeEl('button');
    trigger.focus();

    const container = dom.makeEl('div', { role: 'dialog', tabindex: '-1' });
    const helpBtn = dom.makeEl('button', { 'aria-expanded': 'true' });
    const tooltip = dom.makeEl('div', { role: 'tooltip', class: 'ht-detail-help-popover is-open' });
    container.append(helpBtn, tooltip);

    // Simulate DetailHelpToggletip document Escape listener closing the tooltip.
    document.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented) {
        tooltip.className = 'ht-detail-help-popover';
      }
    });

    const onEscape = vi.fn();
    const h = createHookHarness();
    const containerRef = { current: container as unknown as HTMLElement };
    const triggerRef = { current: trigger as unknown as HTMLElement };
    renderWithHarness(h, () => useComposerPopoverFocus({ open: true, containerRef, triggerRef, onEscape }));
    flushEffects(h);
    expect(dom.getActive()).toBe(helpBtn);

    // First Escape: deferred by popover hook so only the nested tooltip closes.
    const esc1 = makeKeyEvent('Escape', helpBtn);
    container.dispatch('keydown', esc1);
    dom.dispatchDoc('keydown', esc1);
    expect(esc1.defaultPrevented).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();
    expect(tooltip.className).not.toContain('is-open');
    expect(dom.getActive()).toBe(helpBtn);

    // Second Escape: tooltip is closed, so popover closes and restores focus to trigger.
    const esc2 = makeKeyEvent('Escape', helpBtn);
    container.dispatch('keydown', esc2);
    expect(esc2.defaultPrevented).toBe(true);
    expect(onEscape).toHaveBeenCalledTimes(1);

    unmountHarness(h);
    expect(dom.getActive()).toBe(trigger);
  });

  it('keeps ComposerRemoteAgentPopover listbox roving selection working end-to-end with useComposerPopoverFocus', () => {
    const dom = setupFakeDom();
    const trigger = dom.makeEl('button');
    const h = createHookHarness();
    const tree = renderWithHarness(h, () => ComposerRemoteAgentPopover({
      runners: [],
      localAgents: [
        { id: 'osmat', label: 'Osmat', available: true },
        { id: 'claude', label: 'Claude', available: true },
      ] as OsmatProductStore['agents'],
      currentAgentId: 'osmat',
      desktop: true,
      isEn: true,
      isMobile: false,
      anchorRef: { current: trigger as unknown as HTMLElement },
      onSelectRemote: () => {},
      onSelectLocal: () => {},
      onClose: () => {},
    }));
    const listboxes = findElements(tree, (el) => el.props.role === 'listbox');
    expect(listboxes).toHaveLength(1);
    const listboxEl = dom.makeEl('div', { role: 'listbox' });
    const opt1 = dom.makeEl('button', { role: 'option', 'aria-selected': 'true' });
    const opt2 = dom.makeEl('button', { role: 'option', 'aria-selected': 'false' });
    listboxEl.append(opt1, opt2);
    const popoverContainer = dom.makeEl('div', { role: 'dialog', tabindex: '-1' });
    popoverContainer.append(listboxEl);

    const focusHarness = createHookHarness();
    renderWithHarness(focusHarness, () => useComposerPopoverFocus({
      open: true,
      containerRef: { current: popoverContainer as unknown as HTMLElement },
      triggerRef: { current: trigger as unknown as HTMLElement },
    }));
    flushEffects(focusHarness);

    opt1.focus();
    const arrowDown = makeKeyEvent('ArrowDown', opt1, { currentTarget: listboxEl });
    popoverContainer.dispatch('keydown', arrowDown);
    expect(arrowDown.defaultPrevented).toBe(false);
    (listboxes[0]!.props.onKeyDown as (ev: unknown) => void)(arrowDown);
    expect(arrowDown.defaultPrevented).toBe(true);
    expect(dom.getActive()).toBe(opt2);

    unmountHarness(focusHarness);
    unmountHarness(h);
  });
});

describe('ComposerAddMenuPopover subview remount listener retention', () => {
  it('re-attaches keydown and IME listeners when returning overview -> rules -> overview', () => {
    const dom = setupFakeDom();
    const trigger = dom.makeEl('button');
    const card = dom.makeEl('div');
    trigger.focus();

    const onClose = vi.fn();
    const store = {
      connectionMode: 'server-hub',
      selectedWorkspacePath: '/repo',
      skills: [],
      checkpoints: [],
      rulesSummary: { rules: [], totalChars: 0, maxChars: 24000, truncated: false, omittedHeadings: [] },
      composerText: '',
      setComposerText: () => {},
      listWorkspaceTree: async () => [],
      readWorkspaceFile: async () => ({ ok: false }),
      addQuote: () => {},
      pushToast: () => {},
      openContextSidebar: () => {},
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    const renderAddMenu = () => renderWithHarness(h, () => ComposerAddMenuPopover({
      store,
      isMobile: false,
      anchorRef: { current: trigger as unknown as HTMLElement },
      composerCardRef: { current: card as unknown as HTMLElement },
      onClose,
    }));

    // Initial mount in 'overview'
    let tree = renderAddMenu();
    const firstContainer = dom.makeEl('div', { role: 'dialog', tabindex: '-1' });
    const firstBtnA = dom.makeEl('button');
    const firstBtnB = dom.makeEl('button');
    firstContainer.append(firstBtnA, firstBtnB);
    const dialogDiv1 = findElements(tree, (el) => el.props['data-composer-popover'] === 'add')[0]!;
    (dialogDiv1.props.ref as { current: unknown }).current = firstContainer;
    flushEffects(h);
    // Second render after boxStyle is set (ready becomes true)
    tree = renderAddMenu();
    flushEffects(h);
    expect(firstContainer.listeners.get('keydown')?.size).toBe(1);

    // Navigate to 'rules' subView (unmounts add-menu dialog container)
    const rulesBtn = findElements(tree, (el) => el.props['data-composer-open-rules'] === 'true')[0]!;
    (rulesBtn.props.onClick as () => void)();
    tree = renderAddMenu();
    (dialogDiv1.props.ref as { current: unknown }).current = null;
    flushEffects(h);
    expect(firstContainer.listeners.get('keydown')?.size ?? 0).toBe(0);

    // Return to 'overview' subView (mounts a brand new container element)
    const rulesPopover = tree as ReactElement<{ onBack?: () => void }>;
    rulesPopover.props.onBack?.();
    tree = renderAddMenu();
    const remountedContainer = dom.makeEl('div', { role: 'dialog', tabindex: '-1' });
    const remountedBtnA = dom.makeEl('button');
    const remountedBtnB = dom.makeEl('button');
    remountedContainer.append(remountedBtnA, remountedBtnB);
    const dialogDiv2 = findElements(tree, (el) => el.props['data-composer-popover'] === 'add')[0]!;
    (dialogDiv2.props.ref as { current: unknown }).current = remountedContainer;
    flushEffects(h);

    expect(remountedContainer.listeners.get('keydown')?.size).toBe(1);
    expect(dom.getActive()).toBe(remountedBtnA);

    // Arrow navigation works on remounted overview container
    const downEv = makeKeyEvent('ArrowDown', remountedBtnA);
    remountedContainer.dispatch('keydown', downEv);
    expect(downEv.defaultPrevented).toBe(true);
    expect(dom.getActive()).toBe(remountedBtnB);

    // IME composition guard still suppresses Escape during composition and clears on focusout
    remountedContainer.dispatch('compositionstart', {});
    const composingEsc = makeKeyEvent('Escape', remountedBtnB, { isComposing: true });
    remountedContainer.dispatch('keydown', composingEsc);
    expect(onClose).not.toHaveBeenCalled();
    remountedContainer.dispatch('compositionend', { data: 'ok' });
    remountedContainer.dispatch('focusout', {});

    // Non-composing Escape closes popover and restores focus to trigger
    const escEv = makeKeyEvent('Escape', remountedBtnB);
    remountedContainer.dispatch('keydown', escEv);
    expect(escEv.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    unmountHarness(h);
    expect(dom.getActive()).toBe(trigger);
  });
});

describe('Focus-preserving aria-busy states during async save', () => {
  it('keeps document.activeElement on focused rule switch during async patchRule and blocks duplicate clicks', async () => {
    const dom = setupFakeDom();
    let resolvePatch!: (val: { ok: boolean }) => void;
    const patchRule = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { resolvePatch = resolve; }));
    const rule = {
      id: 'rule-1',
      name: 'AGENTS.md',
      scope: 'workspace-root' as const,
      relativePath: 'AGENTS.md',
      charCount: 120,
      enabled: true,
    };
    const store = {
      connectionMode: 'server-hub',
      selectedWorkspacePath: '/repo',
      rulesSummary: { rules: [rule], totalChars: 120, maxChars: 24000, truncated: false, omittedHeadings: [] },
      patchRule,
      refreshRules: async () => {},
      pushToast: vi.fn(),
      openContextSidebar: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    const renderRules = () => renderWithHarness(h, () => ComposerRulesPopoverContent({
      store,
      isEn: true,
      onClose: () => {},
    }));

    let tree = renderRules();
    flushEffects(h);
    let sw = findElements(tree, (el) => el.props['data-rule-toggle'] === 'rule-1')[0]!;
    const swDom = dom.makeEl('button', { role: 'switch', disabled: Boolean(sw.props.disabled) });
    swDom.focus();
    expect(dom.getActive()).toBe(swDom);
    expect(sw.props.disabled).toBe(false);
    expect(sw.props['aria-busy']).toBe(false);

    // Start async toggle
    (sw.props.onClick as () => void)();
    tree = renderRules();
    sw = findElements(tree, (el) => el.props['data-rule-toggle'] === 'rule-1')[0]!;
    swDom.setDisabled(Boolean(sw.props.disabled));
    expect(sw.props.disabled).toBe(false);
    expect(sw.props['aria-busy']).toBe(true);
    expect(dom.getActive()).toBe(swDom);

    // Duplicate click while busy is ignored
    (sw.props.onClick as () => void)();
    expect(patchRule).toHaveBeenCalledTimes(1);

    // Finish async toggle
    resolvePatch({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    tree = renderRules();
    sw = findElements(tree, (el) => el.props['data-rule-toggle'] === 'rule-1')[0]!;
    expect(sw.props.disabled).toBe(false);
    expect(sw.props['aria-busy']).toBe(false);
    expect(dom.getActive()).toBe(swDom);
    unmountHarness(h);

    // Read-only mode still disables the switch
    const readOnlyHarness = createHookHarness();
    const roTree = renderWithHarness(readOnlyHarness, () => ComposerRulesPopoverContent({
      store: { ...store, connectionMode: 'direct-api', patchRule: undefined } as unknown as OsmatProductStore,
      isEn: true,
      onClose: () => {},
    }));
    const roSw = findElements(roTree, (el) => el.props['data-rule-toggle'] === 'rule-1')[0]!;
    expect(roSw.props.disabled).toBe(true);
    unmountHarness(readOnlyHarness);
  });

  it('keeps document.activeElement on focused provider profile pill during async profile switch and blocks duplicate clicks', async () => {
    const dom = setupFakeDom();
    let resolveUpdate!: (val: boolean) => void;
    const updateSettings = vi.fn(() => new Promise<boolean>((resolve) => { resolveUpdate = resolve; }));
    const refreshBootstrap = vi.fn(async () => ({ ok: true, models: [{ id: 'gpt-4o' }] }));
    const profiles = [
      { id: 'p1', name: 'OpenAI', presetId: 'openai', baseUrl: 'https://api.openai.com', apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-****', defaultModelId: 'gpt-4o' },
      { id: 'p2', name: 'Anthropic', presetId: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-****', defaultModelId: 'claude-3-7' },
    ];
    const store = {
      settings: { activeModelProfileId: 'p1', modelProfiles: profiles },
      models: [{ id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai' }],
      selectedModelId: 'gpt-4o',
      agents: [],
      selectedAgentId: 'osmat',
      strengthProfile: 'balanced',
      effortLevel: 'medium',
      generationParams: {},
      updateSettings,
      refreshBootstrap,
      setSelectedModelId: vi.fn(),
      setStrengthProfile: vi.fn(),
      setSettingsOpen: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    const renderModels = () => renderWithHarness(h, () => ComposerModelList({
      store,
      advOpen: false,
      onAdvOpenChange: () => {},
      strengthItems: [],
      onSelectAgent: () => {},
      onBack: () => {},
      onClose: () => {},
    }));

    let tree = renderModels();
    flushEffects(h);
    const isProfilePill = (el: ReactElement<Record<string, unknown>>) =>
      el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('composer-profile-pill');
    let pills = findElements(tree, isProfilePill);
    expect(pills).toHaveLength(2);
    const pill2Dom = dom.makeEl('button', { disabled: Boolean(pills[1]!.props.disabled) });
    pill2Dom.focus();
    expect(dom.getActive()).toBe(pill2Dom);

    // Start async profile switch
    (pills[1]!.props.onClick as () => void)();
    tree = renderModels();
    pills = findElements(tree, isProfilePill);
    pill2Dom.setDisabled(Boolean(pills[1]!.props.disabled));
    expect(pills[1]!.props.disabled).toBeUndefined();
    expect(pills[1]!.props['aria-busy']).toBe(true);
    expect(dom.getActive()).toBe(pill2Dom);

    // Duplicate click while switching is ignored
    (pills[1]!.props.onClick as () => void)();
    expect(updateSettings).toHaveBeenCalledTimes(1);

    // Complete async profile switch
    resolveUpdate(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderModels();
    pills = findElements(tree, isProfilePill);
    expect(pills[1]!.props['aria-busy']).toBe(false);
    expect(dom.getActive()).toBe(pill2Dom);

    unmountHarness(h);
  });
});

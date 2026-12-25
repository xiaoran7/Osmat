/**
 * Behavioral regression tests for extended IME guard keys (`Enter`/`Escape`/`Tab`),
 * same-event capture/bubble idempotency, `ComposerToolbar` dictation preservation,
 * and container-level IME composition tracking in `useComposerPopoverFocus`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';

type EffectEntry = {
  deps?: unknown[];
  create: () => void | (() => void);
  cleanup?: (() => void) | void;
  kind: 'effect' | 'layout';
};

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<EffectEntry | undefined>;
  memos: Array<{ deps?: unknown[]; value: unknown } | undefined>;
  idx: { state: number; ref: number; effect: number; memo: number };
  pendingEffects: number[];
}

let activeHarness: HookHarness | null = null;
const startDictationMock = vi.fn();

function createHookHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    effects: [],
    memos: [],
    idx: { state: 0, ref: 0, effect: 0, memo: 0 },
    pendingEffects: [],
  };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  h.idx = { state: 0, ref: 0, effect: 0, memo: 0 };
  activeHarness = h;
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function flushEffects(h: HookHarness): void {
  const toRun = h.pendingEffects.splice(0, h.pendingEffects.length);
  for (const idx of toRun) {
    const entry = h.effects[idx];
    if (!entry) continue;
    if (typeof entry.cleanup === 'function') entry.cleanup();
    entry.cleanup = entry.create();
  }
}

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) {
    if (entry && typeof entry.cleanup === 'function') entry.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const scheduleEffect = (kind: 'effect' | 'layout', create: () => void | (() => void), deps?: unknown[]) => {
    const h = activeHarness;
    if (!h) return;
    const idx = h.idx.effect++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, create, cleanup: prev?.cleanup, kind };
      h.pendingEffects.push(idx);
    }
  };
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.idx.state++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.idx.ref++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return actual.useEffect(create, deps);
      scheduleEffect('effect', create, deps);
    },
    useLayoutEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return actual.useLayoutEffect(create, deps);
      scheduleEffect('layout', create, deps);
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.idx.memo++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { deps, value: fn };
        return fn;
      }
      return prev.value as T;
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.idx.memo++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useId: () => 'ime-test-id',
    useSyncExternalStore: <T,>(_subscribe: () => () => void, getSnapshot: () => T) =>
      activeHarness ? getSnapshot() : actual.useSyncExternalStore(_subscribe, getSnapshot),
    useContext: <T,>(ctx: { _currentValue?: T }) =>
      activeHarness ? (ctx._currentValue as T) : actual.useContext(ctx as never),
  };
});

vi.mock('../src/utils/dictation', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/dictation')>('../src/utils/dictation');
  return {
    ...actual,
    startDictation: (...args: unknown[]) => startDictationMock(...args),
  };
});

vi.mock('../src/components/Primitives', () => ({
  registerOverlayBackHandler: () => () => {},
}));

vi.mock('../src/utils/haptics', () => ({
  triggerOsmatHaptic: vi.fn(),
}));

import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { useComposerPopoverFocus } from '../src/components/ComposerModelPopover';
import { RemoteModelControl } from '../src/components/ComposerRemoteControls';
import { useComposerVoice } from '../src/components/ComposerToolbar';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { MESSAGES } from '../src/i18n/messages';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import type { OsmatProductStore } from '../src/types/product';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';
import {
  assertPostCompositionEscapeTabAndIdempotency,
  assertRemoteTargetPickerWsSearchImeParity,
  findReactElement,
} from './ime-guard-test-helpers';

class FakeEl {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  readonly children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  disabled = false;
  isConnected = true;
  private onFocus: (el: FakeEl) => void;

  constructor(tag: string, onFocus: (el: FakeEl) => void, attrs?: Record<string, string | boolean>) {
    this.tagName = tag.toUpperCase();
    this.onFocus = onFocus;
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'disabled') this.disabled = Boolean(v);
        else this.attrs.set(k, String(v));
      }
    }
  }

  append(...nodes: FakeEl[]): this {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  contains(target: FakeEl | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  focus(): void {
    this.onFocus(this);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  closest(selector: string): FakeEl | null {
    if (selector === 'details:not([open])') return null;
    return null;
  }

  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (node: FakeEl) => {
      for (const child of node.children) {
        if (
          (selector.includes('input[type="search"]') && child.tagName === 'INPUT' && child.getAttribute('type') === 'search') ||
          (selector.includes('button:not(:disabled)') && child.tagName === 'BUTTON' && !child.disabled)
        ) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) fn(event);
  }
}

function setupFakeDom() {
  let active: FakeEl | null = null;
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const makeEl = (tag: string, attrs?: Record<string, string | boolean>) =>
    new FakeEl(tag, (el) => { active = el; }, attrs);

  vi.stubGlobal('document', {
    get activeElement() { return active; },
    hidden: false,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      let set = docListeners.get(type);
      if (!set) { set = new Set(); docListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      docListeners.get(type)?.delete(fn);
    },
  });
  vi.stubGlobal('window', {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      let set = winListeners.get(type);
      if (!set) { set = new Set(); winListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      winListeners.get(type)?.delete(fn);
    },
  });

  return {
    makeEl,
    getActive: () => active,
    setActive: (el: FakeEl | null) => { active = el; },
    dispatchDoc: (type: string, ev: Record<string, unknown>) => {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(ev);
    },
  };
}

afterEach(() => {
  activeHarness = null;
  startDictationMock.mockReset();
  setComposerTextValue('');
  vi.unstubAllGlobals();
});

describe('IME guard extended keys, dictation idempotency, and popover composition tracking', () => {
  it('suppresses Escape and Tab within 100 ms post-compositionend and keeps same-event checks idempotent', () => {
    assertPostCompositionEscapeTabAndIdempotency();
  });

  it('preserves active voice dictation on post-compositionend Escape and keeps bubble-phase textarea handler consistent', () => {
    const dom = setupFakeDom();
    const textarea = dom.makeEl('textarea') as unknown as HTMLTextAreaElement;
    const textareaRef = { current: textarea };
    const cancelSpy = vi.fn();
    let capturedNotify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, notify: (ev: { phase: string; text?: string }) => void) => {
      capturedNotify = notify;
      return { stop: vi.fn(), cancel: cancelSpy };
    });

    let nowMs = 5000;
    const imeGuard = createImeCompositionGuard({ now: () => nowMs });
    const h = createHookHarness();
    const render = () => {
      const voice = renderWithHarness(h, () =>
        useComposerVoice('local:ime_esc', textareaRef, 'zh', vi.fn(), vi.fn(), imeGuard),
      );
      flushEffects(h);
      return voice;
    };

    let voice = render();
    const micBtn = findReactElement(
      voice.controls,
      (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.start,
    )!;
    (micBtn.props.onClick as () => void)();
    capturedNotify({ phase: 'listening' });
    voice = render();
    expect(voice.active).toBe(true);

    // Safari/WebKit fires compositionend immediately before Escape keydown
    imeGuard.onCompositionStart();
    imeGuard.onCompositionEnd({ timeStamp: 5000 });
    nowMs = 5025;
    const nativeEsc = {
      key: 'Escape',
      timeStamp: 5025,
      isComposing: false,
      keyCode: 27,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    // 1. Capture-phase ComposerToolbar receives nativeEsc -> must NOT cancel dictation
    dom.dispatchDoc('keydown', nativeEsc);
    expect(nativeEsc.preventDefault).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    // 2. Bubble-phase textarea handler receives React synthetic event wrapping the SAME nativeEsc -> must ALSO suppress
    expect(imeGuard.isComposingKeyEvent({ key: 'Escape', timeStamp: 5025, nativeEvent: nativeEsc })).toBe(true);

    // 3. Subsequent plain Escape (new KeyboardEvent) cancels dictation cleanly
    nowMs = 5045;
    const plainEsc = {
      key: 'Escape',
      timeStamp: 5045,
      isComposing: false,
      keyCode: 27,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    dom.dispatchDoc('keydown', plainEsc);
    expect(plainEsc.preventDefault).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    unmountHarness(h);
  });

  it('tracks container compositionstart/compositionend/focusout in useComposerPopoverFocus without extra renders', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const triggerBtn = makeEl('button');
    const searchInput = makeEl('input', { type: 'search' });
    const itemA = makeEl('button');
    const itemB = makeEl('button');
    const container = makeEl('div').append(searchInput, itemA, itemB);
    setActive(triggerBtn);

    const h = createHookHarness();
    const containerRef = { current: container as unknown as HTMLElement };
    const triggerRef = { current: triggerBtn as unknown as HTMLElement };
    let open = true;
    let renderCount = 0;
    const onEscape = vi.fn(() => { open = false; });

    const render = () => {
      renderCount += 1;
      renderWithHarness(h, () => useComposerPopoverFocus({ open, ready: true, containerRef, triggerRef, onEscape }));
      flushEffects(h);
    };

    render();
    expect(getActive()).toBe(searchInput);
    const rendersAfterOpen = renderCount;

    // Active composition Escape (even with stateless isComposing: false on WebKit/Android) keeps popover open
    container.dispatch('compositionstart', { timeStamp: 1000 });
    const activeEscPrevent = vi.fn();
    container.dispatch('keydown', { key: 'Escape', timeStamp: 1010, isComposing: false, keyCode: 27, target: searchInput, preventDefault: activeEscPrevent });
    expect(activeEscPrevent).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();

    // Post-compositionend Escape within 100 ms keeps popover open
    container.dispatch('compositionend', { timeStamp: 1020 });
    const postEndEscPrevent = vi.fn();
    container.dispatch('keydown', { key: 'Escape', timeStamp: 1050, isComposing: false, keyCode: 27, target: searchInput, preventDefault: postEndEscPrevent });
    expect(postEndEscPrevent).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();

    // Zero extra React renders during composition
    expect(renderCount).toBe(rendersAfterOpen);

    // focusout resets stuck composition state so Escape works again immediately
    container.dispatch('compositionstart', { timeStamp: 2000 });
    container.dispatch('focusout', { target: searchInput });
    container.dispatch('keydown', { key: 'ArrowDown', target: itemA, preventDefault: vi.fn() });
    expect(getActive()).toBe(itemB);

    const plainEscPrevent = vi.fn();
    container.dispatch('keydown', { key: 'Escape', timeStamp: 2020, isComposing: false, keyCode: 27, target: itemB, preventDefault: plainEscPrevent });
    expect(plainEscPrevent).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledTimes(1);
    render();
    expect(getActive()).toBe(triggerBtn);
    unmountHarness(h);
  });

  it('wires useImeCompositionGuard on RemoteModelList and ComposerRemoteTargetPicker wsSearch inputs', () => {
    assertRemoteTargetPickerWsSearchImeParity();

    setupFakeDom();
    const h = createHookHarness();
    const onSelectModel = vi.fn();
    const onClose = vi.fn();
    const controlTree = RemoteModelControl({
      agentLabel: 'Codex',
      selectedModelId: 'gpt-5.4',
      effort: '',
      supportedEfforts: undefined,
      modelOptions: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }],
      open: true,
      isEn: false,
      isMobile: false,
      composerCardRef: { current: null },
      onToggle: onClose,
      onSelectModel,
      onSelectEffort: () => {},
    }) as ReactElement<{ children: (back: () => void) => ReactElement }>;
    const listEl = controlTree.props.children(onClose);
    const tree = renderWithHarness(h, () => (listEl.type as (p: unknown) => ReactNode)(listEl.props));
    flushEffects(h);

    const input = findReactElement(tree, (el) => el.type === 'input' && el.props.type === 'search') as ReactElement<Record<string, unknown>>;
    expect(input).not.toBeNull();
    (input.props.onCompositionStart as () => void)();
    (input.props.onCompositionEnd as (ev: unknown) => void)({ timeStamp: 3000 });
    const escPrevent = vi.fn();
    (input.props.onKeyDown as (ev: unknown) => void)({
      key: 'Escape',
      timeStamp: 3020,
      preventDefault: escPrevent,
      nativeEvent: { isComposing: false, keyCode: 27 },
    });
    expect(escPrevent).not.toHaveBeenCalled();
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    unmountHarness(h);
  });

  it('keeps OsmatRemoteComposer and AgentHubComposer autocomplete open on post-compositionend Escape and Tab', () => {
    setupFakeDom();
    // 1. AgentHubComposer with open slash autocomplete ('/')
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_ac_ime',
      runnerId: 'dev_1',
      title: 'IME Slash',
      agent: 'codex',
      workspacePath: 'ws-1',
      executionState: 'idle',
      controlConnected: true,
      hostGeneration: 'gen-1',
      online: true,
    };
    const onPromptDraftChange = vi.fn();
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const hAh = createHookHarness();
    const renderAh = () => {
      const tree = renderWithHarness(hAh, () =>
        RawAh({
          session,
          runnerLabel: 'pc',
          isMobile: false,
          isEn: false,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          promptDraft: '/',
          queuedPrompt: '',
          attachments: [],
          nativeCommands: [{ name: 'plan', description: 'Plan mode' }],
          setAttachments: vi.fn(),
          onPromptDraftChange,
          onSubmitPrompt: vi.fn(async () => {}),
          onInterrupt: vi.fn(),
          onFlushQueuedNow: vi.fn(),
          onEditQueued: vi.fn(),
          onCancelQueued: vi.fn(),
        }),
      );
      flushEffects(hAh);
      return tree;
    };
    let ahTree = renderAh();
    let ahTextarea = findReactElement(ahTree, (el) => el.type === 'textarea')!;
    (ahTextarea.props.onSelect as (e: unknown) => void)?.({ currentTarget: { selectionStart: 1, value: '/' } });
    ahTree = renderAh();
    ahTextarea = findReactElement(ahTree, (el) => el.type === 'textarea')!;
    expect(ahTextarea).not.toBeNull();

    (ahTextarea.props.onCompositionStart as () => void)();
    (ahTextarea.props.onCompositionEnd as (e: unknown) => void)({ timeStamp: 1000 });
    const ahEscComp = { key: 'Escape', timeStamp: 1020, preventDefault: vi.fn(), nativeEvent: { isComposing: false, keyCode: 27 } };
    (ahTextarea.props.onKeyDown as (e: unknown) => void)(ahEscComp);
    expect(ahEscComp.preventDefault).not.toHaveBeenCalled();

    (ahTextarea.props.onCompositionStart as () => void)();
    (ahTextarea.props.onCompositionEnd as (e: unknown) => void)({ timeStamp: 2000 });
    const ahTabComp = { key: 'Tab', timeStamp: 2020, preventDefault: vi.fn(), nativeEvent: { isComposing: false, keyCode: 9 } };
    (ahTextarea.props.onKeyDown as (e: unknown) => void)(ahTabComp);
    expect(ahTabComp.preventDefault).not.toHaveBeenCalled();
    expect(onPromptDraftChange).not.toHaveBeenCalled();

    // Subsequent plain Escape dismisses slash autocomplete
    const ahEscPlain = { key: 'Escape', timeStamp: 2050, preventDefault: vi.fn(), nativeEvent: { isComposing: false, keyCode: 27 } };
    (ahTextarea.props.onKeyDown as (e: unknown) => void)(ahEscPlain);
    expect(ahEscPlain.preventDefault).toHaveBeenCalledTimes(1);
    unmountHarness(hAh);

    // 2. OsmatRemoteComposer with open slash autocomplete ('/')
    setComposerTextValue('/');
    const stubStore = {
      connectionMode: 'desktop',
      hostCapabilities: { platform: 'win32', supportsWorkspaceFiles: false },
      sessions: [],
      activeSessionId: 'sess_ime',
      activeSession: { id: 'sess_ime', title: 'IME', workspacePath: '', messages: [], entries: [] },
      isRunning: false,
      runningSessionIds: new Set<string>(),
      agents: [{ id: 'osmat', label: 'Osmat', available: true }],
      selectedAgentId: 'osmat',
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
      selectedModelId: 'gpt-5.4',
      modelStrength: 'balanced',
      workspaces: [],
      selectedWorkspacePath: '',
      slashCommands: [{ name: 'plan', description: 'Plan mode' }],
      skills: [{ id: 'plan', name: 'plan', description: 'Plan mode' }],
      quotes: [],
      attachedImages: [],
      composerText: '/',
      setComposerText: vi.fn(),
      sendPrompt: vi.fn(async () => {}),
      pushToast: vi.fn(),
      setSelectedAgentId: vi.fn(),
      setSelectedModelId: vi.fn(),
      setModelStrength: vi.fn(),
      openContextSidebar: vi.fn(),
    } as unknown as OsmatProductStore;
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const hOrc = createHookHarness();
    const renderOrc = () => {
      const tree = renderWithHarness(hOrc, () => RawOrc({ store: stubStore, isMobile: true }));
      flushEffects(hOrc);
      return tree;
    };
    let orcTree = renderOrc();
    let orcTextarea = findReactElement(orcTree, (el) => el.type === 'textarea')!;
    (orcTextarea.props.onSelect as (e: unknown) => void)?.({ currentTarget: { selectionStart: 1, value: '/' } });
    orcTree = renderOrc();
    orcTextarea = findReactElement(orcTree, (el) => el.type === 'textarea')!;
    expect(orcTextarea).not.toBeNull();

    (orcTextarea.props.onCompositionStart as () => void)();
    (orcTextarea.props.onCompositionEnd as (e: unknown) => void)({ timeStamp: 3000 });
    const orcTabComp = { key: 'Tab', timeStamp: 3020, preventDefault: vi.fn(), nativeEvent: { isComposing: false, keyCode: 9 } };
    (orcTextarea.props.onKeyDown as (e: unknown) => void)(orcTabComp);
    expect(orcTabComp.preventDefault).not.toHaveBeenCalled();

    const orcEscPlain = { key: 'Escape', timeStamp: 3050, preventDefault: vi.fn(), nativeEvent: { isComposing: false, keyCode: 27 } };
    (orcTextarea.props.onKeyDown as (e: unknown) => void)(orcEscPlain);
    expect(orcEscPlain.preventDefault).toHaveBeenCalledTimes(1);
    unmountHarness(hOrc);
  });
});

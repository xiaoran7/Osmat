/**
 * Behavioral regression tests for:
 * - useComposerVoice capture-phase IME guard (Escape / Enter) & synchronous startDictation callbacks
 * - useTextareaAutoResize hidden-to-visible expansion across OsmatRemoteComposer & AgentHubComposer
 * - OsmatRemoteComposer Cmd+Enter (metaKey) parity with AgentHubComposer
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function runHarness<T>(h: HookHarness, render: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  let result: T;
  try {
    result = render();
  } finally {
    activeHarness = null;
  }
  for (const eff of h.pendingEffects) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  }
  return result;
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff?.cleanup?.();
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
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
      if (!h) return actual.useMemo(factory, deps ?? []);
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
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      return `:r${h.cursor++}:`;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useSyncExternalStore<T>(_sub: (cb: () => void) => () => void, getSnapshot: () => T) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(_sub, getSnapshot);
      h.cursor++;
      return getSnapshot();
    },
    useContext<T>(ctx: React.Context<T>) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      h.cursor++;
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

const startDictationMock = vi.hoisted(() => vi.fn());

vi.mock('../src/utils/dictation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/dictation')>();
  return {
    ...actual,
    startDictation: startDictationMock,
  };
});

import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { useComposerVoice } from '../src/components/ComposerToolbar';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { MESSAGES } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import type { OsmatProductStore } from '../src/types/product';
import { insertDictation } from '../src/utils/dictation';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';
import { useTextareaAutoResize } from '../src/utils/useTextareaAutoResize';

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
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

function makeFakeTextarea(scrollHeight: number, value = ''): HTMLTextAreaElement {
  return {
    value,
    selectionEnd: value.length,
    scrollHeight,
    style: { height: '', overflowY: '' },
    focus: vi.fn(),
    blur: vi.fn(),
    setSelectionRange: vi.fn(),
  } as unknown as HTMLTextAreaElement;
}

function installFakeDomEvents() {
  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const add = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
    let set = map.get(type);
    if (!set) { set = new Set(); map.set(type, set); }
    set.add(fn);
  };
  const remove = (map: Map<string, Set<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
    map.get(type)?.delete(fn);
  };
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: (type: string, fn: (e: unknown) => void) => add(docListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(docListeners, type, fn),
  });
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: (e: unknown) => void) => add(winListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(winListeners, type, fn),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  vi.stubGlobal('navigator', { languages: ['zh-CN'] });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
  return {
    dispatchDocumentKeydown(event: Record<string, unknown>) {
      for (const fn of [...(docListeners.get('keydown') ?? [])]) fn(event);
    },
  };
}

function makeStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    sessions: [],
    models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', provider: 'openai' }],
    agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
    workspaces: [],
    selectedModelId: 'openai/codex-fast',
    selectedAgentId: 'osmat',
    selectedWorkspacePath: '',
    strengthProfile: 'auto',
    harnessMode: 'auto',
    effortLevel: 'medium',
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows', workspaceRoot: '' },
    quotes: [],
    attachedImages: [],
    streamingRun: null,
    queuedPrompt: null,
    queuedPrompts: [],
    pendingApproval: null,
    skills: [],
    checkpoints: [],
    settings: DEFAULT_PRODUCT_SETTINGS,
    setComposerText: vi.fn((next: string) => setComposerTextValue(next)),
    clearQuotes: vi.fn(),
    pushToast: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    enqueuePrompt: vi.fn(),
    steerActiveRun: vi.fn(async () => {}),
    selectWorkspacePath: vi.fn(async () => ({ ok: true })),
    browseWorkspaceDir: vi.fn(async () => ({ ok: true, currentPath: '', entries: [] })),
    listWorkspaceTree: vi.fn(async () => []),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setSettingsOpen: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  activeHarness = null;
  startDictationMock.mockReset();
  setComposerTextValue('');
  vi.unstubAllGlobals();
});

describe('useComposerVoice lifecycle & IME capture-phase guard', () => {
  it('ignores capture-phase Escape and Enter during IME composition and cancels only on plain Escape', () => {
    const dom = installFakeDomEvents();
    const textarea = makeFakeTextarea(40, '草稿');
    const textareaRef = { current: textarea };
    const cancelSpy = vi.fn();
    const stopSpy = vi.fn();
    let capturedNotify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, notify: (ev: { phase: string; text?: string }) => void) => {
      capturedNotify = notify;
      return { stop: stopSpy, cancel: cancelSpy };
    });

    const imeGuard = createImeCompositionGuard();
    const h = createHarness();
    const render = () => useComposerVoice('local:sess_1', textareaRef, 'zh', vi.fn(), vi.fn(), imeGuard);

    let voice = runHarness(h, render);
    const micBtn = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.start)!;
    (micBtn.props.onClick as () => void)();
    capturedNotify({ phase: 'listening' });
    voice = runHarness(h, render);
    expect(voice.active).toBe(true);

    // 1. Escape with isComposing: true must not cancel dictation
    const escComposing = { key: 'Escape', isComposing: true, keyCode: 27, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    dom.dispatchDocumentKeydown(escComposing);
    expect(escComposing.preventDefault).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    // 2. Escape with keyCode === 229 must not cancel dictation
    const esc229 = { key: 'Escape', isComposing: false, keyCode: 229, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    dom.dispatchDocumentKeydown(esc229);
    expect(esc229.preventDefault).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    // 3. key === 'Process' must not cancel dictation
    const keyProcess = { key: 'Process', isComposing: false, keyCode: 229, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    dom.dispatchDocumentKeydown(keyProcess);
    expect(keyProcess.preventDefault).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    // 4. Escape while shared imeGuard is composing must not cancel dictation
    imeGuard.onCompositionStart();
    const escGuard = { key: 'Escape', isComposing: false, keyCode: 27, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    dom.dispatchDocumentKeydown(escGuard);
    expect(escGuard.preventDefault).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    // 5. Enter on textarea during IME composition must not preventDefault
    const enterGuard = { key: 'Enter', target: textarea, shiftKey: false, isComposing: false, keyCode: 13, preventDefault: vi.fn() };
    dom.dispatchDocumentKeydown(enterGuard);
    expect(enterGuard.preventDefault).not.toHaveBeenCalled();

    // 6. Plain Enter on textarea when not composing still prevents default submission
    imeGuard.onCompositionEnd({ timeStamp: 100 });
    const enterPlain = { key: 'Enter', target: textarea, shiftKey: false, isComposing: false, keyCode: 13, timeStamp: 500, preventDefault: vi.fn() };
    dom.dispatchDocumentKeydown(enterPlain);
    expect(enterPlain.preventDefault).toHaveBeenCalledTimes(1);

    // 7. Plain Escape when not composing cancels dictation cleanly
    const escPlain = { key: 'Escape', isComposing: false, keyCode: 27, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    dom.dispatchDocumentKeydown(escPlain);
    expect(escPlain.preventDefault).toHaveBeenCalledTimes(1);
    expect(escPlain.stopPropagation).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    voice = runHarness(h, render);
    expect(voice.active).toBe(false);
    unmountHarness(h);
  });

  it('handles synchronous error and listening callbacks inside startDictation without freezing in starting', () => {
    installFakeDomEvents();
    const textarea = makeFakeTextarea(40, '你好');
    const textareaRef = { current: textarea };
    const onChange = vi.fn();
    const onToast = vi.fn();

    // 1. Synchronous error callback resets immediately and does not store returned handle
    const staleHandle = { stop: vi.fn(), cancel: vi.fn() };
    startDictationMock.mockImplementationOnce((_lang: string, notify: (ev: { phase: string; text?: string }) => void) => {
      notify({ phase: 'error', text: 'not-allowed' });
      return staleHandle;
    });

    const h = createHarness();
    const render = () => useComposerVoice('local:sess_sync', textareaRef, 'zh', onChange, onToast);
    let voice = runHarness(h, render);
    const micBtn1 = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.start)!;
    (micBtn1.props.onClick as () => void)();

    voice = runHarness(h, render);
    expect(voice.active).toBe(false);
    expect(onToast).toHaveBeenCalledWith(MESSAGES.zh.dictation.denied);

    // 2. Subsequent start with synchronous listening transitions out of starting and stores handle
    const activeHandle = { stop: vi.fn(), cancel: vi.fn() };
    startDictationMock.mockImplementationOnce((_lang: string, notify: (ev: { phase: string; text?: string }) => void) => {
      notify({ phase: 'listening' });
      return activeHandle;
    });

    const micBtn2 = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.start)!;
    (micBtn2.props.onClick as () => void)();
    voice = runHarness(h, render);
    expect(voice.active).toBe(true);
    const finishBtn = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.finish)!;
    expect(finishBtn.props.disabled).toBe(false);

    // Cancel uses the stored activeHandle (never staleHandle)
    const cancelBtn = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.cancel)!;
    (cancelBtn.props.onClick as () => void)();
    expect(activeHandle.cancel).toHaveBeenCalledTimes(1);
    expect(staleHandle.cancel).not.toHaveBeenCalled();

    // 3. Synchronous final callback commits transcript, resets state, and does not store handle
    const syncFinalHandle = { stop: vi.fn(), cancel: vi.fn() };
    startDictationMock.mockImplementationOnce((_lang: string, notify: (ev: { phase: string; text?: string }) => void) => {
      notify({ phase: 'final', text: '世界' });
      return syncFinalHandle;
    });
    voice = runHarness(h, render);
    const micBtn3 = findElement(voice.controls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.start)!;
    (micBtn3.props.onClick as () => void)();
    voice = runHarness(h, render);
    expect(voice.active).toBe(false);
    expect(onChange).toHaveBeenCalledWith('你好世界');
    unmountHarness(h);
  });

  it('wires production imeGuard into useComposerVoice in both OsmatRemoteComposer and AgentHubComposer', () => {
    const dom = installFakeDomEvents();

    const verifyComposerImeWiring = (
      renderTree: () => ReactNode,
      textarea: HTMLTextAreaElement,
      harness: HookHarness,
    ) => {
      const cancelSpy = vi.fn();
      startDictationMock.mockImplementationOnce((_lang: string, notify: (ev: { phase: string; text?: string }) => void) => {
        notify({ phase: 'listening' });
        return { stop: vi.fn(), cancel: cancelSpy };
      });

      const attachAndRender = () => runHarness(harness, () => {
        const tree = renderTree();
        const ta = findElement(tree, (node) => node.type === 'textarea');
        const refObj = ta?.props.ref as { current: HTMLTextAreaElement | null } | undefined;
        if (refObj) refObj.current = textarea;
        return tree;
      });

      let tree = attachAndRender();
      const toolbar = findElement(tree, (el) => Boolean(el.props?.voice))!;
      expect(toolbar).not.toBeNull();
      const voiceControls = (toolbar.props.voice as { controls: ReactNode }).controls;
      const micBtn = findElement(voiceControls, (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.dictation.start)!;
      expect(micBtn).not.toBeNull();
      (micBtn.props.onClick as () => void)();
      tree = attachAndRender();

      const taEl = findElement(tree, (node) => node.type === 'textarea')!;
      // Start composition through the real textarea prop wired to the component's imeGuard
      (taEl.props.onCompositionStart as () => void)();

      // Native isComposing=false & keyCode=27 -> ONLY the wired imeGuard can block cancellation
      const escDuringComp = { key: 'Escape', isComposing: false, keyCode: 27, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      dom.dispatchDocumentKeydown(escDuringComp);
      expect(escDuringComp.preventDefault).not.toHaveBeenCalled();
      expect(cancelSpy).not.toHaveBeenCalled();

      // Safari post-compositionend trailing Enter within 100ms window -> blocked only by wired imeGuard
      (taEl.props.onCompositionEnd as (e: { timeStamp: number }) => void)({ timeStamp: 100 });
      const enterPostEnd = {
        key: 'Enter', target: textarea, shiftKey: false, isComposing: false, keyCode: 13, timeStamp: 120,
        preventDefault: vi.fn(),
      };
      dom.dispatchDocumentKeydown(enterPostEnd);
      expect(enterPostEnd.preventDefault).not.toHaveBeenCalled();

      // Plain Escape outside composition still cancels dictation
      const escPlain = { key: 'Escape', isComposing: false, keyCode: 27, timeStamp: 500, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      dom.dispatchDocumentKeydown(escPlain);
      expect(escPlain.preventDefault).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      unmountHarness(harness);
    };

    // 1. OsmatRemoteComposer production wiring
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const orcStore = makeStubStore();
    verifyComposerImeWiring(
      () => RawOrc({ store: orcStore, isMobile: false, stageVisible: true }),
      makeFakeTextarea(40, '草稿'),
      createHarness(),
    );

    // 2. AgentHubComposer production wiring
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_ime', runnerId: 'dev_1', title: 'IME', agent: 'codex',
      workspacePath: 'ws-1', executionState: 'idle', controlConnected: true,
      hostGeneration: 'gen-1', online: true,
    };
    const ahProps = {
      session, runnerLabel: 'pc', isMobile: false, isEn: false, stageVisible: true,
      isRemoteRunning: false, cmdBusy: false, browserOnline: true,
      promptDraft: '草稿', queuedPrompt: '', attachments: [],
      setAttachments: vi.fn(), onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn(async () => {}), onInterrupt: vi.fn(), onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
    };
    verifyComposerImeWiring(
      () => RawAh(ahProps),
      makeFakeTextarea(40, '草稿'),
      createHarness(),
    );
  });
});

describe('useTextareaAutoResize & dual-composer hidden-to-visible expansion', () => {
  it('includes the vertical inset and scrolls a CSS-limited draft without field sizing', () => {
    vi.stubGlobal('CSS', { supports: () => false });
    const textarea = makeFakeTextarea(96);
    Object.defineProperties(textarea, { offsetHeight: { value: 84 }, clientHeight: { value: 72 } });
    runHarness(createHarness(), () => useTextareaAutoResize({ current: textarea }, 'long draft'));
    expect(textarea.style.height).toBe('108px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('skips hidden/zero-height writes, clamps 30..168px on reveal, and respects CSS field-sizing support', () => {
    vi.stubGlobal('CSS', { supports: () => false });
    const textarea = makeFakeTextarea(0);
    const ref = { current: textarea };
    const h = createHarness();

    // Hidden mount -> must not lock height to 30px
    runHarness(h, () => useTextareaAutoResize(ref, 'line1\nline2\nline3', false));
    expect(textarea.style.height).toBe('');

    // Visible but scrollHeight === 0 -> preserves previous height instead of writing 30px
    runHarness(h, () => useTextareaAutoResize(ref, 'line1\nline2\nline3', true));
    expect(textarea.style.height).toBe('');

    // Real layout height arrives on reveal -> expands to measured height
    Object.defineProperty(textarea, 'scrollHeight', { value: 112, configurable: true });
    runHarness(h, () => useTextareaAutoResize(ref, 'line1\nline2\nline3\nline4', true));
    expect(textarea.style.height).toBe('112px');
    expect(textarea.style.overflowY).toBe('hidden');

    // Overflowing draft clamps to 168px with auto scroll
    Object.defineProperty(textarea, 'scrollHeight', { value: 260, configurable: true });
    runHarness(h, () => useTextareaAutoResize(ref, 'long\n'.repeat(20), true));
    expect(textarea.style.height).toBe('168px');
    expect(textarea.style.overflowY).toBe('auto');

    // Short draft clamps to 30px minimum
    Object.defineProperty(textarea, 'scrollHeight', { value: 18, configurable: true });
    runHarness(h, () => useTextareaAutoResize(ref, 'a', true));
    expect(textarea.style.height).toBe('30px');
    expect(textarea.style.overflowY).toBe('hidden');

    // When browser supports CSS field-sizing: content, JS skips writing inline height
    vi.stubGlobal('CSS', { supports: (prop: string, val: string) => prop === 'field-sizing' && val === 'content' });
    textarea.style.height = '';
    Object.defineProperty(textarea, 'scrollHeight', { value: 120, configurable: true });
    runHarness(h, () => useTextareaAutoResize(ref, 'css supported', true));
    expect(textarea.style.height).toBe('');
    unmountHarness(h);
  });

  it('re-measures restored multi-line drafts when OsmatRemoteComposer and AgentHubComposer transition hidden -> visible', () => {
    installFakeDomEvents();
    vi.stubGlobal('CSS', { supports: () => false });

    // 1. OsmatRemoteComposer hidden -> visible
    const orcTextarea = makeFakeTextarea(0);
    setComposerTextValue('第一行\n第二行\n第三行\n第四行');
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const orcHarness = createHarness();
    const store = makeStubStore();

    const attachOrcTextarea = (tree: ReactNode) => {
      const el = findElement(tree, (node) => node.type === 'textarea');
      const refObj = el?.props.ref as { current: HTMLTextAreaElement | null } | undefined;
      if (refObj) refObj.current = orcTextarea;
    };

    const hiddenOrcTree = runHarness(orcHarness, () => {
      const tree = RawOrc({ store, isMobile: false, stageVisible: false });
      attachOrcTextarea(tree);
      return tree;
    });
    expect(findElement(hiddenOrcTree, (node) => node.type === 'textarea')).not.toBeNull();
    expect(orcTextarea.style.height).toBe('');

    Object.defineProperty(orcTextarea, 'scrollHeight', { value: 116, configurable: true });
    runHarness(orcHarness, () => {
      const tree = RawOrc({ store, isMobile: false, stageVisible: true });
      attachOrcTextarea(tree);
      return tree;
    });
    expect(orcTextarea.style.height).toBe('116px');
    expect(orcTextarea.style.overflowY).toBe('hidden');
    unmountHarness(orcHarness);

    // 2. AgentHubComposer hidden -> visible
    const ahTextarea = makeFakeTextarea(0);
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const ahHarness = createHarness();
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_resize', runnerId: 'dev_1', title: 'Resize', agent: 'codex',
      workspacePath: 'ws-1', executionState: 'idle', controlConnected: true,
      hostGeneration: 'gen-1', online: true,
    };
    const ahBaseProps = {
      session, runnerLabel: 'pc', isMobile: false, isEn: false,
      isRemoteRunning: false, cmdBusy: false, browserOnline: true,
      promptDraft: '第一行\n第二行\n第三行\n第四行', queuedPrompt: '', attachments: [],
      setAttachments: vi.fn(), onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn(async () => {}), onInterrupt: vi.fn(), onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
    };

    const attachAhTextarea = (tree: ReactNode) => {
      const el = findElement(tree, (node) => node.type === 'textarea');
      const refObj = el?.props.ref as { current: HTMLTextAreaElement | null } | undefined;
      if (refObj) refObj.current = ahTextarea;
    };

    runHarness(ahHarness, () => {
      const tree = RawAh({ ...ahBaseProps, stageVisible: false });
      attachAhTextarea(tree);
      return tree;
    });
    expect(ahTextarea.style.height).toBe('');

    Object.defineProperty(ahTextarea, 'scrollHeight', { value: 124, configurable: true });
    runHarness(ahHarness, () => {
      const tree = RawAh({ ...ahBaseProps, stageVisible: true });
      attachAhTextarea(tree);
      return tree;
    });
    expect(ahTextarea.style.height).toBe('124px');
    expect(ahTextarea.style.overflowY).toBe('hidden');
    unmountHarness(ahHarness);
  });
});

describe('OsmatRemoteComposer Cmd+Enter (metaKey) parity', () => {
  it('submits on mobile with Cmd+Enter and toggles mid-run steer/queue alternate intent with Cmd+Enter', () => {
    installFakeDomEvents();
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;

    // 1. Mobile idle composer: plain Enter does not submit; Cmd+Enter calls requestSubmit
    setComposerTextValue('移动端子任务');
    const mobileStore = makeStubStore();
    const mobileHarness = createHarness();
    const requestSubmit = vi.fn();
    const mobileTree = runHarness(mobileHarness, () => RawOrc({ store: mobileStore, isMobile: true, stageVisible: true }));
    const mobileForm = findElement(mobileTree, (el) => el.type === 'form')!;
    (mobileForm.props.ref as { current: unknown }).current = { requestSubmit };
    const mobileTextarea = findElement(mobileTree, (el) => el.type === 'textarea')!;

    const plainEnter = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, repeat: false, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (mobileTextarea.props.onKeyDown as (e: unknown) => void)(plainEnter);
    expect(plainEnter.preventDefault).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();

    const cmdEnter = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: true, repeat: false, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (mobileTextarea.props.onKeyDown as (e: unknown) => void)(cmdEnter);
    expect(cmdEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(requestSubmit).toHaveBeenCalledTimes(1);
    unmountHarness(mobileHarness);

    // 2. Running session (default steer): Cmd+Enter switches to alternate intent (queue)
    setComposerTextValue('下一轮排队提示');
    const runningStore = makeStubStore({
      activeSession: { sessionId: 'sess_run', workspacePath: '', workspaceLabel: '' } as OsmatProductStore['activeSession'],
      streamingRun: { sessionId: 'sess_run', runId: 'run_1' } as unknown as OsmatProductStore['streamingRun'],
    });
    const runningHarness = createHarness();
    const runningTree = runHarness(runningHarness, () => RawOrc({
      store: runningStore, isMobile: false, stageVisible: true, runningSend: 'steer',
    }));
    const runningTextarea = findElement(runningTree, (el) => el.type === 'textarea')!;

    const cmdMidRun = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: true, repeat: false, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (runningTextarea.props.onKeyDown as (e: unknown) => void)(cmdMidRun);
    expect(cmdMidRun.preventDefault).toHaveBeenCalledTimes(1);
    expect(runningStore.enqueuePrompt).toHaveBeenCalledWith('下一轮排队提示', 'sess_run', undefined);
    expect(runningStore.steerActiveRun).not.toHaveBeenCalled();

    // 3. Running session (default queue): Cmd+Enter switches to alternate intent (steer)
    setComposerTextValue('立即插话引导');
    const queueTree = runHarness(runningHarness, () => RawOrc({
      store: runningStore, isMobile: false, stageVisible: true, runningSend: 'queue',
    }));
    const queueTextarea = findElement(queueTree, (el) => el.type === 'textarea')!;
    const cmdSteer = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: true, repeat: false, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (queueTextarea.props.onKeyDown as (e: unknown) => void)(cmdSteer);
    expect(cmdSteer.preventDefault).toHaveBeenCalledTimes(1);
    expect(runningStore.steerActiveRun).toHaveBeenCalledTimes(1);
    unmountHarness(runningHarness);
  });
});

describe('Dictation selection replacement & Android finishDictation throw guards', () => {
  it('replaces highlighted selection ranges in insertDictation and ComposerToolbar useComposerVoice', () => {
    // Pure helper: replaces [start, end) while preserving backward-compatible 3-arg insertion
    expect(insertDictation('hello old world', 6, 'new', 9))
      .toEqual({ value: 'hello new world', cursor: 9 });
    expect(insertDictation('helloOLDworld', 5, 'new', 8))
      .toEqual({ value: 'hello new world', cursor: 9 });
    expect(insertDictation('hello world', 5, 'there')).toEqual({ value: 'hello there world', cursor: 11 });

    // ComposerToolbar useComposerVoice passes selectionStart & selectionEnd to replace highlighted draft text
    installFakeDomEvents();
    const textarea = makeFakeTextarea(40, 'replace THIS text');
    Object.defineProperty(textarea, 'selectionStart', { value: 8, configurable: true });
    Object.defineProperty(textarea, 'selectionEnd', { value: 12, configurable: true });
    const textareaRef = { current: textarea };
    const onChange = vi.fn((next: string) => { textarea.value = next; });
    let capturedNotify!: (ev: { phase: string; text?: string }) => void;
    startDictationMock.mockImplementation((_lang: string, notify: (ev: { phase: string; text?: string }) => void) => {
      capturedNotify = notify;
      return { stop: vi.fn(), cancel: vi.fn() };
    });

    const h = createHarness();
    const voice = runHarness(h, () => useComposerVoice('local:sel', textareaRef, 'en', onChange, vi.fn()));
    const micBtn = findElement(voice.controls, (el) => el.type === 'button')!;
    (micBtn.props.onClick as () => void)();
    capturedNotify({ phase: 'final', text: 'spoken' });

    expect(onChange).toHaveBeenCalledWith('replace spoken text');
    expect(textarea.setSelectionRange).toHaveBeenCalledWith(14, 14);
    unmountHarness(h);
  });

  it('guards synchronous Android finishDictation throws on stop and cancel without freezing or crashing cleanup', async () => {
    vi.useFakeTimers();
    try {
      const actualDictation = await vi.importActual<typeof import('../src/utils/dictation')>('../src/utils/dictation');
      const listeners = new Map<string, Set<(e: Event) => void>>();
      const finishDictation = vi.fn(() => { throw new Error('webview bridge unavailable'); });
      const startAndroid = vi.fn();
      vi.stubGlobal('window', {
        OsmatAndroidBridge: { startDictation: startAndroid, finishDictation },
        addEventListener: (type: string, fn: (e: Event) => void) => {
          let set = listeners.get(type);
          if (!set) { set = new Set(); listeners.set(type, set); }
          set.add(fn);
        },
        removeEventListener: (type: string, fn: (e: Event) => void) => {
          listeners.get(type)?.delete(fn);
        },
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      });
      vi.stubGlobal('document', {
        hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      });
      vi.stubGlobal('navigator', { languages: ['en-US'] });

      // 1. stop() with partial preview: catches throw, clears 6s timer, emits final preview
      const eventsWithPreview: Array<{ phase: string; text?: string }> = [];
      const s1 = actualDictation.startDictation('en-US', (ev) => eventsWithPreview.push(ev));
      const id1 = startAndroid.mock.calls[0]?.[0] as string;
      for (const fn of [...(listeners.get('osmat-dictation') ?? [])]) {
        fn({ detail: { id: id1, phase: 'partial', text: 'partial words' } } as unknown as Event);
      }
      expect(() => s1.stop()).not.toThrow();
      expect(eventsWithPreview.at(-1)).toEqual({ phase: 'final', text: 'partial words' });
      vi.advanceTimersByTime(7000);
      expect(eventsWithPreview.filter((e) => e.phase === 'final' || e.phase === 'error')).toHaveLength(1);

      // 2. stop() without preview: catches throw, clears 6s timer, emits error
      const eventsNoPreview: Array<{ phase: string; text?: string }> = [];
      const s2 = actualDictation.startDictation('en-US', (ev) => eventsNoPreview.push(ev));
      expect(() => s2.stop()).not.toThrow();
      expect(eventsNoPreview.at(-1)?.phase).toBe('error');
      vi.advanceTimersByTime(7000);
      expect(eventsNoPreview.filter((e) => e.phase === 'error')).toHaveLength(1);

      // 3. cancel() inside useComposerVoice useLayoutEffect cleanup on scope change must not throw
      startDictationMock.mockImplementation((lang: string, notify: (ev: unknown) => void) =>
        actualDictation.startDictation(lang, notify as Parameters<typeof actualDictation.startDictation>[1]));
      const h = createHarness();
      const textareaRef = { current: makeFakeTextarea(40, '') };
      const v1 = runHarness(h, () => useComposerVoice('local:s1', textareaRef, 'en', vi.fn(), vi.fn()));
      const micBtn = findElement(v1.controls, (el) => el.type === 'button')!;
      (micBtn.props.onClick as () => void)();
      expect(() => runHarness(h, () => useComposerVoice('local:s2', textareaRef, 'en', vi.fn(), vi.fn()))).not.toThrow();
      unmountHarness(h);
    } finally {
      vi.useRealTimers();
    }
  });
});

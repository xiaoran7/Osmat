/**
 * Behavioral regression tests for composer target/session switch cleanup guards:
 * - OsmatRemoteComposer openMenu + Android Back handler cleanup & localDirect workspace fallback preservation
 * - AgentHubComposer openPopover + Android Back handler cleanup on sessionScopeKey switch
 * - RemoteModelList search query reset on agentLabel / options changes
 * - useComposerAutocompleteController nativeCommands forwarding for remote welcome launches
 * Author: Tanner
 */
import { type ReactElement, type ReactNode } from 'react';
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

import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { RemoteModelControl } from '../src/components/ComposerRemoteControls';
import { ComposerSlashAndFileMenu, useComposerAutocompleteController } from '../src/components/ComposerSlashAndFileMenu';
import { OsmatRemoteComposer, resetComposerDraftScopeForTest } from '../src/components/OsmatRemoteComposer';
import { hasActiveOverlayBack } from '../src/components/Primitives';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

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

function installFakeDom() {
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
  const storage = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    };
  };
  vi.stubGlobal('document', {
    hidden: false,
    documentElement: { style: {} },
    addEventListener: (type: string, fn: (e: unknown) => void) => add(docListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(docListeners, type, fn),
  });
  vi.stubGlobal('window', {
    innerWidth: 390,
    innerHeight: 844,
    localStorage: storage(),
    sessionStorage: storage(),
    location: new URL('http://localhost/'),
    addEventListener: (type: string, fn: (e: unknown) => void) => add(winListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(winListeners, type, fn),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  vi.stubGlobal('navigator', { languages: ['zh-CN'] });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
}

function makeStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    sessions: [],
    models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', provider: 'openai' }],
    agents: [
      { id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true },
      { id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true },
    ],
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
    setSelectedAgentId: vi.fn(),
    selectWorkspacePath: vi.fn(async () => ({ ok: true })),
    clearQuotes: vi.fn(),
    pushToast: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    enqueuePrompt: vi.fn(),
    steerActiveRun: vi.fn(async () => {}),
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
  resetComposerDraftScopeForTest();
  setComposerTextValue('');
  vi.unstubAllGlobals();
});

describe('Composer switch cleanup & nativeCommands guards', () => {
  it('closes openPopover and unregisters Android Back handler in AgentHubComposer on sessionScopeKey switch', () => {
    installFakeDom();
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const h = createHarness();
    const sessionA: RemoteSessionInfo = {
      hubSessionId: 'hub_a', runnerId: 'dev_1', title: 'Session A', agent: 'codex',
      workspacePath: 'ws-a', executionState: 'idle', controlConnected: true,
      hostGeneration: 'gen-1', online: true,
    };
    const sessionB: RemoteSessionInfo = {
      ...sessionA, hubSessionId: 'hub_b', title: 'Session B',
    };
    const baseProps = {
      runnerLabel: 'pc', isMobile: true, isEn: false, stageVisible: true,
      isRemoteRunning: false, cmdBusy: false, browserOnline: true,
      promptDraft: '', queuedPrompt: '', attachments: [],
      setAttachments: vi.fn(), onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn(async () => {}), onInterrupt: vi.fn(), onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
    };

    const tree1 = runHarness(h, () => RawAh({ ...baseProps, session: sessionA }));
    const plusBtn = findElement(tree1, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('is-add-plus'));
    expect(plusBtn).not.toBeNull();
    (plusBtn!.props.onClick as () => void)();

    const tree2 = runHarness(h, () => RawAh({ ...baseProps, session: sessionA }));
    const plusBtnOpen = findElement(tree2, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('is-add-plus'));
    expect(plusBtnOpen?.props['aria-expanded']).toBe(true);
    expect(hasActiveOverlayBack()).toBe(true);

    // Switch remote session -> openPopover must reset to null and unregister back handler
    runHarness(h, () => RawAh({ ...baseProps, session: sessionB }));
    const treeAfterSwitch = runHarness(h, () => RawAh({ ...baseProps, session: sessionB }));
    const plusBtnAfter = findElement(treeAfterSwitch, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('is-add-plus'));
    expect(plusBtnAfter?.props['aria-expanded']).toBe(false);
    expect(hasActiveOverlayBack()).toBe(false);

    unmountHarness(h);
  });

  it('closes openMenu and unregisters Android Back handler in OsmatRemoteComposer on target/session switch while preserving localDirect workspace fallback', () => {
    installFakeDom();
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const h = createHarness();
    const storeA = makeStubStore({ selectedAgentId: 'osmat' });

    const tree1 = runHarness(h, () => RawOrc({ store: storeA, isMobile: true, stageVisible: true }));
    const addBtn = findElement(tree1, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('is-add-plus'));
    expect(addBtn).not.toBeNull();
    (addBtn!.props.onClick as () => void)();

    const tree2 = runHarness(h, () => RawOrc({ store: storeA, isMobile: true, stageVisible: true }));
    const addBtnOpen = findElement(tree2, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('is-add-plus'));
    expect(addBtnOpen?.props['aria-expanded']).toBe(true);
    expect(hasActiveOverlayBack()).toBe(true);

    // Switch local agent -> openMenu closes and back handler unregisters
    const storeB = makeStubStore({ selectedAgentId: 'codex' });
    runHarness(h, () => RawOrc({ store: storeB, isMobile: true, stageVisible: true }));
    const tree3 = runHarness(h, () => RawOrc({ store: storeB, isMobile: true, stageVisible: true }));
    const addBtnClosed = findElement(tree3, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('is-add-plus'));
    expect(addBtnClosed?.props['aria-expanded']).toBe(false);
    expect(hasActiveOverlayBack()).toBe(false);
    unmountHarness(h);

    // Verify localDirect workspace fallback still opens the workspace picker without being clobbered
    const hFallback = createHarness();
    const localRunner: RemoteRunnerInfo = {
      id: 'local_pc', online: true, localDirect: true, hostGeneration: 'g1', deviceName: 'Local PC',
      workspaces: ['ws-existing'], workspaceLabels: { 'ws-existing': 'D:/Existing' },
      remoteFsSupported: true, candidates: [],
    };
    const agentHub = {
      configured: true, fromCache: false, loading: false, error: '', snapshotPartial: false,
      browserOnline: true, lastSyncedAt: Date.now(), runners: [localRunner],
    } as unknown as AgentHubGlobalStore;
    const storeLocal = makeStubStore({ selectedAgentId: 'codex' });
    storeLocal.setSelectedAgentId = vi.fn((id: string) => { storeLocal.selectedAgentId = id; });
    const initialTarget = {
      runnerId: 'local_pc', runnerName: 'Local PC', workspacePath: 'ws-missing',
      label: 'Missing', agentType: 'osmat', agentLabel: 'Osmat',
    };

    runHarness(hFallback, () => RawOrc({
      store: storeLocal, agentHub, isMobile: false, stageVisible: true, initialRemoteLaunchTarget: initialTarget,
    }));
    const treeAfterFallback = runHarness(hFallback, () => RawOrc({
      store: storeLocal, agentHub, isMobile: false, stageVisible: true, initialRemoteLaunchTarget: initialTarget,
    }));
    const wsBtn = findElement(treeAfterFallback, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('composer-workspace-pill'));
    expect(wsBtn?.props['aria-expanded']).toBe(true);
    unmountHarness(hFallback);
  });

  it('closes workspace menu when re-selecting the same remote runner/agent with empty workspace and then switching sessions', () => {
    installFakeDom();
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const h = createHarness();
    const multiWsRunner: RemoteRunnerInfo = {
      id: 'dev_remote', online: true, localDirect: false, hostGeneration: 'g1', deviceName: 'Remote PC',
      workspaces: ['ws-1', 'ws-2'], workspaceLabels: { 'ws-1': '/repo/a', 'ws-2': '/repo/b' },
      remoteFsSupported: true, candidates: [],
    };
    const agentHub = {
      configured: true, fromCache: false, loading: false, error: '', snapshotPartial: false,
      browserOnline: true, lastSyncedAt: Date.now(), runners: [multiWsRunner],
      refreshSnapshot: vi.fn(async () => {}),
    } as unknown as AgentHubGlobalStore;
    const initialTarget = {
      runnerId: 'dev_remote', runnerName: 'Remote PC', workspacePath: '',
      label: '选择工作区', agentType: 'codex', agentLabel: 'Codex',
    };
    const welcomeStore = makeStubStore({ selectedAgentId: 'osmat', activeSession: null });

    // Initial render on Welcome with remote runner/agent already selected and workspacePath === ''
    const tree1 = runHarness(h, () => RawOrc({
      store: welcomeStore, agentHub, isMobile: true, stageVisible: true, initialRemoteLaunchTarget: initialTarget,
    }));
    const agentTrigger = findElement(tree1, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('is-remote-agent-trigger'));
    expect(agentTrigger).not.toBeNull();
    (agentTrigger!.props.onClick as () => void)();

    // Re-select the exact same runner + agent while workspacePath is still ''
    const tree2 = runHarness(h, () => RawOrc({
      store: welcomeStore, agentHub, isMobile: true, stageVisible: true, initialRemoteLaunchTarget: initialTarget,
    }));
    const popover = findElement(tree2, (el) => typeof el.props?.onSelectRemote === 'function');
    expect(popover).not.toBeNull();
    (popover!.props.onSelectRemote as (runner: RemoteRunnerInfo, choice: { id: string; shortLabel: string }) => void)(
      multiWsRunner,
      { id: 'codex', shortLabel: 'Codex' },
    );

    const tree3 = runHarness(h, () => RawOrc({
      store: welcomeStore, agentHub, isMobile: true, stageVisible: true, initialRemoteLaunchTarget: initialTarget,
    }));
    const wsBtnOpen = findElement(tree3, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('composer-workspace-pill') && !el.props.className.includes('is-remote-agent-trigger'));
    expect(wsBtnOpen?.props['aria-expanded']).toBe(true);
    expect(hasActiveOverlayBack()).toBe(true);

    // Directly switch to another session without closing workspace menu -> menu must close and release back handler
    const otherSessionStore = makeStubStore({
      selectedAgentId: 'osmat',
      activeSession: { sessionId: 'sess_other', title: 'Other', workspacePath: '/tmp/other' } as OsmatProductStore['activeSession'],
    });
    runHarness(h, () => RawOrc({
      store: otherSessionStore, agentHub, isMobile: true, stageVisible: true, initialRemoteLaunchTarget: initialTarget,
    }));
    const treeAfterSwitch = runHarness(h, () => RawOrc({
      store: otherSessionStore, agentHub, isMobile: true, stageVisible: true, initialRemoteLaunchTarget: initialTarget,
    }));
    const wsBtnClosed = findElement(treeAfterSwitch, (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('composer-workspace-pill'));
    expect(wsBtnClosed?.props['aria-expanded']).toBe(false);
    expect(hasActiveOverlayBack()).toBe(false);
    unmountHarness(h);
  });

  it('resets RemoteModelList search query when agentLabel or options change', () => {
    installFakeDom();
    const h = createHarness();
    const optionsA = [
      { id: '', displayName: 'Default', isDefault: true },
      { id: 'gpt-5.4', displayName: 'GPT-5.4' },
    ];
    const optionsB = [
      { id: '', displayName: 'Default', isDefault: true },
      { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
    ];
    const renderList = (agentLabel: string, options: typeof optionsA) => {
      const controlEl = RemoteModelControl({
        agentLabel, selectedModelId: '', effort: '', supportedEfforts: undefined,
        modelOptions: options, open: true, isEn: true, isMobile: false,
        composerCardRef: { current: null }, onToggle: vi.fn(), onSelectModel: vi.fn(), onSelectEffort: vi.fn(),
      });
      const renderChild = (controlEl.props as { children: (back: () => void) => ReactElement<Record<string, unknown>> }).children;
      const listEl = renderChild(vi.fn());
      const ListComponent = listEl.type as (props: Record<string, unknown>) => ReactNode;
      return ListComponent(listEl.props);
    };

    const tree1 = runHarness(h, () => renderList('Codex', optionsA));
    const input1 = findElement(tree1, (el) => el.type === 'input');
    expect(input1).not.toBeNull();
    (input1!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'gpt' } });

    const tree2 = runHarness(h, () => renderList('Codex', optionsA));
    expect(findElement(tree2, (el) => el.type === 'input')?.props.value).toBe('gpt');

    // Changing agentLabel resets query to ''
    runHarness(h, () => renderList('Claude', optionsA));
    const tree3 = runHarness(h, () => renderList('Claude', optionsA));
    expect(findElement(tree3, (el) => el.type === 'input')?.props.value).toBe('');

    // Type again, then change options reference -> resets query to ''
    (findElement(tree3, (el) => el.type === 'input')!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'opus' } });
    const tree4 = runHarness(h, () => renderList('Claude', optionsA));
    expect(findElement(tree4, (el) => el.type === 'input')?.props.value).toBe('opus');

    runHarness(h, () => renderList('Claude', optionsB));
    const tree5 = runHarness(h, () => renderList('Claude', optionsB));
    expect(findElement(tree5, (el) => el.type === 'input')?.props.value).toBe('');

    unmountHarness(h);
  });

  it('forwards nativeCommands through useComposerAutocompleteController for remote welcome launches', () => {
    installFakeDom();
    const h = createHarness();
    const store = makeStubStore();
    const composerTextRef = { current: '/pl' };
    const textareaRef = { current: null };

    const result = runHarness(h, () => useComposerAutocompleteController({
      composerText: '/pl',
      composerTextRef,
      textareaRef,
      draftScopeKey: 'local:welcome',
      currentWsPath: '',
      disabled: false,
      agentId: 'claude_code',
      nativeCommands: [{ name: 'plan', description: 'Create an execution plan' }],
      disableFileMention: true,
      isCurrentSessionRunning: false,
      store,
      isEn: true,
      writeDraft: vi.fn(),
    }));

    expect(result.acMatch?.mode).toBe('slash');
    expect(result.acMatch?.items.map((item) => item.label)).toEqual(['/plan']);
    unmountHarness(h);
  });

  it('suppresses Osmat-only slash commands and skills in OsmatRemoteComposer when a non-Osmat local agent is selected', () => {
    installFakeDom();
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const skills = [{ id: 'osmat-only-skill', name: 'Osmat Skill', summary: 'Local skill', enabled: true, body: '' }];
    setComposerTextValue('/');

    const hNonOsmat = createHarness();
    const codexStore = makeStubStore({ selectedAgentId: 'codex', skills: skills as OsmatProductStore['skills'] });
    const codexTree = runHarness(hNonOsmat, () => RawOrc({ store: codexStore, isMobile: false, stageVisible: true }));
    const codexMenu = findElement(codexTree, (el) => el.type === ComposerSlashAndFileMenu);
    expect(codexMenu?.props.agentId).toBe('codex');
    expect(codexMenu?.props.match).toBeNull();
    unmountHarness(hNonOsmat);

    const hOsmat = createHarness();
    const osmatStore = makeStubStore({ selectedAgentId: 'osmat', skills: skills as OsmatProductStore['skills'] });
    const osmatTree = runHarness(hOsmat, () => RawOrc({ store: osmatStore, isMobile: false, stageVisible: true }));
    const osmatMenu = findElement(osmatTree, (el) => el.type === ComposerSlashAndFileMenu);
    expect(osmatMenu?.props.agentId).toBe('osmat');
    expect((osmatMenu?.props.match as { items: Array<{ label: string }> } | null)?.items.some((i) => i.label === '/compact')).toBe(true);
    expect((osmatMenu?.props.match as { items: Array<{ label: string }> } | null)?.items.some((i) => i.label === '/osmat-only-skill')).toBe(true);
    unmountHarness(hOsmat);
  });
});

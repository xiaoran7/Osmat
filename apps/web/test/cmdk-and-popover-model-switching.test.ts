/**
 * Behavioral tests for CommandPaletteModal model/profile switching and ComposerModelList search
 * (`cmdk-and-popover-model-switching.test.ts`).
 * Covers:
 * - Shared `selectModelProfile` helper (atomic switch, active-profile no-op, concurrent lock, failure preservation)
 * - `buildModelPaletteEntries` & `PALETTE_GROUP_ORDER` (`models` right after `actions`, `!isPlatformGateway` gate, bilingual search, no emoji/snippet)
 * - `CommandPaletteModal` execution for model and provider profile entries + gateway gating
 * - `ComposerModelList` search filtering (displayName, ID, provider), clear button, `ArrowDown`, `Enter`, IME guard, and query reset on profile change
 * Author: Tanner
 */
import { type Context, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor } from '@osmat/protocol';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));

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

function flushEffects(h: HookHarness): void {
  const queue = h.pendingEffects.splice(0);
  for (const eff of queue) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      h.effects[eff.index] = { deps: eff.deps, cleanup: eff.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessRef.current;
  harnessRef.current = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    const out = fn();
    flushEffects(h);
    return out;
  } finally {
    harnessRef.current = prev;
  }
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessRef.current;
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
      const h = harnessRef.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = harnessRef.current;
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
      const h = harnessRef.current;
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
      const h = harnessRef.current;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useId() {
      return harnessRef.current ? 'cmdk-models-test' : actual.useId();
    },
    useContext<T>(ctx: Context<T>) {
      if (!harnessRef.current) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import {
  CommandPaletteModal,
  PALETTE_GROUP_ORDER,
  filterPaletteEntries,
  type PaletteEntry,
} from '../src/components/CommandPaletteAndCheckpoints';
import { ComposerModelList } from '../src/components/ComposerModelPopover';
import { buildModelPaletteEntries } from '../src/lib/commandPaletteModelEntries';
import { selectModelProfile, type ModelProviderProfile } from '../src/state/modelProviderProfiles';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as AnyEl;
  if (predicate(el)) out.push(el);
  if (el.props?.children) collectElements(el.props.children as ReactNode, predicate, out);
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  return extractText((node as AnyEl).props?.children as ReactNode);
}

const MODELS: ModelDescriptor[] = [
  { id: 'openai/gpt-4.1', displayName: 'GPT-4.1', provider: 'openai', supportedEfforts: [] },
  { id: 'anthropic/claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic', supportedEfforts: ['high'] },
  { id: 'deepseek/deepseek-r1', displayName: 'DeepSeek R1', provider: 'deepseek', supportedEfforts: ['high'] },
];

const PROFILES: ModelProviderProfile[] = [
  {
    id: 'p-openai',
    name: 'OpenAI Prod',
    presetId: 'openai',
    baseUrl: 'https://api.openai.com',
    apiKey: '',
    hasApiKey: true,
    apiKeyMasked: 'sk-***',
    defaultModelId: 'openai/gpt-4.1',
  },
  {
    id: 'p-deepseek',
    name: 'DeepSeek Direct',
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    hasApiKey: true,
    apiKeyMasked: 'sk-***',
    defaultModelId: 'deepseek/deepseek-r1',
  },
];

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'desktop-web', workspaceRoot: '/tmp/osmat' },
    commandPaletteOpen: true,
    setCommandPaletteOpen: vi.fn(),
    setCheckpointsModalOpen: vi.fn(),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setStrengthProfile: vi.fn(),
    setSettingsOpen: vi.fn(),
    setFindInChatOpen: vi.fn(),
    selectSession: vi.fn(),
    setActivePage: vi.fn(),
    toggleSkill: vi.fn(),
    models: MODELS,
    selectedModelId: 'openai/gpt-4.1',
    setSelectedModelId: vi.fn(),
    agents: [{ id: 'osmat', label: 'Osmat', available: true }],
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    sessions: [
      { sessionId: 's-1', title: 'Audit Session', modelId: 'openai/gpt-4.1', pinned: false, archived: false },
    ],
    skills: [],
    checkpoints: [],
    updateSettings: vi.fn().mockResolvedValue(true),
    refreshBootstrap: vi.fn().mockResolvedValue({
      ok: true,
      models: [{ id: 'deepseek/deepseek-r1', displayName: 'DeepSeek R1', provider: 'deepseek', supportedEfforts: [] }],
    }),
    settings: {
      startInstruction: '',
      defaultModelId: 'openai/gpt-4.1',
      defaultHarnessMode: 'auto',
      defaultExecutionPlane: 'auto',
      upstreamBaseUrl: 'https://api.openai.com',
      upstreamApiKey: '',
      sidebarPages: ['chat'],
      modelProfiles: PROFILES,
      activeModelProfileId: 'p-openai',
    },
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('selectModelProfile shared helper', () => {
  it('switches profile atomically, guards active no-op, locks concurrent calls, and preserves state on failure', async () => {
    // 1. Active profile no-op
    const storeNoop = makeStore();
    expect(await selectModelProfile(storeNoop, PROFILES[0]!)).toBe(false);
    expect(storeNoop.updateSettings).not.toHaveBeenCalled();

    // 2. Concurrent switch locking
    let resolveSave!: (ok: boolean) => void;
    const updateSettings = vi.fn(() => new Promise<boolean>((r) => { resolveSave = r; }));
    const storeConcurrent = makeStore({ updateSettings });
    const switchingTrace: Array<string | null> = [];

    const first = selectModelProfile(storeConcurrent, PROFILES[1]!, {
      onSwitchingChange: (id) => switchingTrace.push(id),
    });
    const second = selectModelProfile(storeConcurrent, { id: 'p-other', defaultModelId: '' });
    expect(await second).toBe(false);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(switchingTrace).toEqual(['p-deepseek']);

    resolveSave(true);
    expect(await first).toBe(true);
    expect(storeConcurrent.refreshBootstrap).toHaveBeenCalledTimes(1);
    expect(storeConcurrent.setSelectedModelId).toHaveBeenCalledWith('deepseek/deepseek-r1');
    expect(switchingTrace).toEqual(['p-deepseek', null]);

    // 3. Failure preservation + lock release for retry
    const storeFail = makeStore({
      updateSettings: vi.fn()
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce(true),
    });
    expect(await selectModelProfile(storeFail, PROFILES[1]!)).toBe(false);
    expect(storeFail.refreshBootstrap).not.toHaveBeenCalled();
    expect(storeFail.setSelectedModelId).not.toHaveBeenCalled();

    // Retry succeeds after failed attempt released the lock
    expect(await selectModelProfile(storeFail, PROFILES[1]!)).toBe(true);
    expect(storeFail.setSelectedModelId).toHaveBeenCalledWith('deepseek/deepseek-r1');
  });
});

describe('buildModelPaletteEntries & CommandPaletteModal model switching', () => {
  const harnesses: HookHarness[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    while (harnesses.length > 0) unmountHarness(harnesses.pop()!);
  });

  it('orders models group right after actions, supports bilingual search, gates platform-gateway, and omits emoji/snippets', () => {
    expect(PALETTE_GROUP_ORDER.indexOf('models')).toBe(PALETTE_GROUP_ORDER.indexOf('actions') + 1);
    expect(PALETTE_GROUP_ORDER.indexOf('models')).toBeLessThan(PALETTE_GROUP_ORDER.indexOf('sessions'));

    const labels = {
      modelEntryLabel: (name: string) => `Switch model: ${name}`,
      profileEntryLabel: (name: string) => `Switch provider: ${name}`,
      currentBadge: 'Current',
      profileBadge: 'Provider',
    };

    const gatewayEntries = buildModelPaletteEntries({
      isPlatformGateway: true,
      models: MODELS,
      selectedModelId: 'openai/gpt-4.1',
      profiles: PROFILES,
      activeProfileId: 'p-openai',
      labels,
      onSelectModel: vi.fn(),
      onSelectProfile: vi.fn(),
    });
    expect(gatewayEntries).toEqual([]);

    const remoteSessionEntries = buildModelPaletteEntries({
      isPlatformGateway: false,
      hasActiveRemoteSession: true,
      models: MODELS,
      selectedModelId: 'openai/gpt-4.1',
      profiles: PROFILES,
      activeProfileId: 'p-openai',
      labels,
      onSelectModel: vi.fn(),
      onSelectProfile: vi.fn(),
    });
    expect(remoteSessionEntries).toEqual([]);

    const entries = buildModelPaletteEntries({
      isPlatformGateway: false,
      models: MODELS,
      selectedModelId: 'openai/gpt-4.1',
      profiles: PROFILES,
      activeProfileId: 'p-openai',
      labels,
      onSelectModel: vi.fn(),
      onSelectProfile: vi.fn(),
    });
    expect(entries).toHaveLength(MODELS.length + PROFILES.length);
    for (const item of entries) {
      expect(item.group).toBe('models');
      expect(item.snippet).toBeUndefined();
      expect(/\p{Extended_Pictographic}/u.test(item.label)).toBe(false);
    }

    // Bilingual keyword matching (provider, model ID, Chinese keywords)
    expect(filterPaletteEntries(entries, 'anthropic').map((e) => e.id)).toEqual(['model-anthropic/claude-sonnet-4']);
    expect(filterPaletteEntries(entries, 'deepseek-r1').map((e) => e.id)).toEqual([
      'model-deepseek/deepseek-r1',
      'model-profile-p-deepseek',
    ]);
    expect(filterPaletteEntries(entries, '服务商').map((e) => e.id)).toEqual([
      'model-profile-p-openai',
      'model-profile-p-deepseek',
    ]);

    // Group ordering in filterPaletteEntries puts models above sessions
    const mixed: PaletteEntry[] = [
      { id: 'sess-1', group: 'sessions', label: 'Claude chat', keywords: 'claude', run: () => {} },
      ...entries,
      { id: 'act-1', group: 'actions', label: 'Claude action', keywords: 'claude', run: () => {} },
    ];
    expect(filterPaletteEntries(mixed, 'claude').map((e) => e.group)).toEqual(['actions', 'models', 'sessions']);
  });

  it('executes model and profile switching in CommandPaletteModal and hides models in platform-gateway mode', async () => {
    vi.stubGlobal('window', {
      requestAnimationFrame: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
    });

    const hLocal = createHookHarness();
    harnesses.push(hLocal);
    const store = makeStore();
    const tree = renderWithHarness(hLocal, () =>
      CommandPaletteModal({ store, themeMode: 'light', onToggleQuickTheme: () => {} }),
    );
    const closeSpy = vi.fn();
    const dialogEl = collectElements(tree, (el) => el.type === 'dialog')[0];
    const dialogRef = (dialogEl as unknown as { props?: { ref?: { current: unknown } }; ref?: { current: unknown } })?.props?.ref
      ?? (dialogEl as unknown as { ref?: { current: unknown } })?.ref;
    if (dialogRef && typeof dialogRef === 'object') {
      dialogRef.current = { close: closeSpy, open: true, showModal: vi.fn() };
    }

    const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
    const claudeOpt = options.find((opt) => extractText(opt).includes('Claude Sonnet 4'));
    const deepseekProfileOpt = options.find((opt) => extractText(opt).includes('DeepSeek Direct'));
    expect(claudeOpt).toBeDefined();
    expect(deepseekProfileOpt).toBeDefined();

    // Selecting model entry closes dialog and invokes setSelectedModelId
    (claudeOpt!.props.onClick as () => void)();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(store.setSelectedModelId).toHaveBeenCalledWith('anthropic/claude-sonnet-4');

    // Selecting profile entry closes dialog and runs selectModelProfile
    (deepseekProfileOpt!.props.onClick as () => void)();
    expect(closeSpy).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => {
      expect(store.updateSettings).toHaveBeenCalledWith({ activeModelProfileId: 'p-deepseek' });
      expect(store.setSelectedModelId).toHaveBeenCalledWith('deepseek/deepseek-r1');
    });

    // Platform gateway mode hides models group completely
    const hGateway = createHookHarness();
    harnesses.push(hGateway);
    const gwStore = makeStore({ connectionMode: 'platform-gateway' });
    const gwTree = renderWithHarness(hGateway, () =>
      CommandPaletteModal({ store: gwStore, themeMode: 'light', onToggleQuickTheme: () => {} }),
    );
    const gwOptions = collectElements(gwTree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(gwOptions.some((opt) => extractText(opt).includes('Claude Sonnet 4'))).toBe(false);
    expect(gwOptions.some((opt) => extractText(opt).includes('DeepSeek Direct'))).toBe(false);

    // Non-gateway host viewing an active AgentHub remote session also hides local models/profiles
    const hRemote = createHookHarness();
    harnesses.push(hRemote);
    const remoteAgentHub = {
      activeSession: {
        runnerId: 'runner-1',
        hubSessionId: 'hub-sess-1',
        title: 'Remote Codex Session',
        agent: 'codex',
        workspacePath: '/workspace/app',
        online: true,
      },
      runners: [{ id: 'runner-1', deviceName: 'Workstation', online: true }],
      sessions: [],
      verifiedLocalRunnerId: null,
      activeTarget: { runnerId: 'runner-1', hubSessionId: 'hub-sess-1' },
      activeItems: [],
      activePlanSteps: [],
      streamState: 'connected',
      refreshSnapshot: vi.fn(),
    } as unknown as Parameters<typeof CommandPaletteModal>[0]['agentHub'];
    const remoteStore = makeStore({ connectionMode: 'server-hub' });
    const remoteTree = renderWithHarness(hRemote, () =>
      CommandPaletteModal({
        store: remoteStore,
        agentHub: remoteAgentHub,
        themeMode: 'light',
        onToggleQuickTheme: () => {},
      }),
    );
    const remoteOptions = collectElements(remoteTree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(remoteOptions.some((opt) => extractText(opt).includes('Claude Sonnet 4'))).toBe(false);
    expect(remoteOptions.some((opt) => extractText(opt).includes('DeepSeek Direct'))).toBe(false);
    expect(remoteOptions.some((opt) => extractText(opt).includes('GPT-4.1'))).toBe(false);
  });
});

describe('ComposerModelList model search, IME guard, and profile reset', () => {
  const harnesses: HookHarness[] = [];
  afterEach(() => {
    while (harnesses.length > 0) unmountHarness(harnesses.pop()!);
  });

  const renderPopover = (h: HookHarness, store: OsmatProductStore, onClose = vi.fn()) =>
    renderWithHarness(h, () =>
      ComposerModelList({
        store,
        advOpen: false,
        onAdvOpenChange: vi.fn(),
        strengthItems: [{ value: 'auto', label: 'Auto', desc: 'Auto' }],
        onSelectAgent: vi.fn(),
        onClose,
      }),
    );

  const getSearchInput = (tree: ReactNode) =>
    collectElements(tree, (el) => el.type === 'input' && el.props.type === 'search')[0];

  const getModelButtons = (tree: ReactNode) => {
    const scrollEl = collectElements(tree, (el) => el.props.className === 'composer-model-scroll')[0];
    return scrollEl
      ? collectElements(scrollEl, (el) => el.type === 'button' && el.props.className === 'composer-tier-option')
      : [];
  };

  it('filters models by displayName, ID, and provider, clears query, and resets query when active profile changes', () => {
    const h = createHookHarness();
    harnesses.push(h);
    const store = makeStore();

    let tree = renderPopover(h, store);
    expect(getModelButtons(tree)).toHaveLength(3);

    // Filter by provider
    (getSearchInput(tree)!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'anthropic' } });
    tree = renderPopover(h, store);
    expect(getModelButtons(tree).map((b) => extractText(b))).toEqual(['Claude Sonnet 4']);

    // Filter by model ID
    (getSearchInput(tree)!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'deepseek-r1' } });
    tree = renderPopover(h, store);
    expect(getModelButtons(tree).map((b) => extractText(b))).toEqual(['DeepSeek R1']);

    // Empty state on non-matching query
    (getSearchInput(tree)!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'no-such-model' } });
    tree = renderPopover(h, store);
    expect(getModelButtons(tree)).toHaveLength(0);
    expect(collectElements(tree, (el) => el.props.role === 'status')).toHaveLength(1);

    // Clear button restores full list
    const clearBtn = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'remote-search-clear')[0];
    expect(clearBtn).toBeDefined();
    (clearBtn!.props.onClick as () => void)();
    tree = renderPopover(h, store);
    expect(getModelButtons(tree)).toHaveLength(3);

    // Query resets when activeModelProfileId changes
    (getSearchInput(tree)!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'gpt' } });
    tree = renderPopover(h, store);
    expect(getSearchInput(tree)!.props.value).toBe('gpt');

    const switchedStore = makeStore({
      settings: { ...store.settings, activeModelProfileId: 'p-deepseek' },
    });
    renderPopover(h, switchedStore);
    tree = renderPopover(h, switchedStore);
    expect(getSearchInput(tree)!.props.value).toBe('');
  });

  it('handles ArrowDown focus handoff, Enter selection, and IME composition suppression', () => {
    const h = createHookHarness();
    harnesses.push(h);
    const store = makeStore();
    const onClose = vi.fn();

    let tree = renderPopover(h, store, onClose);
    (getSearchInput(tree)!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'claude' } });
    tree = renderPopover(h, store, onClose);

    // Attach mock listRef for ArrowDown focus handoff
    const scrollEl = collectElements(tree, (el) => el.props.className === 'composer-model-scroll')[0];
    const focusFirst = vi.fn();
    const listRefObj = (scrollEl as unknown as { props?: { ref?: { current: unknown } }; ref?: { current: unknown } })?.props?.ref
      ?? (scrollEl as unknown as { ref?: { current: unknown } })?.ref;
    if (listRefObj && typeof listRefObj === 'object') {
      listRefObj.current = {
        querySelector: (selector: string) => (selector === 'button:not(:disabled)' ? { focus: focusFirst } : null),
      };
    }

    const input = getSearchInput(tree)!;
    const onKeyDown = input.props.onKeyDown as (e: Record<string, unknown>) => void;
    const onCompositionStart = input.props.onCompositionStart as () => void;
    const onCompositionEnd = input.props.onCompositionEnd as (e: { timeStamp: number }) => void;

    // ArrowDown moves focus to first enabled model button
    const preventArrow = vi.fn();
    onKeyDown({ key: 'ArrowDown', preventDefault: preventArrow, timeStamp: 100 });
    expect(preventArrow).toHaveBeenCalledTimes(1);
    expect(focusFirst).toHaveBeenCalledTimes(1);

    // IME composition suppresses Enter (active composition + post-compositionend window)
    const preventIme = vi.fn();
    onCompositionStart();
    onKeyDown({ key: 'Enter', preventDefault: preventIme, timeStamp: 200 });
    onCompositionEnd({ timeStamp: 210 });
    onKeyDown({ key: 'Enter', preventDefault: preventIme, timeStamp: 230 });
    expect(preventIme).not.toHaveBeenCalled();
    expect(store.setSelectedModelId).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const preventConfirm = vi.fn();
    onKeyDown({ key: 'Enter', preventDefault: preventConfirm, timeStamp: 500 });
    expect(preventConfirm).toHaveBeenCalledTimes(1);
    expect(store.setSelectedModelId).toHaveBeenCalledWith('anthropic/claude-sonnet-4');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

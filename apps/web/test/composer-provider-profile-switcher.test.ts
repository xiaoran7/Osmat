/**
 * Behavioral tests for the saved provider profile switcher inside `ComposerModelList`.
 * Covers visibility thresholds (0/1 vs 2+ profiles), atomic profile switching via
 * `updateSettings` + `refreshBootstrap`, `selectedModelId` sync and empty fallback,
 * active-profile no-op, concurrent click locking, failed-switch preservation, and
 * unmount safety.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelProviderProfile } from '../src/state/modelProviderProfiles';
import type { OsmatProductStore } from '../src/types/product';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  setStateCallsAfterUnmount: number;
  unmounted: boolean;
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
  return {
    cursor: 0,
    states: [],
    refs: [],
    effects: [],
    pendingEffects: [],
    setStateCallsAfterUnmount: 0,
    unmounted: false,
  };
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
  h.unmounted = true;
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
        if (h.unmounted) h.setStateCallsAfterUnmount += 1;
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useContext<T>(ctx: Parameters<typeof actual.useContext<T>>[0]) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue?: T })._currentValue as T;
    },
  };
});

import { ComposerModelList } from '../src/components/ComposerModelPopover';
import { IconCheck } from '../src/components/Icons';
import { ModelVendorIcon } from '../src/components/ModelVendorIcon';

type ElementNode = ReactElement<{
  className?: string;
  role?: string;
  disabled?: boolean;
  'aria-pressed'?: boolean;
  'aria-label'?: string;
  provider?: string;
  title?: string;
  onClick?: () => void;
  children?: unknown;
}>;

function collectElements(node: unknown, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const el = node as ElementNode;
    if (predicate(el)) out.push(el);
    collectElements(el.props.children, predicate, out);
  }
  return out;
}

function makeProfile(overrides: Partial<ModelProviderProfile> & { id: string; name: string }): ModelProviderProfile {
  return {
    presetId: 'openai',
    baseUrl: 'https://api.openai.com',
    apiKey: '',
    hasApiKey: true,
    apiKeyMasked: 'sk-***',
    defaultModelId: 'gpt-4.1',
    ...overrides,
  };
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    models: [
      { id: 'gpt-4.1', displayName: 'GPT-4.1', provider: 'openai', supportedEfforts: [] },
      { id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai', supportedEfforts: [] },
    ],
    selectedModelId: 'gpt-4.1',
    setSelectedModelId: vi.fn(),
    agents: [{ id: 'osmat', label: 'Osmat', available: true }],
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    setStrengthProfile: vi.fn(),
    setSettingsOpen: vi.fn(),
    updateSettings: vi.fn().mockResolvedValue(true),
    refreshBootstrap: vi.fn().mockResolvedValue(undefined),
    settings: {
      startInstruction: '',
      defaultModelId: 'gpt-4.1',
      defaultHarnessMode: 'auto',
      defaultExecutionPlane: 'auto',
      upstreamBaseUrl: 'https://api.openai.com',
      upstreamApiKey: '',
      sidebarPages: ['chat'],
      modelProfiles: [],
      activeModelProfileId: '',
    },
    ...overrides,
  } as unknown as OsmatProductStore;
}

const STRENGTH_ITEMS = [{ value: 'auto' as const, label: 'Auto', desc: 'Auto' }];

function renderList(
  h: HookHarness,
  store: OsmatProductStore,
  callbacks?: { onBack?: () => void; onClose?: () => void },
) {
  const tree = renderWithHarness(h, () =>
    ComposerModelList({
      store,
      advOpen: false,
      onAdvOpenChange: vi.fn(),
      strengthItems: STRENGTH_ITEMS,
      onSelectAgent: vi.fn(),
      onBack: callbacks?.onBack ?? vi.fn(),
      onClose: callbacks?.onClose ?? vi.fn(),
    }),
  );
  flushEffects(h);
  return tree;
}

function getProfileButtons(tree: unknown): ElementNode[] {
  return collectElements(
    tree,
    (el) => el.type === 'button' && Boolean(el.props.className?.includes('composer-profile-pill')),
  );
}

describe('ComposerModelList saved provider profile switcher', () => {
  const harnesses: HookHarness[] = [];
  afterEach(() => {
    while (harnesses.length > 0) {
      unmountHarness(harnesses.pop()!);
    }
  });

  it('hides the switcher when 0 or 1 saved profiles exist', () => {
    const h0 = createHookHarness();
    harnesses.push(h0);
    const storeZero = makeStore({
      settings: { ...makeStore().settings, modelProfiles: undefined, activeModelProfileId: undefined },
    });
    expect(getProfileButtons(renderList(h0, storeZero))).toHaveLength(0);

    const h1 = createHookHarness();
    harnesses.push(h1);
    const storeOne = makeStore({
      settings: {
        ...makeStore().settings,
        modelProfiles: [makeProfile({ id: 'p-openai', name: 'OpenAI' })],
        activeModelProfileId: 'p-openai',
      },
    });
    expect(getProfileButtons(renderList(h1, storeOne))).toHaveLength(0);
  });

  it('renders vendor icons, names, and active check mark when 2+ profiles exist', () => {
    const h = createHookHarness();
    harnesses.push(h);
    const profiles = [
      makeProfile({ id: 'p-openai', name: 'OpenAI Prod', presetId: 'openai', defaultModelId: 'gpt-4.1' }),
      makeProfile({ id: 'p-anthropic', name: 'Claude Work', presetId: 'anthropic', defaultModelId: 'claude-sonnet-4' }),
    ];
    const store = makeStore({
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });

    const tree = renderList(h, store);
    const buttons = getProfileButtons(tree);
    expect(buttons).toHaveLength(2);

    expect(buttons[0].props['aria-pressed']).toBe(true);
    expect(buttons[0].props.className).toContain('active');
    expect(buttons[0].props.title).toBe('OpenAI Prod');
    expect(collectElements(buttons[0], (el) => el.type === ModelVendorIcon)[0]?.props.provider).toBe('openai');
    expect(collectElements(buttons[0], (el) => el.type === IconCheck)).toHaveLength(1);

    expect(buttons[1].props['aria-pressed']).toBe(false);
    expect(buttons[1].props.className).not.toContain('active');
    expect(buttons[1].props.title).toBe('Claude Work');
    expect(collectElements(buttons[1], (el) => el.type === ModelVendorIcon)[0]?.props.provider).toBe('anthropic');
    expect(collectElements(buttons[1], (el) => el.type === IconCheck)).toHaveLength(0);
  });

  it('switches profiles via updateSettings and refreshBootstrap, selects defaultModelId, and keeps popover open', async () => {
    const h = createHookHarness();
    harnesses.push(h);
    const onBack = vi.fn();
    const onClose = vi.fn();
    const profiles = [
      makeProfile({ id: 'p-openai', name: 'OpenAI', presetId: 'openai', defaultModelId: 'gpt-4.1' }),
      makeProfile({ id: 'p-deepseek', name: 'DeepSeek', presetId: 'deepseek', defaultModelId: 'deepseek-reasoner' }),
    ];
    const store = makeStore({
      refreshBootstrap: vi.fn().mockResolvedValue({
        ok: true,
        models: [{ id: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner', provider: 'deepseek', supportedEfforts: ['high'] }],
      }),
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });

    const tree = renderList(h, store, { onBack, onClose });
    const buttons = getProfileButtons(tree);
    buttons[1].props.onClick?.();

    await vi.waitFor(() => {
      expect(store.setSelectedModelId).toHaveBeenCalledWith('deepseek-reasoner');
    });

    expect(store.updateSettings).toHaveBeenCalledTimes(1);
    expect(store.updateSettings).toHaveBeenCalledWith({ activeModelProfileId: 'p-deepseek' });
    expect(store.refreshBootstrap).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const afterTree = renderList(h, store, { onBack, onClose });
    expect(getProfileButtons(afterTree).every((b) => !b.props.disabled)).toBe(true);
  });

  it('preserves existing models[0] fallback when target defaultModelId is empty', async () => {
    const h = createHookHarness();
    harnesses.push(h);
    const profiles = [
      makeProfile({ id: 'p-openai', name: 'OpenAI', presetId: 'openai', defaultModelId: 'gpt-4.1' }),
      makeProfile({ id: 'p-ollama', name: 'Local Ollama', presetId: 'ollama', defaultModelId: '' }),
    ];
    const store = makeStore({
      selectedModelId: '',
      models: [{ id: 'llama3.3', displayName: 'Llama 3.3', provider: 'ollama', supportedEfforts: [] }],
      refreshBootstrap: vi.fn().mockResolvedValue({
        ok: true,
        models: [{ id: 'llama3.3', displayName: 'Llama 3.3', provider: 'ollama', supportedEfforts: [] }],
      }),
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });

    const tree = renderList(h, store);
    getProfileButtons(tree)[1].props.onClick?.();

    await vi.waitFor(() => {
      expect(store.refreshBootstrap).toHaveBeenCalledTimes(1);
    });
    expect(store.setSelectedModelId).not.toHaveBeenCalled();

    const afterTree = renderList(h, store);
    const modelButtons = collectElements(
      afterTree,
      (el) => el.type === 'button' && Boolean(el.props.className?.includes('composer-tier-option')),
    );
    expect(modelButtons[0]?.props['aria-pressed']).toBe(true);
  });

  it('ignores clicks on the already-active profile', async () => {
    const h = createHookHarness();
    harnesses.push(h);
    const profiles = [
      makeProfile({ id: 'p-openai', name: 'OpenAI', presetId: 'openai' }),
      makeProfile({ id: 'p-gemini', name: 'Gemini', presetId: 'gemini' }),
    ];
    const store = makeStore({
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });

    const tree = renderList(h, store);
    getProfileButtons(tree)[0].props.onClick?.();
    await Promise.resolve();

    expect(store.updateSettings).not.toHaveBeenCalled();
    expect(store.refreshBootstrap).not.toHaveBeenCalled();
    expect(store.setSelectedModelId).not.toHaveBeenCalled();
  });

  it('blocks concurrent clicks and locks buttons while switching', async () => {
    const h = createHookHarness();
    harnesses.push(h);
    let resolveSave!: (ok: boolean) => void;
    const updateSettings = vi.fn(
      () => new Promise<boolean>((resolve) => { resolveSave = resolve; }),
    );
    const profiles = [
      makeProfile({ id: 'p-openai', name: 'OpenAI', presetId: 'openai' }),
      makeProfile({ id: 'p-anthropic', name: 'Anthropic', presetId: 'anthropic', defaultModelId: 'claude-sonnet-4' }),
      makeProfile({ id: 'p-gemini', name: 'Gemini', presetId: 'gemini', defaultModelId: 'gemini-2.5-pro' }),
    ];
    const store = makeStore({
      updateSettings,
      refreshBootstrap: vi.fn().mockResolvedValue({
        ok: true,
        models: [{ id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic', supportedEfforts: [] }],
      }),
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });

    const tree1 = renderList(h, store);
    const buttons1 = getProfileButtons(tree1);
    buttons1[1].props.onClick?.();
    // Synchronous second click before re-render must be blocked by switchingRef
    buttons1[2].props.onClick?.();
    expect(updateSettings).toHaveBeenCalledTimes(1);

    const treeWhileSwitching = renderList(h, store);
    const buttonsWhileSwitching = getProfileButtons(treeWhileSwitching);
    expect(buttonsWhileSwitching.every((b) => b.props['aria-busy'] === true && !b.props.disabled)).toBe(true);
    const statusNodes = collectElements(treeWhileSwitching, (el) => el.props.role === 'status');
    expect(statusNodes).toHaveLength(1);

    resolveSave(true);
    await vi.waitFor(() => {
      expect(store.setSelectedModelId).toHaveBeenCalledWith('claude-sonnet-4');
    });

    const treeAfter = renderList(h, store);
    expect(getProfileButtons(treeAfter).every((b) => b.props['aria-busy'] === false && !b.props.disabled)).toBe(true);
    expect(collectElements(treeAfter, (el) => el.props.role === 'status')).toHaveLength(0);
  });

  it('preserves state when updateSettings returns false or rejects', async () => {
    const h = createHookHarness();
    harnesses.push(h);
    const profiles = [
      makeProfile({ id: 'p-openai', name: 'OpenAI', presetId: 'openai', defaultModelId: 'gpt-4.1' }),
      makeProfile({ id: 'p-anthropic', name: 'Anthropic', presetId: 'anthropic', defaultModelId: 'claude-sonnet-4' }),
    ];

    const storeFalse = makeStore({
      updateSettings: vi.fn().mockResolvedValue(false),
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });
    const treeFalse = renderList(h, storeFalse);
    getProfileButtons(treeFalse)[1].props.onClick?.();
    await vi.waitFor(() => {
      expect(storeFalse.updateSettings).toHaveBeenCalledTimes(1);
    });
    expect(storeFalse.refreshBootstrap).not.toHaveBeenCalled();
    expect(storeFalse.setSelectedModelId).not.toHaveBeenCalled();
    expect(getProfileButtons(renderList(h, storeFalse)).every((b) => !b.props.disabled)).toBe(true);

    const storeReject = makeStore({
      updateSettings: vi.fn().mockRejectedValue(new Error('network error')),
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });
    const treeReject = renderList(h, storeReject);
    getProfileButtons(treeReject)[1].props.onClick?.();
    await vi.waitFor(() => {
      expect(storeReject.updateSettings).toHaveBeenCalledTimes(1);
    });
    expect(storeReject.refreshBootstrap).not.toHaveBeenCalled();
    expect(storeReject.setSelectedModelId).not.toHaveBeenCalled();
    expect(getProfileButtons(renderList(h, storeReject)).every((b) => !b.props.disabled)).toBe(true);
  });

  it('guards local state updates when unmounted while switching', async () => {
    const h = createHookHarness();
    harnesses.push(h);
    let resolveSave!: (ok: boolean) => void;
    const updateSettings = vi.fn(
      () => new Promise<boolean>((resolve) => { resolveSave = resolve; }),
    );
    const profiles = [
      makeProfile({ id: 'p-openai', name: 'OpenAI', presetId: 'openai' }),
      makeProfile({ id: 'p-anthropic', name: 'Anthropic', presetId: 'anthropic', defaultModelId: 'claude-sonnet-4' }),
    ];
    const store = makeStore({
      updateSettings,
      settings: { ...makeStore().settings, modelProfiles: profiles, activeModelProfileId: 'p-openai' },
    });

    const tree = renderList(h, store);
    getProfileButtons(tree)[1].props.onClick?.();
    unmountHarness(h);

    resolveSave(true);
    await vi.waitFor(() => {
      expect(store.refreshBootstrap).toHaveBeenCalledTimes(1);
    });
    expect(h.setStateCallsAfterUnmount).toBe(0);
  });
});

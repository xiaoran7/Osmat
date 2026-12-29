/**
 * Regression Suite for Scoped Remote Launch Preferences & Reactive Reload.
 * Covers gateway/account key partitioning, anonymous-only legacy fallback,
 * reactive reload on mounted hooks, and co-existing scope + capability listeners
 * across same-gateway account switches and switch-backs.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  storeUnsubs: Map<number, { subscribe: (cb: () => void) => () => void; unsub: () => void }>;
  onNotify: () => void;
}

let activeHarness: HookHarness | null = null;
function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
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
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const idx = h.cursor++;
      const existing = h.storeUnsubs.get(idx);
      if (!existing || existing.subscribe !== subscribe) {
        existing?.unsub();
        h.storeUnsubs.set(idx, { subscribe, unsub: subscribe(h.onNotify) });
      }
      return getSnapshot();
    },
  };
});

import { AgentHubComposer } from '../src/components/AgentHubComposer';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { readRememberedRemoteAgent, writeRememberedRemoteAgent } from '../src/lib/agenthubWorkspaceFormat';
import {
  clearPlatformTenantCaches,
  isRemoteComposerStorageKey,
  isTenantScopedDynamicKey,
} from '../src/lib/platformCacheReset';
import { composerKey } from '../src/state/composerPreferences';
import {
  getRemoteComposerSyncStatus,
  hasExplicitRemotePreferenceAccount,
  resetRemotePreferenceStateForTest,
  setRemotePreferenceScope,
  subscribeRemoteComposerSyncStatus,
  subscribeRemotePreferenceScope,
  syncPendingChoices,
} from '../src/state/remoteSessionPreferences';
import {
  readRemoteChoice,
  readWelcomeTarget,
  rememberedFolderLaunch,
  restoreRemoteTarget,
  useRemoteComposerPreferences,
  useRemoteLaunchTarget,
} from '../src/state/useRemoteComposerPreferences';

function stubStorageWindow() {
  const store = new Map<string, string>();
  const storage = {
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal('document', {
    hidden: false,
    documentElement: { lang: 'zh-CN' },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  return { store };
}

function mountHook<T>(renderFn: () => T) {
  let latest!: T;
  const harness: HookHarness = {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    storeUnsubs: new Map(),
    onNotify: () => { render(); },
  };
  const render = () => {
    for (let pass = 0; pass < 4; pass += 1) {
      const prevStates = [...harness.states];
      harness.cursor = 0;
      harness.pendingEffects = [];
      activeHarness = harness;
      try {
        latest = renderFn();
      } finally {
        activeHarness = null;
      }
      const effectsToRun = harness.pendingEffects;
      for (const eff of effectsToRun) {
        const prev = harness.effects[eff.index];
        if (!prev || depsChanged(prev.deps, eff.deps)) {
          prev?.cleanup?.();
          const cleanup = eff.create();
          harness.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      }
      const changed = harness.states.length !== prevStates.length || harness.states.some((v, i) => !Object.is(v, prevStates[i]));
      if (!changed) break;
    }
    return latest;
  };
  const unmount = () => {
    for (const eff of harness.effects) eff?.cleanup?.();
    for (const sub of harness.storeUnsubs.values()) sub.unsub();
    harness.storeUnsubs.clear();
  };
  render();
  return { get: () => latest, render, unmount };
}

describe('Remote launch preference scope isolation & reactive reload', () => {
  beforeEach(() => {
    resetRemotePreferenceStateForTest();
    stubStorageWindow();
  });

  afterEach(() => {
    resetRemotePreferenceStateForTest();
    vi.unstubAllGlobals();
  });

  it('restores only valid levels for a model in the current remote session', () => {
    const scope = { runnerId: 'runner', agent: 'codex', workspacePath: '/repo', hubSessionId: 'first' };
    const options = [
      { id: 'reasoning', displayName: 'Reasoning', reasoningEfforts: ['low', 'high'] },
      { id: 'limited', displayName: 'Limited', reasoningEfforts: ['low'] },
      { id: 'fixed', displayName: 'Fixed', reasoningEfforts: [] },
    ];
    const hook = mountHook(() => useRemoteComposerPreferences(scope, options));
    const select = (id: string, effort: string) => {
      hook.get().setSelectedModel(id);
      hook.render();
      expect(hook.get()).toMatchObject({ selectedModel: id, effectiveEffort: effort });
    };
    select('reasoning', '');
    hook.get().setEffort('high');
    select('limited', '');
    hook.get().setEffort('low');
    select('reasoning', 'high');
    select('fixed', '');
    select('limited', 'low');
    select('reasoning', 'high');
    select('fixed', '');
    options[0]!.reasoningEfforts = ['low'];
    select('reasoning', '');
    scope.hubSessionId = 'second';
    hook.render();
    select('limited', '');
    hook.unmount();
  });

  it('partitions launch target, remote model/effort, permission, and agent keys across accounts with anonymous-only legacy fallback', () => {
    const scopeA = { endpoint: 'https://gw.example', account: 'acct-a', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw.example', account: 'acct-b', explicitAccount: true };
    const scopeAnon = { endpoint: 'https://gw.example', account: 'hash-local', explicitAccount: false };
    const runner: RemoteRunnerInfo = {
      id: 'runner-a',
      deviceName: 'Workstation-A',
      online: true,
      workspaces: ['/repo'],
      workspaceLabels: { '/repo': '/repo' },
      availableAgents: [
        { id: 'codex', label: 'Codex', available: true, launchable: true },
        { id: 'claude_code', label: 'Claude', available: true, launchable: true },
      ],
      models: {
        agents: {
          codex: [{ id: 'gpt-5.4-pro', displayName: 'GPT-5.4 Pro', reasoningEfforts: ['low', 'high', 'xhigh'] }],
        },
      },
    };
    const targetA = {
      runnerId: 'runner-a', runnerName: 'Workstation-A', workspacePath: '/repo', label: 'repo', agentType: 'codex',
    };

    // Seed legacy unscoped keys
    window.localStorage.setItem(composerKey('target'), JSON.stringify(targetA));
    window.localStorage.setItem(composerKey('remote', 'runner-a', 'codex'), JSON.stringify({ model: 'gpt-5.4-pro', effort: 'xhigh' }));
    window.localStorage.setItem(composerKey('permission', 'runner-a', 'codex', '/repo'), 'auto');
    window.localStorage.setItem('osmat.v26.remote-launch-agent.runner-a', 'codex');

    // Anonymous scope (`explicitAccount === false`) reads legacy unscoped keys as fallback
    setRemotePreferenceScope(scopeAnon);
    expect(hasExplicitRemotePreferenceAccount()).toBe(false);
    expect(readWelcomeTarget()).toEqual(targetA);
    expect(restoreRemoteTarget([runner], true)?.runnerId).toBe('runner-a');
    expect(readRememberedRemoteAgent('runner-a')).toBe('codex');
    expect(readRemoteChoice({ runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo' }))
      .toMatchObject({ model: 'gpt-5.4-pro', effort: 'xhigh', permissionMode: 'auto' });
    expect(rememberedFolderLaunch(runner, '/repo'))
      .toEqual({ agentType: 'codex', model: 'gpt-5.4-pro', effort: 'xhigh', permissionMode: 'auto' });

    // Writing a scoped null target in anonymous scope prevents legacy resurrection
    window.localStorage.setItem(composerKey('target', 'https://gw.example::hash-local'), 'null');
    expect(readWelcomeTarget()).toBeUndefined();

    // Explicit Account B ignores legacy unscoped keys completely
    setRemotePreferenceScope(scopeB);
    expect(hasExplicitRemotePreferenceAccount()).toBe(true);
    expect(readWelcomeTarget()).toBeUndefined();
    expect(restoreRemoteTarget([runner], true)).toBeNull();
    expect(readRememberedRemoteAgent('runner-a')).toBe('');
    expect(readRemoteChoice({ runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo' }))
      .toEqual({ model: '', custom: false, effort: '', permissionMode: 'bypassPermissions' });
    expect(rememberedFolderLaunch(runner, '/repo')).toBeUndefined();

    // Account A writes scoped keys; Account B sees zero leaks across all readers and unset session permissionMode
    setRemotePreferenceScope(scopeA);
    writeRememberedRemoteAgent('runner-a', 'codex');
    window.localStorage.setItem(composerKey('target', 'https://gw.example::acct-a'), JSON.stringify(targetA));
    window.localStorage.setItem(composerKey('remote', 'https://gw.example::acct-a', 'runner-a', 'codex'), JSON.stringify({ model: 'gpt-5.4-pro', effort: 'xhigh' }));
    window.localStorage.setItem(composerKey('permission', 'https://gw.example::acct-a', 'runner-a', 'codex', '/repo'), 'auto');
    expect(readWelcomeTarget()).toEqual(targetA);
    expect(rememberedFolderLaunch(runner, '/repo')).toEqual({
      agentType: 'codex', model: 'gpt-5.4-pro', effort: 'xhigh', permissionMode: 'auto',
    });

    setRemotePreferenceScope(scopeB);
    expect(readWelcomeTarget()).toBeUndefined();
    expect(restoreRemoteTarget([runner], true)).toBeNull();
    expect(readRememberedRemoteAgent('runner-a')).toBe('');
    expect(readRemoteChoice({ runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo' }))
      .toEqual({ model: '', custom: false, effort: '', permissionMode: 'bypassPermissions' });
    expect(readRemoteChoice({
      runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo', hubSessionId: 'hub-b', composer: { revision: 1 },
    })).toEqual({ model: '', custom: false, effort: '', permissionMode: 'bypassPermissions' });
    expect(rememberedFolderLaunch(runner, '/repo')).toBeUndefined();
  });

  it('reactively reloads model preferences and capability notices across same-gateway account switch and switch-back', () => {
    const scopeA = { endpoint: 'https://gw.example', account: 'acct-a', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw.example', account: 'acct-b', explicitAccount: true };
    const targetA = {
      runnerId: 'runner-a', runnerName: 'Workstation-A', workspacePath: '/repo', label: 'repo', agentType: 'codex',
    };
    const modelOptions = [
      { id: 'gpt-5.4-pro', displayName: 'GPT-5.4 Pro', reasoningEfforts: ['low', 'xhigh'] },
      { id: 'o3', displayName: 'o3', reasoningEfforts: ['low', 'high'] },
    ];
    const legacySessionA: RemoteSessionInfo = {
      runnerId: 'runner-a',
      hubSessionId: 'hub-a',
      agent: 'codex',
      workspacePath: '/repo',
      title: 'Legacy Session A',
      online: true,
      controlConnected: true,
      executionState: 'idle',
      composer: undefined,
    };
    const renderComposer = (session: RemoteSessionInfo) => renderToStaticMarkup(createElement(AgentHubComposer, {
      session,
      runnerLabel: 'Workstation-A',
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      browserOnline: true,
      promptDraft: '',
      queuedPrompt: '',
      attachments: [],
      setAttachments: vi.fn(),
      onPromptDraftChange: vi.fn(),
      onSubmitPrompt: async () => {},
      onInterrupt: vi.fn(),
      onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(),
      onCancelQueued: vi.fn(),
    }));

    const scopeListener = vi.fn();
    const capabilityListener = vi.fn();
    const unsubScope = subscribeRemotePreferenceScope(scopeListener);
    const unsubCapability = subscribeRemoteComposerSyncStatus(capabilityListener);

    setRemotePreferenceScope(scopeA);
    expect(scopeListener).toHaveBeenCalledTimes(1);
    expect(capabilityListener).toHaveBeenCalledTimes(1);

    const targetHook = mountHook(() => useRemoteLaunchTarget(null, undefined, false, true));
    let workspacePath = '';
    const prefsHook = mountHook(() => useRemoteComposerPreferences(
      { runnerId: 'runner-a', agent: 'codex', workspacePath },
      modelOptions,
      true,
    ));

    // Account A selects target, model, effort, pending permission, and observes unsupported capability
    targetHook.get()[1](targetA);
    targetHook.render();
    prefsHook.get().setSelectedModel('gpt-5.4-pro');
    prefsHook.get().setEffort('xhigh');
    prefsHook.get().setPermissionMode('auto');
    syncPendingChoices([legacySessionA]);
    prefsHook.render();
    expect(targetHook.get()[0]).toEqual(targetA);
    expect(prefsHook.get()).toMatchObject({
      selectedModel: 'gpt-5.4-pro',
      effectiveEffort: 'xhigh',
      permissionMode: 'auto',
      composerSyncStatus: 'unsupported',
    });
    expect(renderComposer(legacySessionA)).toContain('data-composer-sync-capability="unsupported"');

    // Switch to Account B on the SAME gateway: both listeners fire, model/target/pending permission reset, capability notice clears
    const scopeCallsBeforeB = scopeListener.mock.calls.length;
    const capCallsBeforeB = capabilityListener.mock.calls.length;
    setRemotePreferenceScope(scopeB);
    expect(scopeListener.mock.calls.length).toBe(scopeCallsBeforeB + 1);
    expect(capabilityListener.mock.calls.length).toBe(capCallsBeforeB + 1);
    expect(hasExplicitRemotePreferenceAccount()).toBe(true);
    expect(targetHook.get()[0]).toBeNull();
    expect(prefsHook.get()).toMatchObject({
      selectedModel: '',
      effectiveEffort: '',
      permissionMode: 'bypassPermissions',
      composerSyncStatus: 'unknown',
    });
    expect(getRemoteComposerSyncStatus()).toBe('unknown');
    expect(renderComposer({ ...legacySessionA, composer: { revision: 1, model: 'o3', effort: 'low', permissionMode: 'auto' } }))
      .not.toContain('data-composer-sync-capability="unsupported"');

    // Selecting a folder in Account B must NOT persist Account A's cleared pending permission
    workspacePath = '/repo';
    prefsHook.render();
    expect(prefsHook.get().permissionMode).toBe('bypassPermissions');
    expect(window.localStorage.getItem(composerKey('permission', 'https://gw.example::acct-b', 'runner-a', 'codex', '/repo'))).toBeNull();

    // Account B saves its own model preference
    prefsHook.get().setSelectedModel('o3');
    prefsHook.render();
    expect(prefsHook.get().selectedModel).toBe('o3');

    // Switch BACK to Account A on the SAME gateway: restores Account A's model/effort AND unsupported capability notice
    const scopeCallsBeforeReturn = scopeListener.mock.calls.length;
    const capCallsBeforeReturn = capabilityListener.mock.calls.length;
    setRemotePreferenceScope(scopeA);
    expect(scopeListener.mock.calls.length).toBe(scopeCallsBeforeReturn + 1);
    expect(capabilityListener.mock.calls.length).toBe(capCallsBeforeReturn + 1);
    expect(targetHook.get()[0]).toEqual(targetA);
    expect(prefsHook.get()).toMatchObject({
      selectedModel: 'gpt-5.4-pro',
      effectiveEffort: 'xhigh',
      composerSyncStatus: 'unsupported',
    });
    expect(getRemoteComposerSyncStatus()).toBe('unsupported');
    expect(renderComposer(legacySessionA)).toContain('data-composer-sync-capability="unsupported"');

    // Resetting state notifies both scope and capability subscribers and clears both states
    const scopeCallsBeforeReset = scopeListener.mock.calls.length;
    const capCallsBeforeReset = capabilityListener.mock.calls.length;
    resetRemotePreferenceStateForTest();
    expect(scopeListener.mock.calls.length).toBe(scopeCallsBeforeReset + 1);
    expect(capabilityListener.mock.calls.length).toBe(capCallsBeforeReset + 1);
    expect(hasExplicitRemotePreferenceAccount()).toBe(false);
    expect(getRemoteComposerSyncStatus()).toBe('unknown');
    expect(prefsHook.get().composerSyncStatus).toBe('unknown');

    targetHook.unmount();
    prefsHook.unmount();
    unsubScope();
    unsubCapability();
  });

  it('clears legacy and scoped remote-launch-agent and target keys on tenant cache reset', () => {
    window.localStorage.setItem('osmat.v26.remote-launch-agent.runner-alpha-1', 'codex');
    window.localStorage.setItem('osmat.v26.remote-launch-agent.["https://gw::acct-a","runner-alpha-1"]', 'codex');
    window.localStorage.setItem('osmat.composer.["target","https://gw::acct-a"]', '{"runnerId":"runner-alpha-1"}');
    window.localStorage.setItem('osmat.v24.ui-prefs', '{"theme":"dark"}');

    expect(isRemoteComposerStorageKey('osmat.composer.["target","https://gw::acct-a"]')).toBe(true);
    expect(isTenantScopedDynamicKey('osmat.v26.remote-launch-agent.runner-alpha-1')).toBe(true);
    expect(isTenantScopedDynamicKey('osmat.v26.remote-launch-agent.["https://gw::acct-a","runner-alpha-1"]')).toBe(true);

    clearPlatformTenantCaches();

    expect(window.localStorage.getItem('osmat.v26.remote-launch-agent.runner-alpha-1')).toBeNull();
    expect(window.localStorage.getItem('osmat.v26.remote-launch-agent.["https://gw::acct-a","runner-alpha-1"]')).toBeNull();
    expect(window.localStorage.getItem('osmat.composer.["target","https://gw::acct-a"]')).toBeNull();
    expect(window.localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"theme":"dark"}');
  });

  it('persists pre-folder auto permission under scoped key, restores on same-account reload, and isolates from another account', () => {
    const scopeA = { endpoint: 'https://gw.example', account: 'acct-a', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw.example', account: 'acct-b', explicitAccount: true };
    const modelOptions = [
      { id: 'gpt-5.4-pro', displayName: 'GPT-5.4 Pro', reasoningEfforts: ['low', 'high', 'xhigh'] },
      { id: 'o3', displayName: 'o3', reasoningEfforts: ['low', 'high'] },
    ];

    setRemotePreferenceScope(scopeA);
    let workspacePath = '';
    const firstMountA = mountHook(() => useRemoteComposerPreferences(
      { runnerId: 'runner-a', agent: 'codex', workspacePath },
      modelOptions,
      true,
    ));
    expect(firstMountA.get().permissionMode).toBe('bypassPermissions');

    // Select auto permission before choosing a folder; preserve across model/effort updates and '.'
    firstMountA.get().setPermissionMode('auto');
    firstMountA.render();
    firstMountA.get().setSelectedModel('gpt-5.4-pro');
    firstMountA.render();
    firstMountA.get().setEffort('xhigh');
    firstMountA.render();
    workspacePath = '.';
    firstMountA.render();
    firstMountA.get().setSelectedModel('o3');
    firstMountA.render();
    expect(firstMountA.get().permissionMode).toBe('auto');

    // Selecting a concrete folder persists 'auto' under Account A's scoped key (never legacy unscoped key)
    workspacePath = '/repo/app';
    firstMountA.render();
    expect(firstMountA.get().permissionMode).toBe('auto');
    expect(window.localStorage.getItem(composerKey('permission', 'https://gw.example::acct-a', 'runner-a', 'codex', '/repo/app'))).toBe('auto');
    expect(window.localStorage.getItem(composerKey('permission', 'runner-a', 'codex', '/repo/app'))).toBeNull();
    firstMountA.unmount();

    // Actual reload (fresh remount) under the same Account A restores 'auto'
    const reloadedA = mountHook(() => useRemoteComposerPreferences(
      { runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo/app' },
      modelOptions,
      true,
    ));
    expect(reloadedA.get().permissionMode).toBe('auto');
    expect(reloadedA.get().selectedModel).toBe('o3');
    expect(readRemoteChoice({ runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo/app' }).permissionMode).toBe('auto');
    reloadedA.unmount();

    // Another explicit account cannot read Account A's persisted permission on fresh mount or direct read
    setRemotePreferenceScope(scopeB);
    const freshMountB = mountHook(() => useRemoteComposerPreferences(
      { runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo/app' },
      modelOptions,
      true,
    ));
    expect(freshMountB.get().permissionMode).toBe('bypassPermissions');
    expect(readRemoteChoice({ runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo/app' }).permissionMode).toBe('bypassPermissions');
    expect(window.localStorage.getItem(composerKey('permission', 'https://gw.example::acct-b', 'runner-a', 'codex', '/repo/app'))).toBeNull();
    freshMountB.unmount();

    // Switching back and reloading Account A still restores 'auto'
    setRemotePreferenceScope(scopeA);
    const reloadedAAgain = mountHook(() => useRemoteComposerPreferences(
      { runnerId: 'runner-a', agent: 'codex', workspacePath: '/repo/app' },
      modelOptions,
      true,
    ));
    expect(reloadedAAgain.get().permissionMode).toBe('auto');
    reloadedAAgain.unmount();
  });
});

/**
 * Behavioral regression tests for shared draft cache synchronization and unmount flush:
 * - REPRO-1A: Paste then clear within 180 ms does not resurrect
 * - REPRO-1B: Send clear (clearAcceptedLocalDraft) then retype identical text persists
 * - REPRO-1C: Unmount at 100 ms flushes pending dirty draft (native & remote scopes)
 * - Cross-tab `storage` event sync/invalidation and `migrateSessionDraft` + `markMigrated` handoff
 * - Zero synchronous `localStorage.getItem` reads on keystrokes and zero redundant `localStorage.setItem` calls
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  refs: Array<{ current: unknown }>;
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
  return { cursor: 0, refs: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (prev?.cleanup) prev.cleanup();
    const cleanup = item.create();
    h.effects[item.index] = { deps: item.deps, cleanup };
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff?.cleanup) eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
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
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ index: idx, create, deps });
      }
    },
  };
});

import {
  flushPreReleaseSync,
  migrateSessionDraft,
  readSessionDraft,
  resetSessionDraftCacheForTest,
  useDraftPersistence,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';
import { resetComposerDraftScopeForTest, syncComposerDraftScope } from '../src/components/ComposerAuxiliaryBars';
import { clearAcceptedLocalDraft } from '../src/lib/composerSubmitPreflight';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';

const DRAFTS_KEY = 'osmat.v25.session-drafts';

interface StorageEventLike {
  key: string | null;
  oldValue?: string | null;
  newValue?: string | null;
}

interface TestEnv {
  store: Map<string, string>;
  getItemSpy: ReturnType<typeof vi.fn>;
  setItemSpy: ReturnType<typeof vi.fn>;
  dispatchStorage: (event: StorageEventLike) => void;
  dispatchBeforeUnload: () => void;
  dispatchPageHide: () => void;
  dispatchVisibilityHidden: () => void;
}

function installTestBrowserEnv(): TestEnv {
  const store = new Map<string, string>();
  const winListeners = new Map<string, Set<(event?: unknown) => void>>();
  const docListeners = new Map<string, Set<(event?: unknown) => void>>();

  const getItemSpy = vi.fn((key: string) => store.get(key) ?? null);
  const setItemSpy = vi.fn((key: string, value: string) => {
    store.set(key, value);
  });

  (globalThis as { window?: unknown }).window = {
    localStorage: {
      get length() {
        return store.size;
      },
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      getItem: getItemSpy,
      setItem: setItemSpy,
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
    },
    sessionStorage: {
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, fn: (event?: unknown) => void) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (event?: unknown) => void) => {
      winListeners.get(type)?.delete(fn);
    },
  };
  const doc = {
    hidden: false,
    addEventListener: (type: string, fn: (event?: unknown) => void) => {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (event?: unknown) => void) => {
      docListeners.get(type)?.delete(fn);
    },
  };
  (globalThis as { document?: unknown }).document = doc;

  return {
    store,
    getItemSpy,
    setItemSpy,
    dispatchStorage: (event: StorageEventLike) => {
      for (const fn of Array.from(winListeners.get('storage') ?? [])) {
        fn(event);
      }
    },
    dispatchBeforeUnload: () => {
      for (const fn of Array.from(winListeners.get('beforeunload') ?? [])) {
        fn();
      }
    },
    dispatchPageHide: () => {
      for (const fn of Array.from(winListeners.get('pagehide') ?? [])) {
        fn();
      }
    },
    dispatchVisibilityHidden: () => {
      doc.hidden = true;
      for (const fn of Array.from(docListeners.get('visibilitychange') ?? [])) {
        fn();
      }
      doc.hidden = false;
    },
  };
}

function renderHook(h: HookHarness, scopeKey: string, text: string, latest: { current: string }, enabled = true) {
  activeHarness = h;
  h.cursor = 0;
  useDraftPersistence(scopeKey, text, latest, enabled);
  flushEffects(h);
}

describe('shared draft cache sync and unmount flush regressions', () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  let env: TestEnv;
  let harness: HookHarness | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    resetSessionDraftCacheForTest();
    env = installTestBrowserEnv();
  });

  afterEach(() => {
    if (harness) {
      unmountHarness(harness);
      harness = null;
    }
    activeHarness = null;
    resetSessionDraftCacheForTest();
    vi.useRealTimers();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
  });

  function writeFromOtherTab(drafts: Record<string, string>) {
    const oldValue = env.store.get(DRAFTS_KEY) ?? null;
    const newValue = JSON.stringify(drafts);
    env.store.set(DRAFTS_KEY, newValue);
    env.dispatchStorage({ key: DRAFTS_KEY, oldValue, newValue });
  }

  it.each([undefined, 'mine', ''] as const)('preserves newest local draft on scope switch (%s)', (localEdit) => {
    resetComposerDraftScopeForTest();
    try {
      writeSessionDraft('local:a', 'old');
      writeSessionDraft('local:b', 'target');
      let text = 'old';
      const setText = (next: string) => { text = next; };
      syncComposerDraftScope('local:a', text, setText);
      writeFromOtherTab({ 'local:a': 'new from tab B', 'local:b': 'target' });
      if (localEdit !== undefined) {
        text = localEdit;
        syncComposerDraftScope('local:a', text, setText);
      }
      syncComposerDraftScope('local:b', text, setText);
      expect(readSessionDraft('local:a')).toBe(localEdit === undefined ? 'new from tab B' : localEdit);
      expect(text).toBe('target');
    } finally {
      resetComposerDraftScopeForTest();
    }
  });

  it.each(['debounce', 'unmount'] as const)(
    'keeps unsaved input when another tab saves a different session draft (%s flush)',
    (flushPath) => {
      harness = createHookHarness();
      const latest = { current: '' };
      renderHook(harness, 'local:sess-a', '', latest);
      latest.current = 'unsaved input A';
      renderHook(harness, 'local:sess-a', latest.current, latest);

      writeFromOtherTab({ 'local:sess-b': 'draft B' });

      if (flushPath === 'debounce') {
        vi.advanceTimersByTime(180);
      } else {
        unmountHarness(harness);
        harness = null;
      }
      expect(readSessionDraft('local:sess-a')).toBe('unsaved input A');
      expect(readSessionDraft('local:sess-b')).toBe('draft B');
    },
  );

  it('REPRO-1A: paste then clear within 180 ms removes persisted draft and does not resurrect', () => {
    harness = createHookHarness();
    const scopeKey = 'local:sess-repro-1a';
    const latest = { current: '' };

    renderHook(harness, scopeKey, '', latest);

    // Simulate ComposerAuxiliaryBars handleTextareaPaste writing directly to storage
    latest.current = 'accidentally pasted prompt';
    writeSessionDraft(scopeKey, latest.current);
    renderHook(harness, scopeKey, latest.current, latest);
    expect(readSessionDraft(scopeKey)).toBe('accidentally pasted prompt');

    // User clears input 50 ms later (within 180 ms debounce window)
    vi.advanceTimersByTime(50);
    latest.current = '';
    renderHook(harness, scopeKey, '', latest);

    vi.advanceTimersByTime(180);
    expect(readSessionDraft(scopeKey)).toBe('');

    // Also verify unmount before 180 ms flushes the clear immediately
    latest.current = 'second paste';
    writeSessionDraft(scopeKey, latest.current);
    renderHook(harness, scopeKey, latest.current, latest);
    vi.advanceTimersByTime(40);
    latest.current = '';
    renderHook(harness, scopeKey, '', latest);
    vi.advanceTimersByTime(60);
    unmountHarness(harness);
    harness = null;
    expect(readSessionDraft(scopeKey)).toBe('');
  });

  it('REPRO-1B: send clear via clearAcceptedLocalDraft then retype identical text persists', () => {
    harness = createHookHarness();
    const scopeKey = 'local:sess-repro-1b';
    const latest = { current: '' };

    renderHook(harness, scopeKey, '', latest);

    // Type initial prompt and let debounce persist it
    latest.current = 'repeat me';
    renderHook(harness, scopeKey, 'repeat me', latest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(scopeKey)).toBe('repeat me');

    // Server accepts send -> clearAcceptedLocalDraft clears storage directly
    clearAcceptedLocalDraft(scopeKey, 'repeat me', scopeKey, latest);
    expect(latest.current).toBe('');
    expect(readSessionDraft(scopeKey)).toBe('');
    renderHook(harness, scopeKey, '', latest);

    // User retypes the exact same text
    latest.current = 'repeat me';
    renderHook(harness, scopeKey, 'repeat me', latest);
    vi.advanceTimersByTime(180);

    expect(readSessionDraft(scopeKey)).toBe('repeat me');
  });

  it('REPRO-1C: unmount at 100 ms flushes pending dirty draft for both native and remote composers', () => {
    for (const scopeKey of ['local:sess-unmount', 'ah:runner-1::hub-sess-1']) {
      harness = createHookHarness();
      const latest = { current: '' };
      renderHook(harness, scopeKey, '', latest);

      latest.current = `partial draft for ${scopeKey}`;
      renderHook(harness, scopeKey, latest.current, latest);

      // Before 180 ms debounce expires, user switches stage / unmounts composer at 100 ms
      vi.advanceTimersByTime(100);
      expect(readSessionDraft(scopeKey)).toBe('');

      env.setItemSpy.mockClear();
      unmountHarness(harness);
      harness = null;

      expect(env.setItemSpy).toHaveBeenCalledTimes(1);
      expect(readSessionDraft(scopeKey)).toBe(`partial draft for ${scopeKey}`);
    }
  });

  it('performs zero localStorage.setItem calls when unmounting a clean composer', () => {
    const scopeKey = 'ah:runner-1::clean-sess';
    writeSessionDraft(scopeKey, 'already saved');
    env.setItemSpy.mockClear();

    harness = createHookHarness();
    const latest = { current: 'already saved' };
    renderHook(harness, scopeKey, 'already saved', latest);

    unmountHarness(harness);
    harness = null;

    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(scopeKey)).toBe('already saved');
  });

  it('invalidates and syncs the draft mirror on cross-tab storage events without clobbering', () => {
    harness = createHookHarness();
    const scopeKey = 'local:cross-tab';
    const latest = { current: '' };

    renderHook(harness, scopeKey, '', latest);
    latest.current = 'same text';
    renderHook(harness, scopeKey, 'same text', latest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(scopeKey)).toBe('same text');

    // Another tab clears the draft and emits a storage event with newValue
    writeFromOtherTab({});

    // Unrelated storage key must not break sync
    env.dispatchStorage({ key: 'osmat-theme', newValue: 'dark' });

    // Retyping or flushing 'same text' detects the cleared mirror and persists it again
    renderHook(harness, scopeKey, '', latest);
    latest.current = 'same text';
    renderHook(harness, scopeKey, 'same text', latest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(scopeKey)).toBe('same text');

    // Another tab clears all localStorage (key: null)
    env.store.clear();
    env.dispatchStorage({ key: null, newValue: null });
    env.setItemSpy.mockClear();

    // Retyping after full storage clear detects the invalidated mirror and flushes on unmount
    renderHook(harness, scopeKey, 'same text!', latest);
    latest.current = 'same text!';
    unmountHarness(harness);
    harness = null;
    expect(env.setItemSpy).toHaveBeenCalledTimes(1);
    expect(readSessionDraft(scopeKey)).toBe('same text!');
  });

  it('preserves migrated draft and performs zero redundant writes on AgentHub markMigrated handoff', () => {
    harness = createHookHarness();
    const oldScope = 'ah:runner-1::old-hub-session';
    const newScope = 'ah:runner-1::new-hub-session';
    const latest = { current: '' };

    renderHook(harness, oldScope, '', latest);
    latest.current = 'carry over draft';
    renderHook(harness, oldScope, 'carry over draft', latest);

    // Control takeover sequence: flush -> migrateSessionDraft -> markMigrated -> unmount
    writeSessionDraft(oldScope, latest.current);
    expect(migrateSessionDraft(oldScope, newScope)).toBe(true);
    if (!readSessionDraft(oldScope)) {
      latest.current = '';
    }

    env.setItemSpy.mockClear();
    unmountHarness(harness);
    harness = null;

    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(oldScope)).toBe('');
    expect(readSessionDraft(newScope)).toBe('carry over draft');
  });

  it('flushes dirty outgoing scope on scopeKey change and never resurrects welcome drafts cleared in the same batch', () => {
    harness = createHookHarness();
    const latest = { current: '' };

    // 1. Unflushed edit on scope A is flushed when switching to scope B without external write
    renderHook(harness, 'local:scope-a', '', latest);
    latest.current = 'unsaved on A';
    renderHook(harness, 'local:scope-a', 'unsaved on A', latest);
    vi.advanceTimersByTime(100);

    latest.current = '';
    renderHook(harness, 'local:scope-b', '', latest);
    expect(readSessionDraft('local:scope-a')).toBe('unsaved on A');

    // 2. Welcome send clears local:welcome and switches to local:sess-new in the same render batch
    latest.current = 'first prompt';
    renderHook(harness, 'local:welcome', 'first prompt', latest);
    clearAcceptedLocalDraft('local:welcome', 'first prompt', 'local:welcome', latest);
    expect(readSessionDraft('local:welcome')).toBe('');

    env.setItemSpy.mockClear();
    renderHook(harness, 'local:sess-new', '', latest);
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft('local:welcome')).toBe('');
  });

  it('avoids synchronous localStorage reads on keystrokes and keeps a single 180 ms debounced write', () => {
    harness = createHookHarness();
    const scopeKey = 'local:perf-typing';
    const latest = { current: '' };

    renderHook(harness, scopeKey, '', latest);
    env.getItemSpy.mockClear();
    env.setItemSpy.mockClear();

    let text = '';
    for (let i = 0; i < 50; i += 1) {
      text += 'a';
      latest.current = text;
      renderHook(harness, scopeKey, text, latest);
    }

    // Zero synchronous localStorage reads and zero writes during continuous typing
    expect(env.getItemSpy).not.toHaveBeenCalled();
    expect(env.setItemSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(179);
    expect(env.setItemSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(env.setItemSpy).toHaveBeenCalledTimes(1);
    expect(readSessionDraft(scopeKey)).toBe(text);
  });

  it('hard-fences stale mounts after clearPlatformTenantCaches so unmount and delayed debounce never resurrect tenant drafts', () => {
    // 1. Persisted draft + clearPlatformTenantCaches -> same-scope unmount must not write back
    const unmountScope = 'local:tenant-a-unmount';
    harness = createHookHarness();
    const unmountLatest = { current: 'tenant A confidential draft' };
    renderHook(harness, unmountScope, unmountLatest.current, unmountLatest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(unmountScope)).toBe('tenant A confidential draft');

    clearPlatformTenantCaches();
    expect(env.store.has(DRAFTS_KEY)).toBe(false);
    env.setItemSpy.mockClear();

    unmountHarness(harness);
    harness = null;
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(env.store.has(DRAFTS_KEY)).toBe(false);
    expect(readSessionDraft(unmountScope)).toBe('');

    // 2. Pending 180 ms debounce + clearPlatformTenantCaches -> delayed timer & subsequent unmount must not write back
    const debounceScope = 'ah:runner-a::tenant-a-debounce';
    harness = createHookHarness();
    const debounceLatest = { current: '' };
    renderHook(harness, debounceScope, '', debounceLatest);

    debounceLatest.current = 'tenant A unsaved typing';
    renderHook(harness, debounceScope, debounceLatest.current, debounceLatest);
    vi.advanceTimersByTime(60);

    clearPlatformTenantCaches();
    expect(env.store.has(DRAFTS_KEY)).toBe(false);
    env.setItemSpy.mockClear();

    vi.advanceTimersByTime(200);
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(env.store.has(DRAFTS_KEY)).toBe(false);

    unmountHarness(harness);
    harness = null;
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(debounceScope)).toBe('');

    // 3. Newly mounted composer after tenant switch persists normally
    harness = createHookHarness();
    const nextTenantScope = 'local:tenant-b-fresh';
    const nextLatest = { current: '' };
    renderHook(harness, nextTenantScope, '', nextLatest);
    nextLatest.current = 'tenant B fresh draft';
    renderHook(harness, nextTenantScope, nextLatest.current, nextLatest);
    vi.advanceTimersByTime(100);
    unmountHarness(harness);
    harness = null;
    expect(readSessionDraft(nextTenantScope)).toBe('tenant B fresh draft');

    // 4. Composer that stays mounted across workspace switch does not flush old draft
    //    on parent re-render or scope switch, yet resumes persisting new workspace input
    harness = createHookHarness();
    const wsAScope = 'local:welcome';
    const stayedMountedLatest = { current: 'tenant A welcome draft' };
    renderHook(harness, wsAScope, stayedMountedLatest.current, stayedMountedLatest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(wsAScope)).toBe('tenant A welcome draft');

    clearPlatformTenantCaches();
    expect(env.store.has(DRAFTS_KEY)).toBe(false);
    env.setItemSpy.mockClear();

    // Parent re-render with unchanged props (e.g. refreshAccount) must not write back
    renderHook(harness, wsAScope, stayedMountedLatest.current, stayedMountedLatest);
    vi.advanceTimersByTime(200);
    expect(env.setItemSpy).not.toHaveBeenCalled();

    // Switching to a new workspace session must not flush the old tenant draft,
    // and typing in the new session persists normally
    stayedMountedLatest.current = '';
    renderHook(harness, 'local:ws-b-session', '', stayedMountedLatest);
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(wsAScope)).toBe('');

    stayedMountedLatest.current = 'workspace B draft';
    renderHook(harness, 'local:ws-b-session', stayedMountedLatest.current, stayedMountedLatest);
    vi.advanceTimersByTime(100);
    unmountHarness(harness);
    harness = null;
    expect(readSessionDraft('local:ws-b-session')).toBe('workspace B draft');
  });

  it('skips unmount flush after external clear or cross-tab storage clear, yet flushes post-debounce ref edits', () => {
    // 1. External writeSessionDraft(scope, '') (e.g. clearMatchingSessionDraft) before unmount must not resurrect
    const externalScope = 'ah:runner-1::ext-clear';
    harness = createHookHarness();
    const extLatest = { current: 'queued message' };
    renderHook(harness, externalScope, extLatest.current, extLatest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(externalScope)).toBe('queued message');

    writeSessionDraft(externalScope, '');
    env.setItemSpy.mockClear();

    unmountHarness(harness);
    harness = null;
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(externalScope)).toBe('');

    // 2. Cross-tab storage clear before unmount must not resurrect
    const storageScope = 'local:cross-tab-unmount';
    harness = createHookHarness();
    const tabLatest = { current: 'cleared in tab B' };
    renderHook(harness, storageScope, tabLatest.current, tabLatest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(storageScope)).toBe('cleared in tab B');

    env.store.delete(DRAFTS_KEY);
    env.dispatchStorage({ key: DRAFTS_KEY, newValue: null });
    env.setItemSpy.mockClear();

    unmountHarness(harness);
    harness = null;
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(storageScope)).toBe('');

    // 3. After flushScope writes on debounce, revision is refreshed so subsequent dirty ref updates still flush on unmount
    const postFlushScope = 'local:post-flush-unmount';
    harness = createHookHarness();
    const postFlushLatest = { current: 'first chunk' };
    renderHook(harness, postFlushScope, postFlushLatest.current, postFlushLatest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(postFlushScope)).toBe('first chunk');

    postFlushLatest.current = 'first chunk + tail';
    unmountHarness(harness);
    harness = null;
    expect(readSessionDraft(postFlushScope)).toBe('first chunk + tail');
  });

  it('skips non-unmount flushes (pagehide, visibilitychange, pre-release, in-flight debounce) after external clear unless new input arrives', () => {
    // 1. Saved draft A (no debounce) -> external clear -> pagehide / visibilitychange / pre-release / unrelated re-render must not resurrect A
    const cleanScope = 'local:ext-clear-non-unmount';
    writeSessionDraft(cleanScope, 'saved draft A');
    harness = createHookHarness();
    const cleanLatest = { current: 'saved draft A' };
    renderHook(harness, cleanScope, 'saved draft A', cleanLatest);

    writeSessionDraft(cleanScope, '');
    env.setItemSpy.mockClear();

    env.dispatchPageHide();
    env.dispatchVisibilityHidden();
    flushPreReleaseSync();
    // Unrelated parent re-render with unchanged text must not re-arm stale text
    renderHook(harness, cleanScope, 'saved draft A', cleanLatest);
    env.dispatchPageHide();
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(cleanScope)).toBe('');

    // Genuine new local edit (React state update) after external clear MUST persist on pagehide / visibilitychange / pre-release
    cleanLatest.current = 'fresh input B';
    renderHook(harness, cleanScope, 'fresh input B', cleanLatest);
    env.dispatchPageHide();
    expect(readSessionDraft(cleanScope)).toBe('fresh input B');

    // Cross-tab clear -> visibilitychange & pre-release skip stale B, then synchronous ref edit before re-render persists
    writeFromOtherTab({});
    env.setItemSpy.mockClear();

    env.dispatchVisibilityHidden();
    flushPreReleaseSync();
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(cleanScope)).toBe('');

    cleanLatest.current = 'fresh input C';
    flushPreReleaseSync();
    expect(readSessionDraft(cleanScope)).toBe('fresh input C');

    // Another external clear after ref flush must not resurrect C on visibilitychange
    writeSessionDraft(cleanScope, '');
    env.setItemSpy.mockClear();
    env.dispatchVisibilityHidden();
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(cleanScope)).toBe('');

    unmountHarness(harness);
    harness = null;

    // 2. In-flight 180 ms debounce -> external clear -> debounce expiry must not resurrect, but new typing persists
    const debounceScope = 'ah:runner-1::ext-clear-debounce';
    harness = createHookHarness();
    const debounceLatest = { current: '' };
    renderHook(harness, debounceScope, '', debounceLatest);

    debounceLatest.current = 'in-flight typing';
    renderHook(harness, debounceScope, 'in-flight typing', debounceLatest);
    vi.advanceTimersByTime(60);

    writeSessionDraft(debounceScope, '');
    env.setItemSpy.mockClear();

    vi.advanceTimersByTime(180);
    expect(env.setItemSpy).not.toHaveBeenCalled();
    expect(readSessionDraft(debounceScope)).toBe('');

    // New input after in-flight debounce was suppressed still saves via debounce and visibilitychange
    debounceLatest.current = 'typed after clear';
    renderHook(harness, debounceScope, 'typed after clear', debounceLatest);
    env.dispatchVisibilityHidden();
    expect(readSessionDraft(debounceScope)).toBe('typed after clear');

    unmountHarness(harness);
    harness = null;
  });

  it('does not poison persistedDraftMirror on QuotaExceededError and retries flush once space returns', () => {
    const scope = 'ah:runner-1::quota-recovery';
    harness = createHookHarness();
    const latest = { current: '' };
    renderHook(harness, scope, '', latest);

    let quotaFull = true;
    env.setItemSpy.mockImplementation((key: string, value: string) => {
      if (quotaFull) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      env.store.set(key, value);
    });

    latest.current = 'draft under quota pressure';
    renderHook(harness, scope, 'draft under quota pressure', latest);
    vi.advanceTimersByTime(180);
    expect(readSessionDraft(scope)).toBe('');

    // Free space and flush again without needing a new keystroke: mirror must not be poisoned
    quotaFull = false;
    env.dispatchPageHide();
    expect(readSessionDraft(scope)).toBe('draft under quota pressure');

    // migrateSessionDraft under quota failure returns false and preserves source draft in storage
    quotaFull = true;
    const moved = migrateSessionDraft(scope, 'ah:runner-1::quota-target');
    expect(moved).toBe(false);
    expect(readSessionDraft(scope)).toBe('draft under quota pressure');
    expect(readSessionDraft('ah:runner-1::quota-target')).toBe('');

    quotaFull = false;
    expect(migrateSessionDraft(scope, 'ah:runner-1::quota-target')).toBe(true);
    expect(readSessionDraft('ah:runner-1::quota-target')).toBe('draft under quota pressure');

    unmountHarness(harness);
    harness = null;
  });

  it('flushes pending edits on beforeunload and unregisters listener on unmount', () => {
    const scope = 'ah:runner-1::beforeunload-flush';
    harness = createHookHarness();
    const latest = { current: '' };
    renderHook(harness, scope, '', latest);

    latest.current = 'unsaved before tab close';
    renderHook(harness, scope, 'unsaved before tab close', latest);
    vi.advanceTimersByTime(50);
    expect(readSessionDraft(scope)).toBe('');

    env.dispatchBeforeUnload();
    expect(readSessionDraft(scope)).toBe('unsaved before tab close');

    unmountHarness(harness);
    harness = null;

    // Listener must be cleaned up after unmount
    writeSessionDraft(scope, '');
    env.setItemSpy.mockClear();
    latest.current = 'after unmount';
    env.dispatchBeforeUnload();
    expect(env.setItemSpy).not.toHaveBeenCalled();
  });
});

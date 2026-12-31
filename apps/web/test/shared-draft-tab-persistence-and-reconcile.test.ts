/**
 * Regression tests for per-tab shared draft ID persistence in sessionStorage,
 * markStorageKeyDirty/flushClear ownership refresh, and isOtherTabDirty reconciliation guards.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDraftStorageKey,
  getOrCreateDraftTabId,
  hashDraftText,
  readDraftSyncState,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/lib/sharedDraftStorage';
import {
  createSharedDraftSync,
  markSharedDraftDirty,
  resetDraftEndpointCapabilities,
} from '../src/state/useSharedDraft';
import { remoteQueuePath } from '../src/state/useRemotePromptQueue';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

function createMemoryStorage(initial = new Map<string, string>()) {
  const map = initial;
  return {
    map,
    storage: {
      get length() { return map.size; },
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
      clear: () => { map.clear(); },
    },
  };
}

function installBrowserEnv(opts?: {
  localMap?: Map<string, string>;
  sessionMap?: Map<string, string>;
  throwOnSessionStorage?: boolean;
  noopSessionStorage?: boolean;
}) {
  const local = createMemoryStorage(opts?.localMap);
  const session = createMemoryStorage(opts?.sessionMap);
  const win: Record<string, unknown> = {
    localStorage: local.storage,
    location: new URL('http://localhost/'),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  if (opts?.throwOnSessionStorage) {
    Object.defineProperty(win, 'sessionStorage', {
      configurable: true,
      get() { throw new Error('SecurityError: sessionStorage unavailable'); },
    });
  } else if (opts?.noopSessionStorage) {
    win.sessionStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
    };
  } else {
    win.sessionStorage = session.storage;
  }
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  return { localStore: local.map, sessionStore: session.map };
}

function createDraftServer(initial: SharedDraftSnapshot) {
  let current: SharedDraftSnapshot = { ...initial };
  const saves: Array<{ text: string; revision: number; keepalive?: boolean }> = [];
  const reads: number[] = [];
  const requestFn = async (_path: string, body: object, keepalive?: boolean): Promise<SharedDraftSnapshot> => {
    const req = body as { action: string; text?: string; revision?: number };
    if (req.action === 'draft') {
      reads.push(current.revision);
      return { ...current };
    }
    saves.push({ text: req.text ?? '', revision: req.revision ?? 0, keepalive });
    if (req.revision !== current.revision) {
      throw Object.assign(new Error('draft_conflict'), {
        status: 409,
        code: 'draft_conflict',
        payload: { ...current },
      });
    }
    current = { revision: current.revision + 1, text: req.text ?? '' };
    return { ...current };
  };
  return {
    requestFn,
    saves,
    reads,
    getSnapshot: () => ({ ...current }),
    setSnapshot: (next: SharedDraftSnapshot) => { current = { ...next }; },
  };
}

afterEach(() => {
  resetDraftEndpointCapabilities();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('getOrCreateDraftTabId persistence and fallback', () => {
  it('persists a stable per-tab ID in sessionStorage and isolates distinct tabs', () => {
    const { sessionStore: tabA } = installBrowserEnv();
    const idA1 = getOrCreateDraftTabId();
    const idA2 = getOrCreateDraftTabId();
    expect(idA1).toMatch(/^tab_/);
    expect(idA2).toBe(idA1);
    expect(tabA.get('osmat.draft-tab-id')).toBe(idA1);

    const { sessionStore: tabB } = installBrowserEnv();
    const idB = getOrCreateDraftTabId();
    expect(idB).toMatch(/^tab_/);
    expect(idB).not.toBe(idA1);
    expect(tabB.get('osmat.draft-tab-id')).toBe(idB);
  });

  it('falls back to a stable module-scoped ID when window or sessionStorage is unavailable or throws', () => {
    installBrowserEnv({ throwOnSessionStorage: true });
    const id1 = getOrCreateDraftTabId();
    const id2 = getOrCreateDraftTabId();
    expect(id1).toMatch(/^tab_/);
    expect(id2).toBe(id1);

    installBrowserEnv({ noopSessionStorage: true });
    expect(getOrCreateDraftTabId()).toBe(id1);

    vi.stubGlobal('window', undefined);
    expect(getOrCreateDraftTabId()).toBe(id1);
  });
});

describe('Same-tab remount, reload, and fallback recovery', () => {
  it('restores the server draft instead of publishing a clear when local text was evicted', async () => {
    vi.useFakeTimers();
    installBrowserEnv();
    const path = '/sessions/pc/evicted/queue';
    const storageKey = buildDraftStorageKey(path);
    const server = createDraftServer({ revision: 5, text: 'saved' });
    let text = 'saved';
    const mount = () => createSharedDraftSync({
      path, storageKey, endpoint: 'https://gw.example.org',
      getText: () => text, setText: next => { text = next; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    const first = mount();
    first.start();
    await vi.advanceTimersByTimeAsync(0);
    text = 'pending';
    first.notifyLocalChange(false);
    writeSessionDraft('ah:example', text);
    first.stop();
    for (let i = 0; i < 36; i++) writeSessionDraft('local:' + i, 'note');
    text = readSessionDraft('ah:example');
    expect(text).toBe('');
    expect(readDraftSyncState(storageKey)?.dirty).toBe(true);
    const second = mount();
    second.start();
    await vi.advanceTimersByTimeAsync(0);
    second.stop();
    expect(server.saves).toEqual([]);
    expect(text).toBe('saved');
    expect(readDraftSyncState(storageKey)).toEqual({ revision: 5, dirty: false });
  });

  it('reclaims dirty ownership and pushes unsynced edit on same-tab session-switch remount within 650ms (N=20)', async () => {
    let lostEdits = 0;
    let crossScopeLeakage = 0;
    for (let i = 0; i < 20; i += 1) {
      vi.useFakeTimers();
      resetDraftEndpointCapabilities();
      const { localStore } = installBrowserEnv();
      const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
      const pathA = `/sessions/pc/switch-${i}/queue`;
      const pathB = `/sessions/pc/other-${i}/queue`;
      const storageKeyA = buildDraftStorageKey(pathA, scope);
      const storageKeyB = buildDraftStorageKey(pathB, scope);
      localStore.set(storageKeyA, JSON.stringify({ revision: 1, dirty: false }));
      localStore.set(storageKeyB, JSON.stringify({ revision: 1, dirty: false }));

      const server = createDraftServer({ revision: 1, text: 'server-v1' });
      let text = 'server-v1';
      let stalePulls = 0;
      const setText = (next: string) => {
        if (next === 'server-v1') stalePulls += 1;
        text = next;
      };

      const mount1 = createSharedDraftSync({
        path: pathA, storageKey: storageKeyA, endpoint: scope.endpoint,
        getText: () => text, setText,
        onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
      });
      mount1.start();
      await vi.advanceTimersByTimeAsync(0);

      // Edit inside 650ms debounce window, then switch away (unmount) before debounce flushes
      text = `unsynced-edit-${i}`;
      mount1.notifyLocalChange(false);
      await vi.advanceTimersByTimeAsync(200);
      mount1.stop();
      expect(server.saves).toHaveLength(0);

      // Return to Session A in same tab -> mount2 must reuse sessionStorage tabId and push once
      const mount2 = createSharedDraftSync({
        path: pathA, storageKey: storageKeyA, endpoint: scope.endpoint,
        getText: () => text, setText,
        onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
      });
      mount2.start();
      await vi.advanceTimersByTimeAsync(0);

      if (text !== `unsynced-edit-${i}` || stalePulls > 0) lostEdits += 1;
      if (readDraftSyncState(storageKeyB)?.dirty) crossScopeLeakage += 1;
      expect(server.saves).toEqual([{ text: `unsynced-edit-${i}`, revision: 1, keepalive: undefined }]);
      expect(server.getSnapshot()).toEqual({ revision: 2, text: `unsynced-edit-${i}` });
      expect(readDraftSyncState(storageKeyA)).toEqual({ revision: 2, dirty: false });

      mount2.stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    expect(lostEdits).toBe(0);
    expect(crossScopeLeakage).toBe(0);
  });

  it('recovers unsynced edits across page reload with persisted sessionStorage (push or conflict)', async () => {
    vi.useFakeTimers();
    const sharedLocal = new Map<string, string>();
    const sharedSession = new Map<string, string>();
    installBrowserEnv({ localMap: sharedLocal, sessionMap: sharedSession });

    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/reload-push/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    sharedLocal.set(storageKey, JSON.stringify({ revision: 2, dirty: false }));

    const server = createDraftServer({ revision: 2, text: 'old server draft' });
    let text = 'old server draft';
    const beforeReload = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint,
      getText: () => text, setText: (v) => { text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    beforeReload.start();
    await vi.advanceTimersByTimeAsync(0);

    text = 'unsynced important draft';
    beforeReload.notifyLocalChange(false);
    beforeReload.stop();

    // Simulate reload: fresh window objects backed by the same localStorage & sessionStorage maps
    installBrowserEnv({ localMap: sharedLocal, sessionMap: sharedSession });
    let setTextCalled = false;
    const afterReload = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint,
      getText: () => text, setText: (v) => { setTextCalled = true; text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    afterReload.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(setTextCalled).toBe(false);
    expect(text).toBe('unsynced important draft');
    expect(server.saves).toEqual([{ text: 'unsynced important draft', revision: 2, keepalive: undefined }]);
    expect(server.getSnapshot()).toEqual({ revision: 3, text: 'unsynced important draft' });
    afterReload.stop();

    // Reload when server advanced concurrently -> surfaces conflict without overwriting local text
    text = 'offline edit before conflict';
    const preConflict = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint,
      getText: () => text, setText: (v) => { text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    preConflict.notifyLocalChange(false);
    preConflict.stop();

    server.setSnapshot({ revision: 4, text: 'remote concurrent edit' });
    let conflict: SharedDraftSnapshot | null = null;
    let status: SharedDraftStatus = 'idle';
    const afterConflictReload = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint,
      getText: () => text, setText: (v) => { text = v; },
      onConflict: (c) => { conflict = c; }, onStatus: (s) => { status = s; }, requestFn: server.requestFn,
    });
    afterConflictReload.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(text).toBe('offline edit before conflict');
    expect(conflict).toEqual({ revision: 4, text: 'remote concurrent edit' });
    expect(status).toBe('conflict');
    afterConflictReload.stop();
  });

  it('preserves unsynced edits across remount when sessionStorage throws', async () => {
    vi.useFakeTimers();
    const { localStore } = installBrowserEnv({ throwOnSessionStorage: true });
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/no-session-storage/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    localStore.set(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    const server = createDraftServer({ revision: 1, text: 'server-v1' });
    let text = 'server-v1';
    const mount1 = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint,
      getText: () => text, setText: (v) => { text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    mount1.start();
    await vi.advanceTimersByTimeAsync(0);

    text = 'fallback-tab-edit';
    mount1.notifyLocalChange(false);
    mount1.stop();

    const mount2 = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint,
      getText: () => text, setText: (v) => { text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    mount2.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(text).toBe('fallback-tab-edit');
    expect(server.saves).toEqual([{ text: 'fallback-tab-edit', revision: 1, keepalive: undefined }]);
    expect(server.getSnapshot()).toEqual({ revision: 2, text: 'fallback-tab-edit' });
    mount2.stop();
  });
});

describe('markSharedDraftDirty and flushClear refresh already-dirty ownership', () => {
  it('strips stale foreign ownerTabId/textHash when markSharedDraftDirty is called on an already-dirty entry', async () => {
    vi.useFakeTimers();
    const { localStore } = installBrowserEnv();
    const session = { runnerId: 'pc', hubSessionId: 'hub-already-dirty' };
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = remoteQueuePath(session);
    const storageKey = buildDraftStorageKey(path, scope);
    localStore.set(storageKey, JSON.stringify({
      revision: 3,
      dirty: true,
      ownerTabId: 'stale-foreign-tab',
      textHash: hashDraftText('old draft'),
    }));

    markSharedDraftDirty(session, scope, true);
    expect(JSON.parse(localStore.get(storageKey)!)).toEqual({ revision: 3, dirty: true });

    const server = createDraftServer({ revision: 3, text: 'old server draft' });
    let text = '';
    const eng = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'current-tab',
      getText: () => text, setText: (v) => { text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    eng.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(text).toBe('');
    expect(server.saves).toEqual([{ text: '', revision: 3, keepalive: true }]);
    expect(server.getSnapshot()).toEqual({ revision: 4, text: '' });
    eng.stop();
  });

  it('updates ownerTabId and textHash on flushClear even when localDirty is already true', async () => {
    vi.useFakeTimers();
    const { localStore } = installBrowserEnv();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/flush-clear-dirty/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    localStore.set(storageKey, JSON.stringify({ revision: 2, dirty: false }));

    const server = createDraftServer({ revision: 2, text: 'old server draft' });
    let text = 'old server draft';
    const eng = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-submit',
      getText: () => text, setText: (v) => { text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    eng.start();
    await vi.advanceTimersByTimeAsync(0);

    // User types (localDirty becomes true), then submits and clears before debounce fires
    text = 'draft before submit';
    eng.notifyLocalChange(false);
    expect(readDraftSyncState(storageKey)).toEqual({
      revision: 2,
      dirty: true,
      ownerTabId: 'tab-submit',
      textHash: hashDraftText('draft before submit'),
    });

    text = '';
    eng.flushClear();
    expect(readDraftSyncState(storageKey)).toEqual({
      revision: 2,
      dirty: true,
      ownerTabId: 'tab-submit',
      textHash: hashDraftText(''),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(server.saves).toEqual([{ text: '', revision: 2, keepalive: true }]);
    expect(server.getSnapshot()).toEqual({ revision: 3, text: '' });
    eng.stop();
  });
});

describe('isOtherTabDirty reconciliation guard and multi-tab isolation', () => {
  it('skips pulling when another tab owns dirty state at the same revision and text differs', async () => {
    vi.useFakeTimers();
    const { localStore } = installBrowserEnv();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/other-tab-same-rev/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    const dirtyEntry = {
      revision: 1,
      dirty: true,
      ownerTabId: 'tab-owner',
      textHash: hashDraftText('unsynced local draft'),
    };
    localStore.set(storageKey, JSON.stringify(dirtyEntry));

    const server = createDraftServer({ revision: 1, text: 'server-v1' });
    let text = 'unsynced local draft';
    const setText = vi.fn((v: string) => { text = v; });
    const onConflict = vi.fn();
    let status: SharedDraftStatus = 'idle';

    const eng = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-other',
      getText: () => text, setText,
      onConflict, onStatus: (s) => { status = s; }, requestFn: server.requestFn,
    });
    eng.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(setText).not.toHaveBeenCalled();
    expect(onConflict).not.toHaveBeenCalled();
    expect(server.saves).toHaveLength(0);
    expect(text).toBe('unsynced local draft');
    expect(status).toBe('idle');
    expect(readDraftSyncState(storageKey)).toEqual(dirtyEntry);
    eng.stop();
  });

  it('surfaces conflict when another tab owns dirty state, textHash matches local text, and remote revision advanced', async () => {
    vi.useFakeTimers();
    const { localStore } = installBrowserEnv();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/other-tab-advanced-rev/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    localStore.set(storageKey, JSON.stringify({
      revision: 1,
      dirty: true,
      ownerTabId: 'tab-owner',
      textHash: hashDraftText('unsynced local draft'),
    }));

    const server = createDraftServer({ revision: 2, text: 'server-v2' });
    let text = 'unsynced local draft';
    const setText = vi.fn((v: string) => { text = v; });
    let conflict: SharedDraftSnapshot | null = null;
    let status: SharedDraftStatus = 'idle';

    const eng = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-other',
      getText: () => text, setText,
      onConflict: (c) => { conflict = c; }, onStatus: (s) => { status = s; }, requestFn: server.requestFn,
    });
    eng.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(setText).not.toHaveBeenCalled();
    expect(text).toBe('unsynced local draft');
    expect(conflict).toEqual({ revision: 2, text: 'server-v2' });
    expect(status).toBe('conflict');
    eng.stop();
  });

  it('preserves clean multi-tab isolation and pulls after owner tab saves', async () => {
    vi.useFakeTimers();
    const { localStore } = installBrowserEnv();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/multi-tab-clean/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    localStore.set(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    const server = createDraftServer({ revision: 1, text: 'initial' });
    let textA = 'initial';
    let textB = 'initial';

    const engA = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-a',
      getText: () => textA, setText: (v) => { textA = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    const engB = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-b',
      getText: () => textB, setText: (v) => { textB = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn: server.requestFn,
    });
    engA.start();
    engB.start();
    await vi.advanceTimersByTimeAsync(0);

    // Tab A edits; Tab B reconciles during Tab A's debounce -> no stale push, Tab A's dirty record stays intact
    textA = 'tab-a-draft';
    engA.notifyLocalChange(false);
    await engB.reconcile();
    expect(server.saves).toHaveLength(0);
    expect(textB).toBe('initial');

    // Tab A debounce flushes -> server advances to rev 2, dirty becomes false
    await vi.advanceTimersByTimeAsync(650);
    expect(server.saves).toEqual([{ text: 'tab-a-draft', revision: 1, keepalive: undefined }]);
    expect(readDraftSyncState(storageKey)).toEqual({ revision: 2, dirty: false });

    // Tab B reconciles -> cleanly pulls rev 2
    await engB.reconcile();
    expect(textB).toBe('tab-a-draft');

    engA.stop();
    engB.stop();
  });
});

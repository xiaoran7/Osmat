/**
 * Regression tests for queuing a pending `allowHidden` clear flush in `createSharedDraftSync`
 * when `flushClear()` overlaps an in-flight `save_draft` or `draft` poll.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDraftStorageKey,
  createSharedDraftSync,
  resetDraftEndpointCapabilities,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';

type RecordedCall = {
  path: string;
  body: { action: string; text?: string; revision?: number };
  keepalive?: boolean;
};

function stubBrowserGlobals() {
  const store = new Map<string, string>();
  const windowListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();
  const storage = {
    get length() { return store.size; },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const doc = {
    hidden: false,
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      docListeners.get(type)?.delete(fn);
    }),
  };
  const win = {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      windowListeners.get(type)?.delete(fn);
    }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);

  const dispatchWindowEvent = (type: string) => {
    for (const fn of windowListeners.get(type) ?? []) {
      fn({ type } as Event);
    }
  };

  return { store, doc, dispatchWindowEvent };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SCOPE = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };

describe('createSharedDraftSync pending allowHidden clear flush', () => {
  beforeEach(() => {
    resetDraftEndpointCapabilities();
    vi.useFakeTimers();
  });

  afterEach(() => {
    resetDraftEndpointCapabilities();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('flushes a keepalive empty save_draft immediately when flushClear overlaps an in-flight save_draft and the page hides', async () => {
    const { store, doc } = stubBrowserGlobals();
    const path = '/sessions/pc/hub-clear-during-save/queue';
    const storageKey = buildDraftStorageKey(path, SCOPE);
    const calls: RecordedCall[] = [];
    const firstSave = createDeferred<SharedDraftSnapshot>();

    let serverDraft: SharedDraftSnapshot = { revision: 0, text: '' };
    let text = '';
    let status: SharedDraftStatus = 'idle';
    let conflict: SharedDraftSnapshot | null = null;

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint: SCOPE.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: (c) => { conflict = c; },
      onStatus: (s) => { status = s; },
      requestFn: async (reqPath, body, keepalive) => {
        const req = body as RecordedCall['body'];
        calls.push({ path: reqPath, body: req, keepalive });
        if (req.action === 'draft') return { ...serverDraft };
        if (req.text === 'hello world') {
          return firstSave.promise;
        }
        serverDraft = { revision: (req.revision ?? 0) + 1, text: req.text ?? '' };
        return { ...serverDraft };
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ action: 'draft' });

    // User types a prompt and debounce triggers save_draft('hello world', rev=0)
    text = 'hello world';
    engine.notifyLocalChange(false);
    await vi.advanceTimersByTimeAsync(650);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      path,
      body: { action: 'save_draft', text: 'hello world', revision: 0 },
      keepalive: undefined,
    });

    // While save_draft is still in flight, user sends the prompt (clearing local draft)
    // and immediately switches tabs (document.hidden = true).
    text = '';
    engine.flushClear();
    doc.hidden = true;

    // First save_draft settles with revision: 1
    serverDraft = { revision: 1, text: 'hello world' };
    firstSave.resolve({ ...serverDraft });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Pending clear must flush immediately without waiting for the 650 ms debounce, even while hidden
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      path,
      body: { action: 'save_draft', text: '', revision: 1 },
      keepalive: true,
    });
    expect(serverDraft).toEqual({ revision: 2, text: '' });
    expect(conflict).toBeNull();
    expect(status).toBe('synced');
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 2, dirty: false });

    // Advancing timers does not trigger any duplicate save_draft
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(3);
    engine.stop();
  });

  it('flushes a keepalive empty save_draft immediately when flushClear overlaps an in-flight draft poll while hidden', async () => {
    const { store, doc } = stubBrowserGlobals();
    const path = '/sessions/pc/hub-clear-during-poll/queue';
    const storageKey = buildDraftStorageKey(path, SCOPE);
    const calls: RecordedCall[] = [];
    const secondPoll = createDeferred<SharedDraftSnapshot>();

    let serverDraft: SharedDraftSnapshot = { revision: 3, text: 'existing prompt' };
    let text = 'existing prompt';
    let pollCount = 0;

    store.set(storageKey, JSON.stringify({ revision: 3, dirty: false }));

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint: SCOPE.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn: async (reqPath, body, keepalive) => {
        const req = body as RecordedCall['body'];
        calls.push({ path: reqPath, body: req, keepalive });
        if (req.action === 'draft') {
          pollCount += 1;
          if (pollCount === 2) return secondPoll.promise;
          return { ...serverDraft };
        }
        serverDraft = { revision: (req.revision ?? 0) + 1, text: req.text ?? '' };
        return { ...serverDraft };
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);

    // Trigger 20-second background poll
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({ action: 'draft' });

    // User manually clears draft while poll is in flight, then hides the tab
    text = '';
    engine.flushClear();
    doc.hidden = true;

    // Poll settles with revision: 3
    secondPoll.resolve({ ...serverDraft });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      path,
      body: { action: 'save_draft', text: '', revision: 3 },
      keepalive: true,
    });
    expect(serverDraft).toEqual({ revision: 4, text: '' });
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 4, dirty: false });
    engine.stop();
  });

  it('cancels pendingClearFlush when user types new non-empty text before the in-flight request settles', async () => {
    const { store } = stubBrowserGlobals();
    const path = '/sessions/pc/hub-clear-then-type/queue';
    const storageKey = buildDraftStorageKey(path, SCOPE);
    const calls: RecordedCall[] = [];
    const firstSave = createDeferred<SharedDraftSnapshot>();

    let serverDraft: SharedDraftSnapshot = { revision: 0, text: '' };
    let text = '';

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint: SCOPE.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn: async (reqPath, body, keepalive) => {
        const req = body as RecordedCall['body'];
        calls.push({ path: reqPath, body: req, keepalive });
        if (req.action === 'draft') return { ...serverDraft };
        if (req.text === 'first draft') return firstSave.promise;
        serverDraft = { revision: (req.revision ?? 0) + 1, text: req.text ?? '' };
        return { ...serverDraft };
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);

    text = 'first draft';
    engine.notifyLocalChange(false);
    await vi.advanceTimersByTimeAsync(650);
    expect(calls).toHaveLength(2);

    // Clear while first save is in flight, then immediately type a new prompt before it settles
    text = '';
    engine.flushClear();
    text = 'second draft';
    engine.notifyLocalChange(false);

    serverDraft = { revision: 1, text: 'first draft' };
    firstSave.resolve({ ...serverDraft });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Must NOT flush an empty clear immediately; should wait for the normal 650 ms debounce
    expect(calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(650);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({
      path,
      body: { action: 'save_draft', text: 'second draft', revision: 1 },
      keepalive: undefined,
    });
    expect(serverDraft).toEqual({ revision: 2, text: 'second draft' });
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 2, dirty: false });
    engine.stop();
  });

  it('sends zero duplicate clears on pagehide during an in-flight empty save_draft or after an empty draft is synced', async () => {
    const { store, dispatchWindowEvent } = stubBrowserGlobals();
    const path = '/sessions/pc/hub-pagehide-no-dup/queue';
    const storageKey = buildDraftStorageKey(path, SCOPE);
    const calls: RecordedCall[] = [];
    const clearSave = createDeferred<SharedDraftSnapshot>();

    let serverDraft: SharedDraftSnapshot = { revision: 1, text: 'draft to send' };
    let text = 'draft to send';
    store.set(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint: SCOPE.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn: async (reqPath, body, keepalive) => {
        const req = body as RecordedCall['body'];
        calls.push({ path: reqPath, body: req, keepalive });
        if (req.action === 'draft') return { ...serverDraft };
        return clearSave.promise;
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);

    // Clear draft -> immediately starts save_draft('', rev=1, keepalive=true)
    text = '';
    engine.flushClear();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      path,
      body: { action: 'save_draft', text: '', revision: 1 },
      keepalive: true,
    });

    // pagehide fires while the empty save_draft is already in flight
    dispatchWindowEvent('pagehide');

    // Empty save_draft succeeds
    serverDraft = { revision: 2, text: '' };
    clearSave.resolve({ ...serverDraft });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Must not issue a duplicate save_draft or draft poll
    expect(calls).toHaveLength(2);

    // Subsequent pagehide after empty draft is already synced must also be a no-op
    dispatchWindowEvent('pagehide');
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    engine.stop();
  });

  it('clears pendingClearFlush with zero retry loops on stop, unsupported, and conflict outcomes', async () => {
    // 1. stop()
    {
      const { doc } = stubBrowserGlobals();
      const path = '/sessions/pc/hub-clear-stop/queue';
      const storageKey = buildDraftStorageKey(path, SCOPE);
      const calls: RecordedCall[] = [];
      const deferred = createDeferred<SharedDraftSnapshot>();
      let text = 'abc';
      const engine = createSharedDraftSync({
        path,
        storageKey,
        endpoint: SCOPE.endpoint,
        getText: () => text,
        setText: (v) => { text = v; },
        onConflict: vi.fn(),
        onStatus: vi.fn(),
        requestFn: async (reqPath, body, keepalive) => {
          calls.push({ path: reqPath, body: body as RecordedCall['body'], keepalive });
          return deferred.promise;
        },
      });
      engine.start();
      text = '';
      engine.flushClear();
      doc.hidden = true;
      engine.stop();
      deferred.resolve({ revision: 1, text: 'abc' });
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(1);
    }

    // 2. unsupported (404/405/501)
    {
      resetDraftEndpointCapabilities();
      const { doc } = stubBrowserGlobals();
      const path = '/sessions/pc/hub-clear-unsupported/queue';
      const storageKey = buildDraftStorageKey(path, SCOPE);
      const calls: RecordedCall[] = [];
      const deferred = createDeferred<SharedDraftSnapshot>();
      let text = 'abc';
      let lastStatus: SharedDraftStatus = 'idle';
      const engine = createSharedDraftSync({
        path,
        storageKey,
        endpoint: SCOPE.endpoint,
        getText: () => text,
        setText: (v) => { text = v; },
        onConflict: vi.fn(),
        onStatus: (s) => { lastStatus = s; },
        requestFn: async (reqPath, body, keepalive) => {
          calls.push({ path: reqPath, body: body as RecordedCall['body'], keepalive });
          return deferred.promise;
        },
      });
      engine.start();
      text = '';
      engine.flushClear();
      doc.hidden = true;
      deferred.reject(Object.assign(new Error('not_implemented'), { status: 501, code: 'not_implemented' }));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(lastStatus).toBe('unsupported');
      expect(calls).toHaveLength(1);
      engine.stop();
    }

    // 3. conflict (409 with diverging remote text) + resolveUseRemote / resolveKeepLocal
    {
      resetDraftEndpointCapabilities();
      const { doc } = stubBrowserGlobals();
      const path = '/sessions/pc/hub-clear-conflict/queue';
      const storageKey = buildDraftStorageKey(path, SCOPE);
      const calls: RecordedCall[] = [];
      const deferred = createDeferred<SharedDraftSnapshot>();
      let text = 'local v1';
      let lastStatus: SharedDraftStatus = 'idle';
      let lastConflict: SharedDraftSnapshot | null = null;
      const engine = createSharedDraftSync({
        path,
        storageKey,
        endpoint: SCOPE.endpoint,
        getText: () => text,
        setText: (v) => { text = v; },
        onConflict: (c) => { lastConflict = c; },
        onStatus: (s) => { lastStatus = s; },
        requestFn: async (reqPath, body, keepalive) => {
          const req = body as RecordedCall['body'];
          calls.push({ path: reqPath, body: req, keepalive });
          if (calls.length === 1) return deferred.promise;
          return { revision: (req.revision ?? 0) + 1, text: req.text ?? '' };
        },
      });
      engine.start();
      text = 'local v1';
      engine.notifyLocalChange(false);
      // Wait for initial draft poll? No, calls[0] is the initial draft poll; resolve it as 409 conflict
      text = '';
      engine.flushClear();
      doc.hidden = true;
      deferred.reject(
        Object.assign(new Error('draft_conflict'), {
          status: 409,
          code: 'draft_conflict',
          payload: { revision: 4, text: 'from other device' },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(lastStatus).toBe('conflict');
      expect(lastConflict).toEqual({ revision: 4, text: 'from other device' });
      expect(calls).toHaveLength(1);

      // Resolving conflict by using remote does not replay a stale pendingClearFlush
      engine.resolveUseRemote({ revision: 4, text: 'from other device' });
      expect(text).toBe('from other device');
      await Promise.resolve();
      expect(calls).toHaveLength(1);
      engine.stop();
    }

    // 4. conflict + resolveKeepLocal clears pendingClearFlush and uses normal debounce
    {
      resetDraftEndpointCapabilities();
      const { doc } = stubBrowserGlobals();
      const path = '/sessions/pc/hub-clear-conflict-keep-local/queue';
      const storageKey = buildDraftStorageKey(path, SCOPE);
      const calls: RecordedCall[] = [];
      const deferred = createDeferred<SharedDraftSnapshot>();
      let text = 'local v1';
      let lastStatus: SharedDraftStatus = 'idle';
      const engine = createSharedDraftSync({
        path,
        storageKey,
        endpoint: SCOPE.endpoint,
        getText: () => text,
        setText: (v) => { text = v; },
        onConflict: vi.fn(),
        onStatus: (s) => { lastStatus = s; },
        requestFn: async (reqPath, body, keepalive) => {
          const req = body as RecordedCall['body'];
          calls.push({ path: reqPath, body: req, keepalive });
          if (calls.length === 1) return deferred.promise;
          return { revision: (req.revision ?? 0) + 1, text: req.text ?? '' };
        },
      });
      engine.start();
      text = '';
      engine.flushClear();
      doc.hidden = true;
      deferred.reject(
        Object.assign(new Error('draft_conflict'), {
          status: 409,
          code: 'draft_conflict',
          payload: { revision: 4, text: 'remote text' },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(lastStatus).toBe('conflict');
      expect(calls).toHaveLength(1);

      engine.resolveKeepLocal(4);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      doc.hidden = false;
      await vi.advanceTimersByTimeAsync(650);
      expect(calls).toHaveLength(2);
      expect(calls[1].body).toEqual({ action: 'save_draft', text: '', revision: 4 });
      engine.stop();
    }
  });

  it('keeps HTTP POST count and payload bytes flat during normal non-overlapping edits and clears', async () => {
    stubBrowserGlobals();
    const path = '/sessions/pc/hub-overhead-flat/queue';
    const storageKey = buildDraftStorageKey(path, SCOPE);
    const calls: RecordedCall[] = [];
    let serverDraft: SharedDraftSnapshot = { revision: 0, text: '' };
    let text = '';

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint: SCOPE.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn: async (reqPath, body, keepalive) => {
        const req = body as RecordedCall['body'];
        calls.push({ path: reqPath, body: req, keepalive });
        if (req.action === 'draft') return { ...serverDraft };
        serverDraft = { revision: (req.revision ?? 0) + 1, text: req.text ?? '' };
        return { ...serverDraft };
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);

    // Effective edit 1
    text = 'first edit';
    engine.notifyLocalChange(false);
    await vi.advanceTimersByTimeAsync(650);

    // Effective edit 2 (clear)
    text = '';
    engine.flushClear();
    await Promise.resolve();
    await Promise.resolve();

    const saveCalls = calls.filter((c) => c.body.action === 'save_draft');
    expect(saveCalls).toHaveLength(2);
    expect(saveCalls[0].body).toEqual({ action: 'save_draft', text: 'first edit', revision: 0 });
    expect(saveCalls[1].body).toEqual({ action: 'save_draft', text: '', revision: 1 });
    const totalPayloadBytes = saveCalls.reduce((sum, c) => sum + Buffer.byteLength(JSON.stringify(c.body), 'utf8'), 0);
    expect(totalPayloadBytes).toBe(
      Buffer.byteLength(JSON.stringify({ action: 'save_draft', text: 'first edit', revision: 0 }), 'utf8')
      + Buffer.byteLength(JSON.stringify({ action: 'save_draft', text: '', revision: 1 }), 'utf8'),
    );
    engine.stop();
  });
});

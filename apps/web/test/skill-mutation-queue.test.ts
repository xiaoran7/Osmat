import { describe, expect, it, vi } from 'vitest';
import type { SkillDocument } from '@osmat/protocol';
import type { ConnectionRuntimeMode } from '../src/types/product';
import {
  createProductSkillMutations,
  type ProductSkillMutationsApi,
  type SkillMutationResult,
} from '../src/state/productSkillMutations';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSkill(id: string, enabled: boolean, overrides?: Partial<SkillDocument>): SkillDocument {
  return {
    id,
    name: `Skill ${id}`,
    category: 'custom',
    summary: `Summary ${id}`,
    enabled,
    autoLoad: false,
    builtin: false,
    source: 'global',
    requiresTools: [],
    content: '# Body',
    scanStatus: 'clean',
    scanFindings: [],
    updatedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  };
}

function setupHarness(opts?: {
  initialSkills?: SkillDocument[];
  connectionMode?: ConnectionRuntimeMode;
  workspacePath?: string;
  api?: Partial<ProductSkillMutationsApi>;
}) {
  let skills = opts?.initialSkills ?? [makeSkill('a', true), makeSkill('b', true)];
  let connectionMode: ConnectionRuntimeMode = opts?.connectionMode ?? 'browser-local';
  let workspacePath = opts?.workspacePath ?? '';
  const skillsSyncSeqRef = { current: 1 };
  const setSkillsHistory: SkillDocument[][] = [];
  const toasts: string[] = [];

  const setSkills = vi.fn((update: SkillDocument[] | ((prev: SkillDocument[]) => SkillDocument[])) => {
    skills = typeof update === 'function' ? update(skills) : update;
    setSkillsHistory.push(skills.map((s) => ({ ...s })));
  });
  const pushToast = vi.fn((msg: string) => {
    toasts.push(msg);
  });

  const mutations = createProductSkillMutations({
    skillsSyncSeqRef,
    setSkills,
    pushToast,
    getConnectionMode: () => connectionMode,
    getSelectedWorkspacePath: () => workspacePath,
    api: opts?.api,
  });

  return {
    mutations,
    skillsSyncSeqRef,
    setSkills,
    setSkillsHistory,
    pushToast,
    toasts,
    getSkills: () => skills,
    setSkillsDirect: (next: SkillDocument[]) => {
      skills = next;
    },
    setConnectionMode: (next: ConnectionRuntimeMode) => {
      connectionMode = next;
    },
    setWorkspacePath: (next: string) => {
      workspacePath = next;
    },
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('createProductSkillMutations FIFO queue', () => {
  it('serializes toggle, create, patch, and delete in strict FIFO order and continues after errors', async () => {
    const order: string[] = [];
    const toggleDeferred = createDeferred<SkillMutationResult>();
    const createDeferredReq = createDeferred<SkillMutationResult>();
    const patchDeferred = createDeferred<SkillMutationResult>();
    const deleteDeferred = createDeferred<SkillMutationResult>();

    const h = setupHarness({
      api: {
        toggleSkill: vi.fn((id, enabled) => {
          order.push(`toggle:${id}:${enabled}`);
          return toggleDeferred.promise;
        }),
        createSkill: vi.fn((input) => {
          order.push(`create:${input.name}`);
          return createDeferredReq.promise;
        }),
        patchSkill: vi.fn((id) => {
          order.push(`patch:${id}`);
          return patchDeferred.promise;
        }),
        deleteSkill: vi.fn((id) => {
          order.push(`delete:${id}`);
          return deleteDeferred.promise;
        }),
      },
    });

    const p1 = h.mutations.toggleSkill('a', false);
    const p2 = h.mutations.createSkill({
      name: 'Gamma',
      category: 'custom',
      summary: 's',
      content: 'body',
    });
    const p3 = h.mutations.patchSkill('a', { summary: 'updated' });
    const p4 = h.mutations.deleteSkill('b');

    await flushMicrotasks();
    // Only the first queued mutation has started
    expect(order).toEqual(['toggle:a:false']);

    // Fail the first mutation via rejection; later mutations must still run in FIFO order
    toggleDeferred.reject(new Error('network boom'));
    await p1;
    await flushMicrotasks();
    expect(order).toEqual(['toggle:a:false', 'create:Gamma']);

    createDeferredReq.resolve({ ok: true, skills: [makeSkill('a', true), makeSkill('b', true), makeSkill('c', true)] });
    expect(await p2).toEqual({ ok: true });
    await flushMicrotasks();
    expect(order).toEqual(['toggle:a:false', 'create:Gamma', 'patch:a']);

    patchDeferred.resolve({ ok: false, skills: [], error: 'validation failed' });
    expect(await p3).toEqual({ ok: false, error: 'validation failed' });
    await flushMicrotasks();
    expect(order).toEqual(['toggle:a:false', 'create:Gamma', 'patch:a', 'delete:b']);

    deleteDeferred.resolve({ ok: true, skills: [makeSkill('a', true), makeSkill('c', true)] });
    expect(await p4).toEqual({ ok: true });
    expect(h.getSkills().map((s) => s.id)).toEqual(['a', 'c']);
  });

  it('keeps rapid multi-skill toggles responsive without snap-back in server-hub workspace mode', async () => {
    const toggleA = createDeferred<SkillMutationResult>();
    const toggleB = createDeferred<SkillMutationResult>();
    const fetchAfterA = createDeferred<SkillDocument[] | null>();
    const fetchAfterB = createDeferred<SkillDocument[] | null>();

    const toggleCalls: Array<[string, boolean]> = [];
    let fetchCount = 0;
    const h = setupHarness({
      connectionMode: 'server-hub',
      workspacePath: '/ws/alpha',
      api: {
        toggleSkill: vi.fn((id, enabled) => {
          toggleCalls.push([id, enabled]);
          return id === 'a' ? toggleA.promise : toggleB.promise;
        }),
        fetchSkills: vi.fn(() => {
          fetchCount += 1;
          return fetchCount === 1 ? fetchAfterA.promise : fetchAfterB.promise;
        }),
      },
    });

    const pA = h.mutations.toggleSkill('a', false);
    const pB = h.mutations.toggleSkill('b', false);

    // Optimistic state updates immediately for both switches
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', false],
      ['b', false],
    ]);

    await flushMicrotasks();
    // Only toggle A is in flight due to FIFO queue
    expect(toggleCalls).toEqual([['a', false]]);

    // Server confirms A=false while B is still true on server
    toggleA.resolve({ ok: true, skills: [makeSkill('a', false), makeSkill('b', true)] });
    await flushMicrotasks();
    fetchAfterA.resolve([makeSkill('a', false), makeSkill('b', true)]);
    await pA;

    // Pending override for B must be overlaid so B does not snap back to true
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', false],
      ['b', false],
    ]);

    await flushMicrotasks();
    // Now toggle B runs (not cancelled by toggle A's internal fetchSkills seq bump)
    expect(toggleCalls).toEqual([
      ['a', false],
      ['b', false],
    ]);

    toggleB.resolve({ ok: true, skills: [makeSkill('a', false), makeSkill('b', false)] });
    await flushMicrotasks();
    fetchAfterB.resolve([makeSkill('a', false), makeSkill('b', false)]);
    await pB;

    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', false],
      ['b', false],
    ]);
  });

  it('prevents snap-back on rapid repeated toggles of the same skill', async () => {
    const first = createDeferred<SkillMutationResult>();
    const second = createDeferred<SkillMutationResult>();
    let call = 0;

    const h = setupHarness({
      initialSkills: [makeSkill('a', true)],
      api: {
        toggleSkill: vi.fn(() => {
          call += 1;
          return call === 1 ? first.promise : second.promise;
        }),
      },
    });

    const p1 = h.mutations.toggleSkill('a', false);
    expect(h.getSkills()[0]?.enabled).toBe(false);

    const p2 = h.mutations.toggleSkill('a', true);
    expect(h.getSkills()[0]?.enabled).toBe(true);

    // First response arrives with a=false; newer pending override (true) must win
    first.resolve({ ok: true, skills: [makeSkill('a', false)] });
    await p1;
    expect(h.getSkills()[0]?.enabled).toBe(true);

    // Second response confirms a=true
    second.resolve({ ok: true, skills: [makeSkill('a', true)] });
    await p2;
    expect(h.getSkills()[0]?.enabled).toBe(true);
  });

  it('guards fallbackSkills writes with skillsSyncSeqRef in both non-workspace and null-fetch paths', async () => {
    // Case 1: non-workspace fallbackSkills write dropped when skillsSyncSeqRef advances externally
    const toggle1 = createDeferred<SkillMutationResult>();
    const h1 = setupHarness({
      connectionMode: 'browser-local',
      api: { toggleSkill: vi.fn(() => toggle1.promise) },
    });

    const p1 = h1.mutations.toggleSkill('a', false);
    const writesAfterOptimistic = h1.setSkills.mock.calls.length;
    await flushMicrotasks();

    // External refresh advances skillsSyncSeqRef while toggle1 is in flight
    h1.skillsSyncSeqRef.current += 1;
    h1.setSkillsDirect([makeSkill('fresh', true)]);

    toggle1.resolve({ ok: true, skills: [makeSkill('a', false), makeSkill('b', true)] });
    await p1;

    expect(h1.setSkills.mock.calls.length).toBe(writesAfterOptimistic);
    expect(h1.getSkills().map((s) => s.id)).toEqual(['fresh']);

    // Case 2: server-hub workspace fetch returns null after skillsSyncSeqRef advances externally
    const toggle2 = createDeferred<SkillMutationResult>();
    const fetch2 = createDeferred<SkillDocument[] | null>();
    const h2 = setupHarness({
      connectionMode: 'server-hub',
      workspacePath: '/ws/one',
      api: {
        toggleSkill: vi.fn(() => toggle2.promise),
        fetchSkills: vi.fn(() => fetch2.promise),
      },
    });

    const p2 = h2.mutations.toggleSkill('a', false);
    const writesAfterOptimistic2 = h2.setSkills.mock.calls.length;
    toggle2.resolve({ ok: true, skills: [makeSkill('a', false), makeSkill('b', true)] });
    await flushMicrotasks();

    // Workspace switch happens while fetchProductSkills is in flight
    h2.skillsSyncSeqRef.current += 1;
    h2.setSkillsDirect([makeSkill('ws-two-skill', true)]);
    fetch2.resolve(null);
    await p2;

    expect(h2.setSkills.mock.calls.length).toBe(writesAfterOptimistic2);
    expect(h2.getSkills().map((s) => s.id)).toEqual(['ws-two-skill']);
  });

  it('cancels queued mutations and clears pending overrides on workspace switch', async () => {
    const first = createDeferred<SkillMutationResult>();
    const toggleSpy = vi.fn((id: string) => {
      if (id === 'a') return first.promise;
      return Promise.resolve({ ok: true, skills: [makeSkill(id, false)] });
    });

    const h = setupHarness({
      connectionMode: 'server-hub',
      workspacePath: '/ws/a',
      api: {
        toggleSkill: toggleSpy,
        fetchSkills: vi.fn(async () => [makeSkill('ws-b-skill', false)]),
      },
    });

    const p1 = h.mutations.toggleSkill('a', false);
    const p2 = h.mutations.toggleSkill('b', false);
    await flushMicrotasks();
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    // Simulate workspace switch to /ws/b
    h.setWorkspacePath('/ws/b');
    h.skillsSyncSeqRef.current += 1;
    h.setSkillsDirect([makeSkill('a', true), makeSkill('ws-b-skill', true)]);

    first.resolve({ ok: true, skills: [makeSkill('a', false)] });
    await Promise.all([p1, p2]);

    // Queued toggle for 'b' from the previous workspace must not be sent
    expect(toggleSpy).toHaveBeenCalledTimes(1);
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', true],
      ['ws-b-skill', true],
    ]);

    // New workspace toggle works cleanly without stale pending override for 'a' bleeding in
    await h.mutations.toggleSkill('ws-b-skill', false);
    expect(toggleSpy).toHaveBeenCalledTimes(2);
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([['ws-b-skill', false]]);
  });

  it('rolls back optimistic toggle state and pushes an error toast on failure', async () => {
    const h = setupHarness({
      initialSkills: [makeSkill('a', true), makeSkill('b', true)],
      api: {
        toggleSkill: vi.fn(async (id) => {
          if (id === 'a') return { ok: false, skills: [], error: '权限不足' };
          throw new Error('服务不可达');
        }),
      },
    });

    // Case 1: ok: false response
    const p1 = h.mutations.toggleSkill('a', false);
    expect(h.getSkills()[0]?.enabled).toBe(false);
    await p1;
    expect(h.getSkills()[0]?.enabled).toBe(true);
    expect(h.toasts).toContain('权限不足');

    // Case 2: rejected promise
    const p2 = h.mutations.toggleSkill('b', false);
    expect(h.getSkills()[1]?.enabled).toBe(false);
    await p2;
    expect(h.getSkills()[1]?.enabled).toBe(true);
    expect(h.toasts).toContain('服务不可达');
  });

  it('does not roll back a newer pending toggle when an earlier toggle on the same skill fails', async () => {
    const first = createDeferred<SkillMutationResult>();
    const second = createDeferred<SkillMutationResult>();
    let call = 0;

    const h = setupHarness({
      initialSkills: [makeSkill('a', true)],
      api: {
        toggleSkill: vi.fn(() => {
          call += 1;
          return call === 1 ? first.promise : second.promise;
        }),
      },
    });

    const p1 = h.mutations.toggleSkill('a', false);
    const p2 = h.mutations.toggleSkill('a', true);
    expect(h.getSkills()[0]?.enabled).toBe(true);

    first.resolve({ ok: false, skills: [], error: '临时失败' });
    await p1;
    // Still true because p2 is pending
    expect(h.getSkills()[0]?.enabled).toBe(true);
    expect(h.toasts).toContain('临时失败');

    second.resolve({ ok: true, skills: [makeSkill('a', true)] });
    await p2;
    expect(h.getSkills()[0]?.enabled).toBe(true);
  });

  it('restores the initial confirmed state when consecutive rapid toggles on the same skill both fail', async () => {
    const first = createDeferred<SkillMutationResult>();
    const second = createDeferred<SkillMutationResult>();
    const calls: boolean[] = [];

    const h = setupHarness({
      initialSkills: [makeSkill('a', false)],
      api: {
        toggleSkill: vi.fn((_id, enabled) => {
          calls.push(enabled);
          return calls.length === 1 ? first.promise : second.promise;
        }),
      },
    });

    const p1 = h.mutations.toggleSkill('a', true);
    expect(h.getSkills()[0]?.enabled).toBe(true);

    const p2 = h.mutations.toggleSkill('a', false);
    expect(h.getSkills()[0]?.enabled).toBe(false);

    first.resolve({ ok: false, skills: [], error: '首次切换失败' });
    await p1;
    // Second toggle is still pending; do not roll back yet
    expect(h.getSkills()[0]?.enabled).toBe(false);

    second.resolve({ ok: false, skills: [], error: '二次切换失败' });
    await p2;

    // Both failed while lastConfirmedSkills was still null: must restore pre-unconfirmed baseline (false)
    expect(calls).toEqual([true, false]);
    expect(h.getSkills()[0]?.enabled).toBe(false);
    expect(h.toasts).toEqual(['首次切换失败', '二次切换失败']);
  });

  it('restores the confirmed state from the first toggle when first succeeds and second fails', async () => {
    const first = createDeferred<SkillMutationResult>();
    const second = createDeferred<SkillMutationResult>();
    let call = 0;

    const h = setupHarness({
      initialSkills: [makeSkill('a', false)],
      api: {
        toggleSkill: vi.fn(() => {
          call += 1;
          return call === 1 ? first.promise : second.promise;
        }),
      },
    });

    const p1 = h.mutations.toggleSkill('a', true);
    const p2 = h.mutations.toggleSkill('a', false);
    expect(h.getSkills()[0]?.enabled).toBe(false);

    first.resolve({ ok: true, skills: [makeSkill('a', true)] });
    await p1;
    // Still false optimistically because p2 is pending
    expect(h.getSkills()[0]?.enabled).toBe(false);

    second.resolve({ ok: false, skills: [], error: '第二次失败' });
    await p2;
    // Must restore to true (confirmed by first toggle), not initial false
    expect(h.getSkills()[0]?.enabled).toBe(true);
    expect(h.toasts).toEqual(['第二次失败']);
  });

  it('does not drop queued toggles when a normal bootstrap refresh bumps skillsSyncSeqRef on the same workspace', async () => {
    const serverState: Record<string, boolean> = { a: false, b: false };
    const toggleA = createDeferred<SkillMutationResult>();
    const toggleB = createDeferred<SkillMutationResult>();
    const fetchAfterA = createDeferred<SkillDocument[] | null>();
    const fetchAfterB = createDeferred<SkillDocument[] | null>();
    const calls: string[] = [];
    let fetchCount = 0;

    const snapshotFromServer = () => [
      makeSkill('a', serverState.a),
      makeSkill('b', serverState.b),
    ];

    const h = setupHarness({
      initialSkills: snapshotFromServer(),
      connectionMode: 'server-hub',
      workspacePath: '/project',
      api: {
        toggleSkill: vi.fn((id, enabled) => {
          calls.push(id);
          serverState[id] = enabled;
          return id === 'a' ? toggleA.promise : toggleB.promise;
        }),
        fetchSkills: vi.fn(() => {
          fetchCount += 1;
          return fetchCount === 1 ? fetchAfterA.promise : fetchAfterB.promise;
        }),
      },
    });

    // User rapidly toggles A then B on /project: A is in flight, B is queued
    const pA = h.mutations.toggleSkill('a', true);
    const pB = h.mutations.toggleSkill('b', true);
    await flushMicrotasks();
    expect(calls).toEqual(['a']);
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', true],
      ['b', true],
    ]);

    // Simulate a normal bootstrap refresh on the same /project (effect cleanup + re-run bumps skillsSyncSeqRef)
    h.skillsSyncSeqRef.current += 2;
    h.mutations.syncScope();
    // Even if bootstrap's fetchProductSkills arrives with pre-toggle data, reconcileSkills keeps pending overrides
    h.setSkills(h.mutations.reconcileSkills([makeSkill('a', false), makeSkill('b', false)]));
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', true],
      ['b', true],
    ]);

    // Toggle A finishes and refreshes scoped skills; B must NOT be cancelled
    toggleA.resolve({ ok: true, skills: snapshotFromServer() });
    await flushMicrotasks();
    fetchAfterA.resolve(snapshotFromServer());
    await pA;

    await flushMicrotasks();
    expect(calls).toEqual(['a', 'b']);

    toggleB.resolve({ ok: true, skills: snapshotFromServer() });
    await flushMicrotasks();
    fetchAfterB.resolve(snapshotFromServer());
    await pB;

    expect(calls).toEqual(['a', 'b']);
    expect(serverState).toEqual({ a: true, b: true });
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', true],
      ['b', true],
    ]);
    expect(h.toasts).toEqual([]);
  });

  it('drops stale fetch snapshot on same-scope refresh without cancelling queued mutations', async () => {
    const toggleA = createDeferred<SkillMutationResult>();
    const fetchAfterA = createDeferred<SkillDocument[] | null>();
    const toggleB = createDeferred<SkillMutationResult>();
    const fetchAfterB = createDeferred<SkillDocument[] | null>();
    const calls: string[] = [];
    let fetchCount = 0;

    const h = setupHarness({
      initialSkills: [makeSkill('a', false), makeSkill('b', false)],
      connectionMode: 'server-hub',
      workspacePath: '/project',
      api: {
        toggleSkill: vi.fn((id) => {
          calls.push(id);
          return id === 'a' ? toggleA.promise : toggleB.promise;
        }),
        fetchSkills: vi.fn(() => {
          fetchCount += 1;
          return fetchCount === 1 ? fetchAfterA.promise : fetchAfterB.promise;
        }),
      },
    });

    const pA = h.mutations.toggleSkill('a', true);
    const pB = h.mutations.toggleSkill('b', true);
    await flushMicrotasks();

    toggleA.resolve({ ok: true, skills: [makeSkill('a', true), makeSkill('b', false)] });
    await flushMicrotasks();

    // Newer same-scope snapshot request starts while fetchAfterA is still in flight
    h.skillsSyncSeqRef.current += 1;
    const writesBeforeStaleFetch = h.setSkills.mock.calls.length;
    fetchAfterA.resolve([makeSkill('a', false), makeSkill('b', false)]);
    await pA;

    // Stale fetchAfterA snapshot is dropped (no setSkills write), but queued B still runs
    expect(h.setSkills.mock.calls.length).toBe(writesBeforeStaleFetch);
    await flushMicrotasks();
    expect(calls).toEqual(['a', 'b']);

    toggleB.resolve({ ok: true, skills: [makeSkill('a', true), makeSkill('b', true)] });
    await flushMicrotasks();
    fetchAfterB.resolve([makeSkill('a', true), makeSkill('b', true)]);
    await pB;

    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([
      ['a', true],
      ['b', true],
    ]);
  });

  it('invalidates prior-scope mutations when switching away and back via syncScope', async () => {
    const first = createDeferred<SkillMutationResult>();
    const toggleSpy = vi.fn((id: string) => {
      if (id === 'a') return first.promise;
      return Promise.resolve({ ok: true, skills: [makeSkill(id, true)] });
    });

    const h = setupHarness({
      initialSkills: [makeSkill('a', false), makeSkill('b', false)],
      connectionMode: 'server-hub',
      workspacePath: '/ws/a',
      api: { toggleSkill: toggleSpy },
    });

    const p1 = h.mutations.toggleSkill('a', true);
    const p2 = h.mutations.toggleSkill('b', true);
    await flushMicrotasks();
    expect(toggleSpy).toHaveBeenCalledTimes(1);

    // Switch /ws/a -> /ws/b -> /ws/a before p1 resolves
    h.setWorkspacePath('/ws/b');
    h.mutations.syncScope();
    h.setWorkspacePath('/ws/a');
    h.mutations.syncScope();

    first.resolve({ ok: true, skills: [makeSkill('a', true), makeSkill('b', false)] });
    await Promise.all([p1, p2]);

    // Queued 'b' from the pre-switch scope must not fire
    expect(toggleSpy).toHaveBeenCalledTimes(1);
  });

  it('reconciles server-hub global view (empty workspacePath) via fetchSkills(undefined) on concurrent bootstrapSeq refresh', async () => {
    const toggleA = createDeferred<SkillMutationResult>();
    const createC = createDeferred<SkillMutationResult>();
    const fetchAfterToggle = createDeferred<SkillDocument[] | null>();
    const fetchAfterCreate = createDeferred<SkillDocument[] | null>();
    const fetchArgs: Array<string | undefined> = [];

    const h = setupHarness({
      initialSkills: [makeSkill('a', false)],
      connectionMode: 'server-hub',
      workspacePath: '',
      api: {
        toggleSkill: vi.fn(() => toggleA.promise),
        createSkill: vi.fn(() => createC.promise),
        fetchSkills: vi.fn((ws) => {
          fetchArgs.push(ws);
          return fetchArgs.length === 1 ? fetchAfterToggle.promise : fetchAfterCreate.promise;
        }),
      },
    });

    const pToggle = h.mutations.toggleSkill('a', true);
    expect(h.getSkills()[0]?.enabled).toBe(true);
    await flushMicrotasks();

    // Concurrent bootstrapSeq effect bumps skillsSyncSeqRef and starts a pre-mutation fetchProductSkills(undefined)
    const preToggleFetchSeq = ++h.skillsSyncSeqRef.current;
    h.mutations.syncScope();

    // Toggle succeeds on server; commitConfirmedSkills must bump seq and call fetchSkills(undefined)
    toggleA.resolve({ ok: true, skills: [makeSkill('a', true)] });
    await flushMicrotasks();
    expect(fetchArgs).toEqual([undefined]);
    expect(h.skillsSyncSeqRef.current).toBeGreaterThan(preToggleFetchSeq);

    fetchAfterToggle.resolve([makeSkill('a', true)]);
    await pToggle;

    // Late arrival of the pre-mutation bootstrap fetch is discarded because seq advanced
    if (preToggleFetchSeq === h.skillsSyncSeqRef.current) {
      h.setSkills(h.mutations.reconcileSkills([makeSkill('a', false)]));
    }
    expect(h.getSkills().map((s) => [s.id, s.enabled])).toEqual([['a', true]]);

    // Same for createSkill in server-hub with empty workspacePath during concurrent bootstrapSeq refresh
    const pCreate = h.mutations.createSkill({
      name: 'Global Skill',
      category: 'custom',
      summary: 's',
      content: 'body',
    });
    await flushMicrotasks();
    const preCreateFetchSeq = ++h.skillsSyncSeqRef.current;

    const afterCreate = [makeSkill('a', true), makeSkill('global-new', true)];
    createC.resolve({ ok: true, skills: afterCreate });
    await flushMicrotasks();
    expect(fetchArgs).toEqual([undefined, undefined]);
    expect(h.skillsSyncSeqRef.current).toBeGreaterThan(preCreateFetchSeq);

    fetchAfterCreate.resolve(afterCreate);
    expect(await pCreate).toEqual({ ok: true });
    expect(h.getSkills().map((s) => s.id)).toEqual(['a', 'global-new']);
  });
});

describe('useProductStore refreshBootstrap skill reconciliation', () => {
  it('reconciles boot.skills through reconcileSkills so in-flight toggleSkill is not overwritten', async () => {
    vi.resetModules();
    const toggleReq = createDeferred<SkillMutationResult>();
    const staleBootSkills = [makeSkill('a', false), makeSkill('b', false)];
    const stateValues: unknown[] = [];

    const mockBootstrap = {
      serverVersion: '2.10.7',
      connectionMode: 'browser-local' as const,
      connectionLabel: '本地模式',
      sessionsUnavailable: false,
      sessions: [],
      memory: { daily: [], longTerm: [], rules: [], updatedAt: '' },
      skills: staleBootSkills,
      checkpoints: [],
      settings: {
        defaultExecutionPlane: 'auto',
        defaultHarnessMode: 'auto',
        defaultModelId: 'gpt-4o',
        startInstruction: '',
      },
      hostCapabilities: { platform: 'linux', workspaceRoot: '' },
      osmatHome: null,
      models: [{ id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' }],
      magpieConnected: false,
      androidStatus: null,
      agents: [],
      workspaces: [],
    };

    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateValues.length;
          stateValues.push(typeof initial === 'function' ? (initial as () => unknown)() : initial);
          const setter = (next: unknown) => {
            stateValues[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[idx]) : next;
          };
          return [stateValues[idx], setter];
        },
        useRef: (initial: unknown) => ({ current: initial }),
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useMemo: <T>(fn: () => T) => fn(),
        useEffect: () => {},
      };
    });
    vi.doMock('../src/state/productApiClient', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
      return {
        ...actual,
        readCachedProductBootstrap: () => null,
        fetchProductBootstrap: vi.fn(async () => mockBootstrap),
        toggleProductSkill: vi.fn(() => toggleReq.promise),
      };
    });

    try {
      const { useProductStore } = await import('../src/state/useProductStore');
      const store = useProductStore();

      // Seed initial skills via first bootstrap, then start an in-flight toggle
      await store.refreshBootstrap();
      const skillsIdx = stateValues.findIndex(
        (v) => Array.isArray(v) && v.length === 2 && (v[0] as SkillDocument)?.id === 'a',
      );
      expect(skillsIdx).toBeGreaterThanOrEqual(0);

      const pToggle = store.toggleSkill('a', true);
      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);

      // Concurrent refreshBootstrap arrives with stale boot.skills (a.enabled === false)
      await store.refreshBootstrap();
      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);

      toggleReq.resolve({ ok: true, skills: [makeSkill('a', true), makeSkill('b', false)] });
      await pToggle;
      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);
    } finally {
      vi.doUnmock('react');
      vi.doUnmock('../src/state/productApiClient');
      vi.resetModules();
    }
  });
});

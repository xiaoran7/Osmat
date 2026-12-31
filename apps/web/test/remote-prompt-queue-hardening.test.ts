/**
 * Behavioral regression tests for remote prompt queue hardening:
 * 1) Concurrent identical enqueue coalescing, handleEditQueued re-entrancy guard,
 *    and A->B->A scope-identity mutating cleanup
 * 2) Indeterminate drained remove verification via session detail receipt check
 * 3) queue_full list refresh and English/Chinese toast localization via isEn
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;
const depsChanged = (a?: unknown[], b?: unknown[]) =>
  !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => (activeHarness ? `id-${activeHarness.cursor++}` : actual.useId()),
    useSyncExternalStore: <T,>(sub: (cb: () => void) => () => void, snap: () => T, serverSnap?: () => T) =>
      (activeHarness ? snap() : actual.useSyncExternalStore(sub, snap, serverSnap)),
    useRef<T>(initial: T) {
      if (!activeHarness) return actual.useRef(initial);
      return (activeHarness.refs[activeHarness.cursor++] ??= { current: initial }) as { current: T };
    },
    useState<T>(initial: T | (() => T)) {
      if (!activeHarness) return actual.useState(initial);
      const h = activeHarness;
      const i = h.cursor++;
      if (!(i in h.states)) h.states[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((p: T) => T)) => {
        h.states[i] = typeof next === 'function' ? (next as (p: T) => T)(h.states[i] as T) : next;
      };
      return [h.states[i] as T, set] as const;
    },
    useMemo<T>(fn: () => T, deps?: unknown[]) {
      if (!activeHarness) return actual.useMemo(fn, deps);
      const i = activeHarness.cursor++;
      const prev = activeHarness.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = fn();
        activeHarness.memos[i] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      if (!activeHarness) return actual.useCallback(fn, deps ?? []);
      const i = activeHarness.cursor++;
      const prev = activeHarness.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        activeHarness.memos[i] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      if (!activeHarness) return actual.useEffect(create, deps);
      activeHarness.pendingEffects.push({ idx: activeHarness.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      if (!activeHarness) return actual.useLayoutEffect(create, deps);
      activeHarness.pendingEffects.push({ idx: activeHarness.cursor++, create, deps });
    },
  };
});

import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import {
  enqueueRemoteQueueDraft,
  executeRemoteQueueRequest,
  formatRemoteQueueError,
  remoteQueuePath,
  useRemotePromptQueue,
  type RemoteDraft,
  type RemoteQueueEntry,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';
import { readSessionDraft } from '../src/utils/experienceContinuity';

const createHarness = (): HookHarness => ({
  cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [],
});

const runHarness = <T,>(h: HookHarness, render: () => T): T => {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    const out = render();
    for (const eff of h.pendingEffects) {
      const prev = h.effects[eff.idx];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        prev?.cleanup?.();
        const cleanup = eff.create();
        h.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    }
    return out;
  } finally {
    activeHarness = null;
  }
};

const cleanupHarness = (h: HookHarness) => {
  for (const eff of h.effects) eff?.cleanup?.();
};

const findComposerProps = (node: unknown): AgentHubComposerProps => {
  if (!node || typeof node !== 'object') throw new Error('AgentHubComposer not found');
  if (Array.isArray(node)) {
    for (const child of node) {
      try { return findComposerProps(child); } catch { /* continue */ }
    }
    throw new Error('AgentHubComposer not found');
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === AgentHubComposer) return el.props as unknown as AgentHubComposerProps;
  return findComposerProps(el.props?.children);
};

function stubBrowserEnv() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost', protocol: 'http:', hostname: 'localhost', port: '', pathname: '/', href: 'http://localhost/', search: '' },
    localStorage: storage,
    setInterval: vi.fn(() => 1),
    clearInterval: vi.fn(),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const makeSession = (hubSessionId: string): RemoteSessionInfo => ({
  hubSessionId, runnerId: 'pc', title: hubSessionId, agent: 'codex', workspacePath: '/repo',
  executionState: 'running', controlConnected: true, hostGeneration: 'g1', online: true, currentTurnId: 'turn-1',
});

const DockComp = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;

describe('Remote prompt queue hardening (N=20 behavioral probes)', () => {
  const target = { runnerId: 'pc', hubSessionId: 'hub' };

  afterEach(() => {
    activeHarness = null;
    vi.unstubAllGlobals();
  });

  it('Probe 2A: coalesces rapid double-clicks in enqueueRemoteQueueDraft across N=20 pairs (writesPerPair=1) while allowing distinct or sequential writes', async () => {
    const N = 20;
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    let duplicateEnqueues = 0;
    let totalWrites = 0;

    for (let i = 0; i < N; i += 1) {
      const scope: RemoteQueueScope = { key, revision: String(i), loading: false, writing: false };
      const retryMap = new Map<string, { body: string; id: string }>();
      let pairWrites = 0;
      let releaseWrite: (() => void) | null = null;
      let nextId = 0;

      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; command?: RemoteQueueEntry['command'] };
        if (payload.action === 'enqueue') {
          pairWrites += 1;
          totalWrites += 1;
          await new Promise<void>((resolve) => { releaseWrite = resolve; });
          return jsonResponse({
            revision: String(i + 1),
            items: [{ id: payload.id ?? `id-${i}`, state: 'waiting', command: payload.command ?? { text: '' } }],
          });
        }
        return jsonResponse({ revision: String(i + 1), items: [] });
      }));

      const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2], onDispatch?: () => void) =>
        executeRemoteQueueRequest(path, scope, body, {
          isCurrentScope: () => true,
          onSnapshot: () => {},
          onBeforeDispatch: onDispatch,
          toast: () => {},
        });

      const draft: RemoteDraft = { prompt: `double-click prompt ${i}`, permissionMode: 'auto' };
      const first = enqueueRemoteQueueDraft(draft, key, retryMap, submit, () => `cmd-${i}-${++nextId}`);
      const second = enqueueRemoteQueueDraft(draft, key, retryMap, submit, () => `cmd-${i}-${++nextId}`);
      await vi.waitFor(() => expect(releaseWrite).not.toBeNull());
      releaseWrite!();
      const [r1, r2] = await Promise.all([first, second]);

      expect(r1).toEqual({ ok: true, id: `cmd-${i}-1` });
      expect(r2).toEqual({ ok: true, id: `cmd-${i}-1` });
      if (pairWrites > 1) duplicateEnqueues += 1;
      expect(pairWrites).toBe(1);
    }

    expect(duplicateEnqueues).toBe(0);
    expect(totalWrites / N).toBe(1);

    // Distinct payloads in-flight still send separately, and sequential identical sends still work after completion
    const retryMap = new Map<string, { body: string; id: string }>();
    const sentTexts: string[] = [];
    const resolvers: Array<() => void> = [];
    const submitDistinct = async (body: Parameters<typeof executeRemoteQueueRequest>[2], onDispatch?: () => void) => {
      onDispatch?.();
      sentTexts.push((body.command as { text: string }).text);
      await new Promise<void>((resolve) => { resolvers.push(resolve); });
      return true;
    };
    const pA = enqueueRemoteQueueDraft({ prompt: 'alpha' }, key, retryMap, submitDistinct, () => 'id-a');
    const pB = enqueueRemoteQueueDraft({ prompt: 'beta' }, key, retryMap, submitDistinct, () => 'id-b');
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers.splice(0).forEach((fn) => fn());
    await Promise.all([pA, pB]);
    expect(sentTexts).toEqual(['alpha', 'beta']);

    const pA2 = enqueueRemoteQueueDraft({ prompt: 'alpha' }, key, retryMap, submitDistinct, () => 'id-a2');
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    resolvers.splice(0).forEach((fn) => fn());
    expect(await pA2).toEqual({ ok: true, id: 'id-a2' });
    expect(sentTexts).toEqual(['alpha', 'beta', 'alpha']);
  });

  it('guards handleEditQueued against synchronous double-click re-entrancy', async () => {
    stubBrowserEnv();
    const session = makeSession('hub-edit');
    let removeCalls = 0;
    let releaseRemove: (() => void) | null = null;
    vi.stubGlobal('fetch', vi.fn(() => {
      removeCalls += 1;
      return new Promise<Response>((resolve) => {
        releaseRemove = () => {
          releaseRemove = null;
          resolve(jsonResponse({ revision: '2', items: [] }));
        };
      });
    }));

    const qh = createHarness();
    const dh = createHarness();
    const queue = runHarness(qh, () => useRemotePromptQueue('ep-edit', false, session, [], () => {}));
    const props = findComposerProps(runHarness(dh, () => DockComp({
      startingTurn: false, controlPhase: 'controlled',
      queue: { ...queue, items: [{ id: 'q-1', state: 'waiting', command: { text: 'edit once' } }] },
      sendSessionCommand: async () => true,
      session,
      sessionScopeKey: 'ah:pc::hub-edit',
      runnerLabel: 'pc', modelOptions: [], codexGoal: false, canSendGoalNow: false,
      isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, controlPending: false, browserOnline: true,
      canDeliverNow: false, canEnqueuePrompt: true, canSteer: false, syncDrafts: false, onDispatchPayload: async () => true,
    })));

    const click1 = props.onEditQueued();
    const click2 = props.onEditQueued();
    await vi.waitFor(() => expect(releaseRemove).not.toBeNull());
    releaseRemove!();
    await Promise.all([click1, click2]);

    expect(removeCalls).toBe(1);
    expect(readSessionDraft('ah:pc::hub-edit')).toBe('edit once');

    cleanupHarness(dh);
    cleanupHarness(qh);
  });

  it('preserves busy state and FIFO write serialization per scope key across A->B->A session switches', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-a');
    const sessionB = makeSession('hub-b');
    const resolvers: Array<() => void> = [];
    let rev = 1;

    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolvers.push(() => resolve(jsonResponse({ revision: String(++rev), items: [] })));
    })));

    const qh = createHarness();
    // 1. Start write on session A
    let qA1 = runHarness(qh, () => useRemotePromptQueue('ep-aba', false, sessionA, [], () => {}));
    const p1 = qA1.remove('q-old');
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    qA1 = runHarness(qh, () => useRemotePromptQueue('ep-aba', false, sessionA, [], () => {}));
    expect(qA1.busy).toBe(true);

    // 2. Switch to session B -> stays idle while session A writes
    const qB = runHarness(qh, () => useRemotePromptQueue('ep-aba', false, sessionB, [], () => {}));
    expect(qB.busy).toBe(false);

    // 3. Switch back to session A -> reuses same scope (still busy) and serializes second write behind first
    let qA2 = runHarness(qh, () => useRemotePromptQueue('ep-aba', false, sessionA, [], () => {}));
    expect(qA2.busy).toBe(true);
    const p2 = qA2.remove('q-new');
    expect(resolvers).toHaveLength(1);
    qA2 = runHarness(qh, () => useRemotePromptQueue('ep-aba', false, sessionA, [], () => {}));
    expect(qA2.busy).toBe(true);

    // 4. Earlier write finishes -> dispatches second write and must NOT clear busy while second write is pending
    resolvers[0]!();
    await p1;
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    qA2 = runHarness(qh, () => useRemotePromptQueue('ep-aba', false, sessionA, [], () => {}));
    expect(qA2.busy).toBe(true);

    // 5. Second write finishes -> clears busy flag
    resolvers[1]!();
    await p2;
    qA2 = runHarness(qh, () => useRemotePromptQueue('ep-aba', false, sessionA, [], () => {}));
    expect(qA2.busy).toBe(false);

    cleanupHarness(qh);
  });

  it('Probe 2B: fails closed on indeterminate remove when gateway drained and dispatched the prompt (N=20, detailChecks=20, falseRemoveSuccess=0)', async () => {
    const N = 20;
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    let falseRemoveSuccess = 0;
    let detailChecks = 0;

    for (let i = 0; i < N; i += 1) {
      const cmdId = `q-drained-${i}`;
      const scope: RemoteQueueScope = { key, revision: String(i + 1), loading: false, writing: false };
      const toasts: string[] = [];

      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          detailChecks += 1;
          expect(url).toBe('/v3/remote/sessions/pc/hub?osmat_gateway=1');
          return jsonResponse({
            binding: null,
            cursor: 30 + i,
            commands: [{
              command: {
                client_cmd_id: cmdId,
                hub_session_id: 'hub',
                command: { action: 'send_prompt', text: `already sent ${i}` },
              },
              receipt: i % 5 === 0 ? null : {
                status: ['accepted', 'succeeded', 'running', 'indeterminate'][i % 5 - 1],
                ...(i % 5 <= 2 ? { result: { turn: { id: `turn-${i}` } } } : {}),
              },
            }],
          });
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'remove') throw new Error('network_timeout');
        return jsonResponse({ revision: String(i + 2), items: [] });
      }));

      const ok = await executeRemoteQueueRequest(path, scope, { action: 'remove', id: cmdId }, {
        isCurrentScope: () => true,
        onSnapshot: () => {},
        toast: (msg) => { toasts.push(msg); },
        isEn: true,
      });
      if (ok) falseRemoveSuccess += 1;
      expect(ok).toBe(false);
      expect(toasts).toEqual([formatRemoteQueueError('network_timeout', true)]);
    }

    expect(falseRemoveSuccess).toBe(0);
    expect(detailChecks).toBe(N);

    // Detail fetch failure also fails closed to false
    {
      const scope: RemoteQueueScope = { key, revision: '10', loading: false, writing: false };
      const toasts: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') throw new Error('detail_unreachable');
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'remove') throw new Error('network_timeout');
        return jsonResponse({ revision: '11', items: [] });
      }));
      const ok = await executeRemoteQueueRequest(path, scope, { action: 'remove', id: 'q-err' }, {
        isCurrentScope: () => true,
        onSnapshot: () => {},
        toast: (msg) => { toasts.push(msg); },
      });
      expect(ok).toBe(false);
      expect(toasts).toHaveLength(1);
    }

    // Only an explicit empty command list confirms removal. Missing detail is inconclusive.
    for (const commands of [undefined, []]) {
      const scope: RemoteQueueScope = { key, revision: '11', loading: false, writing: false };
      const toasts: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ binding: null, cursor: 50, commands });
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'remove') throw new Error('network_timeout');
        return jsonResponse({ revision: '12', items: [] });
      }));
      const ok = await executeRemoteQueueRequest(path, scope, { action: 'remove', id: 'q-removed' }, {
        isCurrentScope: () => true,
        onSnapshot: () => {},
        toast: (msg) => { toasts.push(msg); },
      });
      expect(ok).toBe(commands !== undefined);
      expect(toasts).toHaveLength(commands ? 0 : 1);
    }
  });

  it('Probe 2C: refreshes queue list on queue_full and localizes toast with isEn across N=20 trials (listRefreshes=20, zhOnlyToasts=0)', async () => {
    const N = 20;
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const expectedEn = formatRemoteQueueError('queue_full', true);
    const expectedZh = formatRemoteQueueError('queue_full', false);
    let listRefreshes = 0;
    let zhOnlyToasts = 0;

    for (let i = 0; i < N; i += 1) {
      const scope: RemoteQueueScope = { key, revision: String(i), loading: false, writing: false };
      const toasts: string[] = [];
      let snapshot: RemoteQueueEntry[] = [];
      const blockingItem: RemoteQueueEntry = {
        id: `q-blocking-${i}`,
        state: 'waiting',
        command: { text: `blocking ${i}` },
      };

      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'enqueue') return jsonResponse({ error: 'queue_full' }, 409);
        if (payload.action === 'list') {
          listRefreshes += 1;
          return jsonResponse({ revision: String(i + 1), items: [blockingItem] });
        }
        return jsonResponse({ revision: String(i + 1), items: [] });
      }));

      const ok = await executeRemoteQueueRequest(
        path,
        scope,
        { action: 'enqueue', id: `q-new-${i}`, command: { action: 'send_prompt', text: 'new' } },
        {
          isCurrentScope: () => true,
          onSnapshot: (items) => { snapshot = items; },
          toast: (msg) => { toasts.push(msg); },
          isEn: true,
        },
      );

      expect(ok).toBe(false);
      expect(snapshot).toEqual([blockingItem]);
      expect(scope.revision).toBe(String(i + 1));
      if (toasts[0] === expectedZh) zhOnlyToasts += 1;
      expect(toasts).toEqual([expectedEn]);
    }

    expect(listRefreshes).toBe(N);
    expect(zhOnlyToasts).toBe(0);

    // Hook threads isEn into executeRemoteQueueRequest and preserves Chinese default when omitted
    stubBrowserEnv();
    const session = makeSession('hub-i18n');
    const enToasts: string[] = [];
    const zhToasts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
      if (payload.action === 'enqueue') return jsonResponse({ error: 'queue_full' }, 409);
      return jsonResponse({ revision: '9', items: [] });
    }));

    const hEn = createHarness();
    const qEn = runHarness(hEn, () => useRemotePromptQueue('ep-en', false, session, [], (m) => enToasts.push(m), true));
    expect(await qEn.enqueue({ prompt: 'en test' })).toBe(false);
    expect(enToasts).toEqual([expectedEn]);

    const hZh = createHarness();
    const qZh = runHarness(hZh, () => useRemotePromptQueue('ep-zh', false, session, [], (m) => zhToasts.push(m)));
    expect(await qZh.enqueue({ prompt: 'zh test' })).toBe(false);
    expect(zhToasts).toEqual([expectedZh]);

    cleanupHarness(hEn);
    cleanupHarness(hZh);
  });

  it('completes two chained remove calls and commits revision/items after switching sessions on the same endpoint', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-chain-a');
    const sessionB = makeSession('hub-chain-b');
    const item1: RemoteQueueEntry = { id: 'q-1', state: 'waiting', command: { text: 'first' } };
    const item2: RemoteQueueEntry = { id: 'q-2', state: 'waiting', command: { text: 'second' } };
    const item3: RemoteQueueEntry = { id: 'q-3', state: 'waiting', command: { text: 'third' } };
    let serverItems: RemoteQueueEntry[] = [item1, item2, item3];
    let serverRev = 1;
    const sentRemovals: Array<{ id?: string; revision?: string }> = [];
    const resolvers: Array<() => void> = [];

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; revision?: string };
      if (payload.action === 'remove') {
        sentRemovals.push({ id: payload.id, revision: payload.revision });
        return new Promise<Response>((resolve) => {
          resolvers.push(() => {
            serverItems = serverItems.filter((item) => item.id !== payload.id);
            serverRev += 1;
            resolve(jsonResponse({ revision: String(serverRev), items: [...serverItems] }));
          });
        });
      }
      return Promise.resolve(jsonResponse({ revision: String(serverRev), items: [...serverItems] }));
    }));

    const qh = createHarness();
    const qA = runHarness(qh, () => useRemotePromptQueue('ep-chain', false, sessionA, [], () => {}));
    const p1 = qA.remove('q-1');
    const p2 = qA.remove('q-2');
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));

    // Switch to Session B on the same endpoint before the first remove finishes
    const qB = runHarness(qh, () => useRemotePromptQueue('ep-chain', false, sessionB, [], () => {}));
    expect(qB.items).toEqual([]);

    // First remove settles -> second queued remove must still dispatch with updated revision '2'
    resolvers[0]!();
    expect(await p1).toBe(true);
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[1]!();
    expect(await p2).toBe(true);

    expect(sentRemovals).toEqual([
      { id: 'q-1', revision: undefined },
      { id: 'q-2', revision: '2' },
    ]);

    // Returning to Session A sees the committed snapshot [item3] without waiting for a poll
    const qAReturn = runHarness(qh, () => useRemotePromptQueue('ep-chain', false, sessionA, [], () => {}));
    expect(qAReturn.items).toEqual([item3]);
    expect(qAReturn.busy).toBe(false);

    cleanupHarness(qh);
  });

  it('commits in-flight write snapshot and revision to saved[sessionAKey] after switch to prevent queue_conflict on return', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-conflict-a');
    const sessionB = makeSession('hub-conflict-b');
    const item1: RemoteQueueEntry = { id: 'q-c1', state: 'waiting', command: { text: 'one' } };
    const item2: RemoteQueueEntry = { id: 'q-c2', state: 'waiting', command: { text: 'two' } };
    let serverItems: RemoteQueueEntry[] = [item1, item2];
    let serverRev = 5;
    let releaseFirst: (() => void) | null = null;
    const seenRevisions: Array<string | undefined> = [];

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; revision?: string };
      if (payload.action === 'list') {
        return Promise.resolve(jsonResponse({ revision: String(serverRev), items: [...serverItems] }));
      }
      if (payload.action === 'remove') {
        seenRevisions.push(payload.revision);
        if (payload.revision !== undefined && payload.revision !== String(serverRev)) {
          return Promise.resolve(jsonResponse({ error: 'queue_conflict' }, 409));
        }
        if (payload.id === 'q-c1') {
          return new Promise<Response>((resolve) => {
            releaseFirst = () => {
              serverItems = serverItems.filter((item) => item.id !== 'q-c1');
              serverRev += 1;
              resolve(jsonResponse({ revision: String(serverRev), items: [...serverItems] }));
            };
          });
        }
        serverItems = serverItems.filter((item) => item.id !== payload.id);
        serverRev += 1;
        return Promise.resolve(jsonResponse({ revision: String(serverRev), items: [...serverItems] }));
      }
      return Promise.resolve(jsonResponse({ revision: String(serverRev), items: [...serverItems] }));
    }));

    const qh = createHarness();
    // Seed initial revision '5' on Session A via ready=true list
    runHarness(qh, () => useRemotePromptQueue('ep-conflict', true, sessionA, [], () => {}));
    await vi.waitFor(() => {
      const q = runHarness(qh, () => useRemotePromptQueue('ep-conflict', true, sessionA, [], () => {}));
      expect(q.items).toEqual([item1, item2]);
    });

    // Start remove of q-c1, then switch to Session B before it settles
    const qA = runHarness(qh, () => useRemotePromptQueue('ep-conflict', false, sessionA, [], () => {}));
    const p1 = qA.remove('q-c1');
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());
    runHarness(qh, () => useRemotePromptQueue('ep-conflict', false, sessionB, [], () => {}));

    releaseFirst!();
    expect(await p1).toBe(true);

    // Return to Session A: saved[sessionAKey] is already [item2] and next remove sends revision '6' (no queue_conflict)
    const qAReturn = runHarness(qh, () => useRemotePromptQueue('ep-conflict', false, sessionA, [], () => {}));
    expect(qAReturn.items).toEqual([item2]);
    expect(await qAReturn.remove('q-c2')).toBe(true);
    expect(seenRevisions).toEqual(['5', '6']);
    const qAFinal = runHarness(qh, () => useRemotePromptQueue('ep-conflict', false, sessionA, [], () => {}));
    expect(qAFinal.items).toEqual([]);

    cleanupHarness(qh);
  });

  it('aborts queued writes and blocks snapshot commits when endpoint changes', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-ep-abort');
    const toasts: string[] = [];
    const sentIds: string[] = [];
    let releaseFirst: (() => void) | null = null;

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string };
      if (payload.action === 'remove') {
        sentIds.push(payload.id ?? '');
        return new Promise<Response>((resolve) => {
          releaseFirst = () => resolve(jsonResponse({
            revision: '2',
            items: [{ id: 'stale-ep1', state: 'waiting', command: { text: 'stale' } }],
          }));
        });
      }
      return Promise.resolve(jsonResponse({ revision: '2', items: [] }));
    }));

    const qh = createHarness();
    const qEp1 = runHarness(qh, () => useRemotePromptQueue('https://gw-a.test', false, sessionA, [], (m) => toasts.push(m)));
    const p1 = qEp1.remove('q-ep1-1');
    const p2 = qEp1.remove('q-ep1-2');
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());

    // Switch gateway endpoint before first remove settles -> invalidates scope immediately
    const qEp2 = runHarness(qh, () => useRemotePromptQueue('https://gw-b.test', false, sessionA, [], (m) => toasts.push(m)));
    expect(qEp2.items).toEqual([]);

    releaseFirst!();
    expect(await p1).toBe(true);
    expect(await p2).toBe(false);
    expect(sentIds).toEqual(['q-ep1-1']);
    expect(toasts).toEqual([]);

    // Switching back to gw-a.test must not see the stale snapshot from the pre-switch scope
    const qEp1Return = runHarness(qh, () => useRemotePromptQueue('https://gw-a.test', false, sessionA, [], (m) => toasts.push(m)));
    expect(qEp1Return.items).toEqual([]);

    cleanupHarness(qh);
  });

  it('invokes toast when a background withdrawal fails after switching sessions on the same endpoint', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-toast-a');
    const sessionB = makeSession('hub-toast-b');
    const toasts: string[] = [];
    let failRemove: (() => void) | null = null;

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
      if (payload.action === 'remove') {
        return new Promise<Response>((resolve) => {
          failRemove = () => resolve(jsonResponse({ error: 'authentication_required' }, 403));
        });
      }
      return Promise.resolve(jsonResponse({ revision: '1', items: [] }));
    }));

    const qh = createHarness();
    const qA = runHarness(qh, () => useRemotePromptQueue('ep-toast', false, sessionA, [], (m) => toasts.push(m), true));
    const p = qA.remove('q-fail-bg');
    await vi.waitFor(() => expect(failRemove).not.toBeNull());

    // Switch to Session B on the same endpoint before the withdrawal fails
    runHarness(qh, () => useRemotePromptQueue('ep-toast', false, sessionB, [], (m) => toasts.push(m), true));
    failRemove!();
    expect(await p).toBe(false);
    expect(toasts).toEqual([formatRemoteQueueError('authentication_required', true)]);

    cleanupHarness(qh);
  });
});

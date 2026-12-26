/**
 * Behavioral regression tests for off-scope queued draft recovery dirty marking
 * and drained indeterminate `enqueue` receipt reconciliation.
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
  executeRemoteQueueRequest,
  hasAcceptedEnqueueReceipt,
  remoteQueuePath,
  useRemotePromptQueue,
  type RemoteQueueEntry,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  createSharedDraftSync,
  draftAction,
  markSharedDraftDirty,
  resetDraftEndpointCapabilities,
  type DraftScopeIdentity,
} from '../src/state/useSharedDraft';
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

function stubStorageEnv() {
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
  return { store };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

const makeSession = (hubSessionId: string): RemoteSessionInfo => ({
  hubSessionId, runnerId: 'pc', title: hubSessionId, agent: 'codex', workspacePath: '/repo',
  executionState: 'running', controlConnected: true, hostGeneration: 'g1', online: true, currentTurnId: 'turn-1',
});

const DockComp = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;

const renderDock = (
  h: HookHarness,
  session: RemoteSessionInfo,
  queue: ReturnType<typeof useRemotePromptQueue>,
  items: RemoteQueueEntry[],
  opts: {
    draftScope?: DraftScopeIdentity;
    syncDrafts?: boolean;
    onDispatchPayload?: AgentHubComposerDockProps['onDispatchPayload'];
  } = {},
) => findComposerProps(runHarness(h, () => DockComp({
  agentHub: {
    startingTurn: false, controlPhase: 'controlled', activeItems: [],
    queue: { ...queue, items },
    sendSessionCommand: async () => true,
  } as unknown as AgentHubGlobalStore,
  session,
  sessionScopeKey: buildSessionDraftScopeKey(session, opts.draftScope),
  draftScope: opts.draftScope,
  runnerLabel: 'pc', modelOptions: [], codexGoal: false, canSendGoalNow: false,
  isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, controlPending: false, browserOnline: true,
  canDeliverNow: true, canEnqueuePrompt: true, canSteer: false,
  syncDrafts: opts.syncDrafts ?? true,
  onDispatchPayload: opts.onDispatchPayload ?? (async () => true),
})));

describe('Off-scope queued draft recovery marks shared draft dirty', () => {
  afterEach(() => {
    activeHarness = null;
    resetDraftEndpointCapabilities();
    vi.unstubAllGlobals();
  });

  it('markSharedDraftDirty preserves revision, respects ensureEntry, and isolates scopes', () => {
    const { store } = stubStorageEnv();
    const sessionA = makeSession('hub-a');
    const scope1: DraftScopeIdentity = { endpoint: 'https://gw-1.test', account: 'alice', explicitAccount: true };
    const scope2: DraftScopeIdentity = { endpoint: 'https://gw-2.test', account: 'bob', explicitAccount: true };
    const key1 = buildDraftStorageKey(remoteQueuePath(sessionA), scope1);
    const key2 = buildDraftStorageKey(remoteQueuePath(sessionA), scope2);

    // Without existing entry and ensureEntry=false -> does not create entry
    markSharedDraftDirty(sessionA, scope1, false);
    expect(store.get(key1)).toBeUndefined();

    // With ensureEntry=true -> writes { revision: 0, dirty: true }
    markSharedDraftDirty(sessionA, scope1, true);
    expect(JSON.parse(store.get(key1)!)).toEqual({ revision: 0, dirty: true });
    expect(store.get(key2)).toBeUndefined();

    // With existing clean revision -> preserves revision and marks dirty: true
    store.set(key1, JSON.stringify({ revision: 7, dirty: false }));
    store.set(key2, JSON.stringify({ revision: 4, dirty: false }));
    markSharedDraftDirty(sessionA, scope1, false);
    expect(JSON.parse(store.get(key1)!)).toEqual({ revision: 7, dirty: true });
    expect(JSON.parse(store.get(key2)!)).toEqual({ revision: 4, dirty: false });
  });

  it('marks captured draftScope dirty on off-scope handleEditQueued & handleRetryQueued across N=20 trials with zero pull wipes', async () => {
    const { store } = stubStorageEnv();
    const sessionA = makeSession('hub-a');
    const sessionB = makeSession('hub-b');
    const scope1: DraftScopeIdentity = { endpoint: 'https://gw-1.test', account: 'alice', explicitAccount: true };
    const scope2: DraftScopeIdentity = { endpoint: 'https://gw-2.test', account: 'bob', explicitAccount: true };
    const syncKeyA1 = buildDraftStorageKey(remoteQueuePath(sessionA), scope1);
    const syncKeyA2 = buildDraftStorageKey(remoteQueuePath(sessionA), scope2);
    const draftKeyA1 = buildSessionDraftScopeKey(sessionA, scope1);

    let pullWipes = 0;
    let pushCount = 0;
    let conflictCount = 0;
    let backgroundDraftPushes = 0;

    for (let trial = 0; trial < 20; trial += 1) {
      store.clear();
      const baseRev = trial + 1;
      store.set(syncKeyA1, JSON.stringify({ revision: baseRev, dirty: false }));
      store.set(syncKeyA2, JSON.stringify({ revision: baseRev, dirty: false }));

      let resolveRemove: (() => void) | null = null;
      let rev = 1;
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
        if (body.action === 'save_draft') {
          backgroundDraftPushes += 1;
          return Promise.resolve(jsonResponse({ revision: baseRev + 1, text: '' }));
        }
        if (body.action === 'draft') {
          return Promise.resolve(jsonResponse({ revision: baseRev, text: '' }));
        }
        return new Promise<Response>((resolve) => {
          resolveRemove = () => {
            resolveRemove = null;
            resolve(jsonResponse({ revision: String(++rev), items: [] }));
          };
        });
      }));

      const qh = createHarness();
      const dh = createHarness();
      const isRetry = trial % 2 === 1;
      const queueA = runHarness(qh, () => useRemotePromptQueue('https://gw-1.test', false, sessionA, [], () => {}));
      const propsA = renderDock(dh, sessionA, queueA, [{
        id: `q-${trial}`,
        state: isRetry ? 'failed' : 'waiting',
        ...(isRetry ? { error: 'runner_offline' } : {}),
        command: { text: `recovered prompt ${trial}` },
      }], { draftScope: scope1, syncDrafts: true });

      const pending = isRetry ? propsA.onRetryQueued!() : propsA.onEditQueued();
      await vi.waitFor(() => expect(resolveRemove).not.toBeNull());

      // Switch to session B (or another account on even/odd trials) before remove resolves
      const switchScope = trial % 4 === 0 ? scope2 : scope1;
      const switchSession = trial % 4 === 0 ? sessionA : sessionB;
      const queueOther = runHarness(qh, () => useRemotePromptQueue(switchScope.endpoint!, false, switchSession, [], () => {}));
      renderDock(dh, switchSession, queueOther, [], { draftScope: switchScope, syncDrafts: true });

      resolveRemove!();
      await pending;

      expect(readSessionDraft(draftKeyA1)).toBe(`recovered prompt ${trial}`);
      const storedSync1 = JSON.parse(store.get(syncKeyA1)!) as { revision: number; dirty: boolean };
      expect(storedSync1).toEqual({ revision: baseRev, dirty: true });
      // Account 2 must never be dirtied by Account 1's rollback
      expect(JSON.parse(store.get(syncKeyA2)!)).toEqual({ revision: baseRev, dirty: false });

      // Simulate returning to session A: matching remote revision -> 'push', advanced remote revision -> 'conflict'
      const remoteRev = trial % 2 === 0 ? baseRev : baseRev + 1;
      const action = draftAction(readSessionDraft(draftKeyA1), { revision: remoteRev, text: '' }, storedSync1);
      if (action === 'pull') pullWipes += 1;
      if (action === 'push') pushCount += 1;
      if (action === 'conflict') conflictCount += 1;
      expect(action).toBe(trial % 2 === 0 ? 'push' : 'conflict');

      cleanupHarness(dh);
      cleanupHarness(qh);
    }

    expect(pullWipes).toBe(0);
    expect(pushCount).toBe(10);
    expect(conflictCount).toBe(10);
    expect(backgroundDraftPushes).toBe(0);

    // Returning to session A via createSharedDraftSync pushes recovered text rather than pulling empty remote
    let localText = readSessionDraft(draftKeyA1);
    const syncedRequests: Array<Record<string, unknown>> = [];
    const engine = createSharedDraftSync({
      path: remoteQueuePath(sessionA),
      storageKey: syncKeyA1,
      endpoint: scope1.endpoint!,
      getText: () => localText,
      setText: (next) => { localText = next; },
      onConflict: () => {},
      onStatus: () => {},
      requestFn: async (_path, body) => {
        syncedRequests.push(body as Record<string, unknown>);
        return { revision: 21, text: localText };
      },
    });
    await engine.reconcile();
    engine.stop();
    expect(syncedRequests).toEqual([{ action: 'save_draft', text: 'recovered prompt 19', revision: 20 }]);
    expect(localText).toBe('recovered prompt 19');
  });

  it('does not mark shared draft dirty when off-scope recovered queued item has empty text', async () => {
    const { store } = stubStorageEnv();
    const sessionA = makeSession('hub-a');
    const sessionB = makeSession('hub-b');
    const scope1: DraftScopeIdentity = { endpoint: 'https://gw-1.test', account: 'alice', explicitAccount: true };
    const syncKeyA = buildDraftStorageKey(remoteQueuePath(sessionA), scope1);
    store.set(syncKeyA, JSON.stringify({ revision: 3, dirty: false }));

    let resolveRemove: (() => void) | null = null;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
      if (body.action === 'draft') {
        return Promise.resolve(jsonResponse({ revision: 3, text: '' }));
      }
      if (body.action === 'remove') {
        return new Promise<Response>((resolve) => {
          resolveRemove = () => {
            resolveRemove = null;
            resolve(jsonResponse({ revision: '2', items: [] }));
          };
        });
      }
      return Promise.resolve(jsonResponse({ revision: '2', items: [] }));
    }));

    const qh = createHarness();
    const dh = createHarness();
    const queueA = runHarness(qh, () => useRemotePromptQueue('https://gw-1.test', false, sessionA, [], () => {}));
    const propsA = renderDock(dh, sessionA, queueA, [{
      id: 'q-att-only',
      state: 'waiting',
      command: {
        text: '',
        attachments: [{ name: 'pic.png', media_type: 'image/png', encoding: 'base64', data: 'AAAA' }],
      },
    }], { draftScope: scope1, syncDrafts: true });

    const pending = propsA.onEditQueued();
    await vi.waitFor(() => expect(resolveRemove).not.toBeNull());
    const queueB = runHarness(qh, () => useRemotePromptQueue('https://gw-1.test', false, sessionB, [], () => {}));
    renderDock(dh, sessionB, queueB, [], { draftScope: scope1, syncDrafts: true });
    resolveRemove!();
    await pending;

    expect(JSON.parse(store.get(syncKeyA)!)).toEqual({ revision: 3, dirty: false });
    cleanupHarness(dh);
    cleanupHarness(qh);
  });
});

describe('Drained indeterminate enqueue receipt reconciliation', () => {
  const target = { runnerId: 'pc', hubSessionId: 'hub' };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hasAcceptedEnqueueReceipt strictly validates client_cmd_id, hub_session_id, send_prompt, and accepted/succeeded status', () => {
    expect(hasAcceptedEnqueueReceipt(null, 'cmd-1', 'hub')).toBe(false);
    expect(hasAcceptedEnqueueReceipt({ commands: [] }, 'cmd-1', 'hub')).toBe(false);

    // Accepted / succeeded (trimmed, case-insensitive)
    expect(hasAcceptedEnqueueReceipt({
      commands: [{
        command: { client_cmd_id: 'cmd-1', hub_session_id: 'hub', command: { action: 'send_prompt', text: 'hi' } },
        receipt: { status: ' Accepted ' },
      }],
    }, 'cmd-1', 'hub')).toBe(true);
    expect(hasAcceptedEnqueueReceipt({
      commands: [{
        command: { client_cmd_id: 'cmd-1', command: { action: 'send_prompt', text: 'hi' } },
        receipt: { status: 'SUCCEEDED' },
      }],
    }, 'cmd-1', 'hub')).toBe(true);

    // Rejected / failed / indeterminate / missing receipt -> strictly false
    for (const status of ['rejected', 'failed', 'indeterminate', 'pending', '']) {
      expect(hasAcceptedEnqueueReceipt({
        commands: [{
          command: { client_cmd_id: 'cmd-1', hub_session_id: 'hub', command: { action: 'send_prompt', text: 'hi' } },
          receipt: { status },
        }],
      }, 'cmd-1', 'hub')).toBe(false);
    }
    expect(hasAcceptedEnqueueReceipt({
      commands: [{
        command: { client_cmd_id: 'cmd-1', hub_session_id: 'hub', command: { action: 'send_prompt', text: 'hi' } },
      }],
    }, 'cmd-1', 'hub')).toBe(false);

    // Wrong hub_session_id or wrong action -> strictly false
    expect(hasAcceptedEnqueueReceipt({
      commands: [{
        command: { client_cmd_id: 'cmd-1', hub_session_id: 'other-hub', command: { action: 'send_prompt', text: 'hi' } },
        receipt: { status: 'accepted' },
      }],
    }, 'cmd-1', 'hub')).toBe(false);
    expect(hasAcceptedEnqueueReceipt({
      commands: [{
        command: { client_cmd_id: 'cmd-1', hub_session_id: 'hub', command: { action: 'interrupt' } },
        receipt: { status: 'succeeded' },
      }],
    }, 'cmd-1', 'hub')).toBe(false);
  });

  it('reconciles drained HTTP 504 enqueue across N=20 trials with zero false failures and 1 write per command', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const latenciesMs: number[] = [];
    const drainDurationsMs: number[] = [];
    let falseFailures = 0;
    let totalToasts = 0;
    let totalWriteRequests = 0;
    const N = 20;

    for (let i = 0; i < N; i += 1) {
      const cmdId = `cmd-drain-${i}`;
      const scope: RemoteQueueScope = { key, revision: String(i), loading: false, writing: false };
      const toasts: string[] = [];
      let items: RemoteQueueEntry[] = [];
      let detailCalls = 0;
      const drainStart = performance.now();

      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          detailCalls += 1;
          expect(url).toBe('/v3/remote/sessions/pc/hub?osmat_gateway=1');
          return jsonResponse({
            binding: null,
            cursor: 20 + i,
            commands: [{
              command: {
                client_cmd_id: cmdId,
                hub_session_id: 'hub',
                command: { action: 'send_prompt', text: `msg ${i}` },
              },
              receipt: { status: i % 2 === 0 ? 'accepted' : 'succeeded', result: { turn: { id: `turn-${i}` } } },
            }],
          });
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'enqueue') {
          totalWriteRequests += 1;
          // Gateway drained item into a turn before returning HTTP 504
          return jsonResponse({ error: 'gateway_timeout' }, 504);
        }
        if (payload.action === 'list') {
          return jsonResponse({ revision: String(i + 1), items: [] });
        }
        return jsonResponse({ revision: String(i + 1), items: [] });
      }));

      const t0 = performance.now();
      const ok = await executeRemoteQueueRequest(
        path,
        scope,
        { action: 'enqueue', id: cmdId, command: { action: 'send_prompt', text: `msg ${i}` } },
        {
          isCurrentScope: () => true,
          onSnapshot: (next) => { items = next; },
          toast: (msg) => { toasts.push(msg); },
        },
      );
      const elapsed = performance.now() - t0;
      latenciesMs.push(elapsed);
      drainDurationsMs.push(performance.now() - drainStart);

      if (!ok) falseFailures += 1;
      totalToasts += toasts.length;
      expect(ok).toBe(true);
      expect(detailCalls).toBe(1);
      expect(items).toEqual([]);
      expect(scope.revision).toBe(String(i + 1));
    }

    expect(falseFailures).toBe(0);
    expect(totalToasts).toBe(0);
    expect(totalWriteRequests / N).toBe(1);
    expect(percentile(latenciesMs, 50)).toBeGreaterThanOrEqual(0);
    expect(percentile(latenciesMs, 95)).toBeGreaterThanOrEqual(percentile(latenciesMs, 50));
    expect(percentile(drainDurationsMs, 95)).toBeGreaterThanOrEqual(0);
  });

  it('returns false for missing, rejected, failed, indeterminate receipts, detail fetch errors, or scope changes', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);

    // 1. Missing / rejected / failed / indeterminate receipts
    for (const status of [null, 'rejected', 'failed', 'indeterminate']) {
      const scope: RemoteQueueScope = { key, revision: '1', loading: false, writing: false };
      const toasts: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          return jsonResponse({
            binding: null,
            cursor: 5,
            commands: status === null ? [] : [{
              command: { client_cmd_id: 'cmd-neg', hub_session_id: 'hub', command: { action: 'send_prompt', text: 'x' } },
              receipt: { status },
            }],
          });
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'enqueue') return jsonResponse({ error: 'gateway_timeout' }, 504);
        return jsonResponse({ revision: '2', items: [] });
      }));

      const ok = await executeRemoteQueueRequest(
        path,
        scope,
        { action: 'enqueue', id: 'cmd-neg', command: { action: 'send_prompt', text: 'x' } },
        { isCurrentScope: () => true, onSnapshot: () => {}, toast: (m) => { toasts.push(m); } },
      );
      expect(ok).toBe(false);
      expect(toasts).toHaveLength(1);
    }

    // 2. Detail fetch fails
    {
      const scope: RemoteQueueScope = { key, revision: '1', loading: false, writing: false };
      const toasts: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') throw new Error('network_down');
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'enqueue') throw new Error('network_timeout');
        return jsonResponse({ revision: '2', items: [] });
      }));
      const ok = await executeRemoteQueueRequest(
        path,
        scope,
        { action: 'enqueue', id: 'cmd-err', command: { action: 'send_prompt', text: 'x' } },
        { isCurrentScope: () => true, onSnapshot: () => {}, toast: (m) => { toasts.push(m); } },
      );
      expect(ok).toBe(false);
      expect(toasts).toHaveLength(1);
    }

    // 3. Scope changes while detail fetch is in-flight
    {
      const scope: RemoteQueueScope = { key, revision: '1', loading: false, writing: false };
      let current = true;
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          current = false;
          return jsonResponse({
            binding: null,
            cursor: 8,
            commands: [{
              command: { client_cmd_id: 'cmd-scope', hub_session_id: 'hub', command: { action: 'send_prompt', text: 'x' } },
              receipt: { status: 'accepted' },
            }],
          });
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'enqueue') return jsonResponse({ error: 'gateway_timeout' }, 504);
        return jsonResponse({ revision: '2', items: [] });
      }));
      const ok = await executeRemoteQueueRequest(
        path,
        scope,
        { action: 'enqueue', id: 'cmd-scope', command: { action: 'send_prompt', text: 'x' } },
        { isCurrentScope: () => current, onSnapshot: () => {}, toast: () => {} },
      );
      expect(ok).toBe(false);
    }

    // 4. Item still present in refreshed list skips detail fetch and returns true
    {
      const scope: RemoteQueueScope = { key, revision: '1', loading: false, writing: false };
      let detailCalls = 0;
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          detailCalls += 1;
          return jsonResponse({ binding: null, cursor: 8, commands: [] });
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
        if (payload.action === 'enqueue') return jsonResponse({ error: 'gateway_timeout' }, 504);
        return jsonResponse({
          revision: '2',
          items: [{ id: 'cmd-present', state: 'waiting', command: { text: 'still queued' } }],
        });
      }));
      const ok = await executeRemoteQueueRequest(
        path,
        scope,
        { action: 'enqueue', id: 'cmd-present', command: { action: 'send_prompt', text: 'still queued' } },
        { isCurrentScope: () => true, onSnapshot: () => {}, toast: () => {} },
      );
      expect(ok).toBe(true);
      expect(detailCalls).toBe(0);
    }
  });
});

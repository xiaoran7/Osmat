/**
 * Behavioral regression tests for status-aware remote queue error classification
 * and shared enqueue outcome guard across submit and retry.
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
import {
  classifyRemoteQueueError,
  recordRemoteEnqueueOutcome,
  remoteQueuePath,
  runRemoteEnqueueWithOutcome,
} from '../src/state/remoteQueueOutcome';
import {
  useRemotePromptQueue,
  type RemoteQueueEntry,
} from '../src/state/useRemotePromptQueue';
import { buildSessionDraftScopeKey } from '../src/state/useSharedDraft';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

const JOURNAL_KEY = 'osmat.remote-inflight-cmds.v1';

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
  return { store };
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

const renderDock = (
  h: HookHarness,
  session: RemoteSessionInfo,
  queue: ReturnType<typeof useRemotePromptQueue>,
  items: RemoteQueueEntry[],
  opts: {
    canDeliverNow?: boolean;
    pushToast?: (message: string) => void;
    onDispatchPayload?: AgentHubComposerDockProps['onDispatchPayload'];
  } = {},
) => findComposerProps(runHarness(h, () => DockComp({
  startingTurn: false, controlPhase: 'controlled',
  queue: { ...queue, items },
  sendSessionCommand: async () => true,
  session,
  sessionScopeKey: buildSessionDraftScopeKey(session),
  runnerLabel: 'pc', modelOptions: [], codexGoal: false, canSendGoalNow: false,
  isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, controlPending: false, browserOnline: true,
  canDeliverNow: opts.canDeliverNow ?? false,
  canEnqueuePrompt: true,
  canSteer: false,
  syncDrafts: false,
  pushToast: opts.pushToast,
  onDispatchPayload: opts.onDispatchPayload ?? (async () => false),
})));

describe('classifyRemoteQueueError and runRemoteEnqueueWithOutcome', () => {
  it('classifies conflict, deterministic 4xx/named codes, and indeterminate failures accurately', () => {
    // Conflict
    expect(classifyRemoteQueueError(Object.assign(new Error('queue_conflict'), { status: 409, code: 'queue_conflict' }))).toBe('conflict');
    expect(classifyRemoteQueueError(Object.assign(new Error('HTTP_409'), { status: 409, code: 'HTTP_409' }))).toBe('conflict');
    expect(classifyRemoteQueueError(Object.assign(new Error('revision_mismatch'), { status: 409, code: 'revision_mismatch' }))).toBe('conflict');
    expect(classifyRemoteQueueError(new Error('queue_conflict'))).toBe('conflict');

    // Named deterministic codes (including HTTP 503 runner_offline and 409 desktop_active)
    const deterministicCodes = [
      'payload_too_large', 'HTTP_413', 'queue_full', 'authentication_required',
      'invalid_request', 'invalid_field', 'command_rejected',
      'session_not_found', 'claude_session_not_found', 'acp_session_not_found', 'antigravity_session_not_found',
      'desktop_active', 'desktop_occupied', 'host_generation_mismatch', 'stale_host_generation',
      'turn_changed', 'runner_offline', 'network_offline',
    ];
    for (const code of deterministicCodes) {
      const status = code === 'runner_offline' ? 503 : code === 'desktop_active' ? 409 : 400;
      expect(classifyRemoteQueueError(Object.assign(new Error(code), { status, code }))).toBe('not_delivered');
    }

    expect(classifyRemoteQueueError(Object.assign(new Error('custom_validation_error'), { status: 400, code: 'custom_validation_error' }))).toBe('not_delivered');
    expect(classifyRemoteQueueError(Object.assign(new Error('gone'), { status: 410, code: 'gone' }))).toBe('not_delivered');
    expect(classifyRemoteQueueError(new Error('HTTP_422'))).toBe('not_delivered');

    expect(classifyRemoteQueueError({ status: 499, code: 'aborted' })).toBe('indeterminate');
    expect(classifyRemoteQueueError(new Error('HTTP_499'))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('internal_error'), { status: 500, code: 'internal_error' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('bad_gateway'), { status: 502, code: 'bad_gateway' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('HTTP_503'), { status: 503, code: 'HTTP_503' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('service_unavailable'), { status: 503, code: 'service_unavailable' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('gateway_timeout'), { status: 504, code: 'gateway_timeout' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('request_timeout'), { status: 408, code: 'request_timeout' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('rate_limited'), { status: 429, code: 'rate_limited' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('INVALID_JSON'), { status: 400, code: 'INVALID_JSON' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('INVALID_JSON'), { status: 200, code: 'INVALID_JSON' }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(new TypeError('Failed to fetch'))).toBe('indeterminate');
    expect(classifyRemoteQueueError(null)).toBe('indeterminate');
  });

  it('runRemoteEnqueueWithOutcome clears stale outcomes before enqueue and returns fresh outcome', async () => {
    const target = { runnerId: 'pc', hubSessionId: 'hub-guard' };
    recordRemoteEnqueueOutcome(remoteQueuePath(target), 'indeterminate');

    const res = await runRemoteEnqueueWithOutcome(target, async () => {
      recordRemoteEnqueueOutcome(remoteQueuePath(target), 'not_delivered');
      return false;
    });
    expect(res).toEqual({ accepted: false, outcome: 'not_delivered' });

    // Stale outcome is cleared when enqueue does not record one
    recordRemoteEnqueueOutcome(remoteQueuePath(target), 'indeterminate');
    const res2 = await runRemoteEnqueueWithOutcome(target, async () => false);
    expect(res2).toEqual({ accepted: false, outcome: undefined });
  });
});

describe('Remote queue outcome classification behavioral regressions', () => {
  afterEach(() => {
    activeHarness = null;
    vi.unstubAllGlobals();
  });

  it('Case A (N=20): named 4xx codes and runner_offline restore drafts, clear inflight journal, and trigger zero extra list probes', async () => {
    const { store } = stubBrowserEnv();
    const cases: Array<{ status: number; body: Record<string, unknown> }> = [
      { status: 400, body: { ok: false, error: 'invalid_request' } },
      { status: 422, body: { ok: false, error: 'command_rejected' } },
      { status: 404, body: { ok: false, error: 'session_not_found' } },
      { status: 409, body: { ok: false, error: 'desktop_active' } },
      { status: 503, body: { ok: false, local_direct: true, error: 'runner_offline' } },
    ];

    let draftWipes = 0;
    let retainedJournalIds = 0;
    let extraListProbes = 0;
    let totalWriteRequests = 0;

    for (let trial = 0; trial < 20; trial += 1) {
      store.clear();
      const session = makeSession(`hub-case-a-${trial}`);
      const scopeKey = buildSessionDraftScopeKey(session);
      const original = `Important draft ${trial}`;
      const rejection = cases[trial % cases.length]!;
      const toasts: string[] = [];

      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
        if (body.action === 'enqueue') {
          totalWriteRequests += 1;
          return jsonResponse(rejection.body, rejection.status);
        }
        if (body.action === 'list') {
          extraListProbes += 1;
          return jsonResponse({ revision: '1', items: [] });
        }
        return jsonResponse({ revision: '1', items: [] });
      }));

      const qh = createHarness();
      const dh = createHarness();
      const queue = runHarness(qh, () => useRemotePromptQueue('https://gw.test', false, session, [], (m) => toasts.push(m)));
      writeSessionDraft(scopeKey, original);
      const props = renderDock(dh, session, queue, [], { canDeliverNow: false, pushToast: (m) => toasts.push(m) });

      await props.onSubmitPrompt({ prompt: original });

      const restored = readSessionDraft(scopeKey);
      if (restored !== original) draftWipes += 1;
      expect(restored).toBe(original);

      const journalRaw = store.get(JOURNAL_KEY);
      const journalEntries = journalRaw ? (JSON.parse(journalRaw) as Record<string, unknown>) : {};
      const remainingCount = Object.keys(journalEntries).length;
      retainedJournalIds += remainingCount;
      expect(remainingCount).toBe(0);
      expect(toasts).toHaveLength(1);

      cleanupHarness(dh);
      cleanupHarness(qh);
    }

    expect(draftWipes).toBe(0);
    expect(retainedJournalIds).toBe(0);
    expect(extraListProbes).toBe(0);
    expect(totalWriteRequests).toBe(20);
  });

  it('Case B (N=20): indeterminate queue retry preserves existing draft, keeps unknown-outcome toast, and reuses clientCmdId on resend', async () => {
    const { store } = stubBrowserEnv();
    const indeterminateErrors: Array<() => Promise<Response>> = [
      () => Promise.resolve(jsonResponse({ error: 'gateway_timeout' }, 504)),
      () => Promise.resolve(jsonResponse({ error: 'internal_error' }, 500)),
      () => Promise.resolve(jsonResponse({ error: 'service_unavailable' }, 503)),
      () => Promise.reject(new TypeError('Failed to fetch')),
    ];

    let draftMutations = 0;
    let toastOverwrites = 0;
    let newCmdIdMints = 0;

    for (let trial = 0; trial < 20; trial += 1) {
      store.clear();
      const session = makeSession(`hub-case-b-${trial}`);
      const scopeKey = buildSessionDraftScopeKey(session);
      const existingDraft = `Unrelated in-progress draft ${trial}`;
      const retriedPrompt = `Failed queued prompt ${trial}`;
      const toasts: string[] = [];
      const enqueueIds: string[] = [];
      let enqueueAttempt = 0;

      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          return jsonResponse({ binding: null, cursor: 1, commands: [] });
        }
        const body = init?.body ? JSON.parse(String(init.body)) as { action?: string; id?: string } : {};
        if (body.action === 'remove') {
          return jsonResponse({ revision: '2', items: [] });
        }
        if (body.action === 'enqueue') {
          if (body.id) enqueueIds.push(body.id);
          enqueueAttempt += 1;
          if (enqueueAttempt === 1) {
            return indeterminateErrors[trial % indeterminateErrors.length]!();
          }
          return jsonResponse({
            revision: '3',
            items: [{ id: body.id ?? 'id', state: 'waiting', command: { text: retriedPrompt } }],
          });
        }
        if (body.action === 'list') {
          return jsonResponse({ revision: '2', items: [] });
        }
        return jsonResponse({ revision: '2', items: [] });
      }));

      const qh = createHarness();
      const dh = createHarness();
      const queue = runHarness(qh, () => useRemotePromptQueue('https://gw.test', false, session, [], (m) => toasts.push(m)));
      writeSessionDraft(scopeKey, existingDraft);
      const failedEntry: RemoteQueueEntry = {
        id: `failed-q-${trial}`,
        state: 'failed',
        error: 'runner_offline',
        command: { text: retriedPrompt },
      };
      const props = renderDock(dh, session, queue, [failedEntry], {
        canDeliverNow: false,
        pushToast: (m) => toasts.push(m),
      });

      await props.onRetryQueued!();

      // Existing composer draft must remain untouched
      if (readSessionDraft(scopeKey) !== existingDraft) draftMutations += 1;
      expect(readSessionDraft(scopeKey)).toBe(existingDraft);

      // Unknown-outcome toast must be preserved and NOT overwritten by retry-failed restoration toast
      const hasRestoreToast = toasts.some((t) => t.includes('恢复到输入框草稿') || t.includes('Restored message'));
      if (hasRestoreToast || toasts.length !== 1) toastOverwrites += 1;
      expect(toasts).toHaveLength(1);
      expect(hasRestoreToast).toBe(false);

      // Persisted clientCmdId must stay in osmat.remote-inflight-cmds.v1 and be reused on resend
      const journalRaw = store.get(JOURNAL_KEY);
      expect(journalRaw).toBeTruthy();
      expect(enqueueIds).toHaveLength(1);
      const firstId = enqueueIds[0]!;

      const resentOk = await queue.enqueue({ prompt: retriedPrompt });
      expect(resentOk).toBe(true);
      expect(enqueueIds).toHaveLength(2);
      if (enqueueIds[1] !== firstId) newCmdIdMints += 1;
      expect(enqueueIds[1]).toBe(firstId);

      cleanupHarness(dh);
      cleanupHarness(qh);
    }

    expect(draftMutations).toBe(0);
    expect(toastOverwrites).toBe(0);
    expect(newCmdIdMints).toBe(0);
  });

  it('deterministic rejection on handleRetryQueued restores prompt to draft and shows retry-failed toast', async () => {
    const { store } = stubBrowserEnv();
    const session = makeSession('hub-retry-det');
    const scopeKey = buildSessionDraftScopeKey(session);
    const toasts: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
      if (body.action === 'remove') {
        return jsonResponse({ revision: '2', items: [] });
      }
      if (body.action === 'enqueue') {
        return jsonResponse({ ok: false, error: 'command_rejected' }, 422);
      }
      return jsonResponse({ revision: '2', items: [] });
    }));

    const qh = createHarness();
    const dh = createHarness();
    const queue = runHarness(qh, () => useRemotePromptQueue('https://gw.test', false, session, [], (m) => toasts.push(m)));
    const failedEntry: RemoteQueueEntry = {
      id: 'failed-q-det',
      state: 'failed',
      error: 'runner_offline',
      command: { text: 'Rejected retry prompt' },
    };
    const props = renderDock(dh, session, queue, [failedEntry], {
      canDeliverNow: false,
      pushToast: (m) => toasts.push(m),
    });

    await props.onRetryQueued!();

    expect(readSessionDraft(scopeKey)).toBe('Rejected retry prompt');
    expect(toasts.some((t) => t.includes('恢复到输入框草稿'))).toBe(true);
    const journalRaw = store.get(JOURNAL_KEY);
    const journalEntries = journalRaw ? (JSON.parse(journalRaw) as Record<string, unknown>) : {};
    expect(Object.keys(journalEntries)).toHaveLength(0);

    cleanupHarness(dh);
    cleanupHarness(qh);
  });
});

/**
 * Behavioral regression tests for unified Remote v3 HTTP 503 pre_delivery
 * classification across direct command dispatch and prompt queue writes.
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
import { classifyRemoteCommandResult, isPreDelivery503 } from '../src/lib/remoteCommandRetry';
import {
  acquireDirectPromptCmdId,
  clearAllInFlightCmdJournal,
  clearDirectPromptCmdId,
  hasDirectPromptCmdId,
  readQueueRetryJournalEntries,
} from '../src/lib/remoteInFlightJournal';
import { classifyRemoteQueueError } from '../src/state/remoteQueueOutcome';
import { formatRemoteQueueError, useRemotePromptQueue } from '../src/state/useRemotePromptQueue';
import { buildSessionDraftScopeKey } from '../src/state/useSharedDraft';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

const SERVER_PRE_DELIVERY_CODES = [
  'daemon_starting',
  'host_queue_timeout',
  'host_queue_full',
  'host_not_running',
  'host_unreachable',
  'runner_not_running',
  'local_runner_unavailable',
] as const;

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

describe('isPreDelivery503 and direct command classification', () => {
  afterEach(() => {
    clearAllInFlightCmdJournal();
    vi.unstubAllGlobals();
  });

  it('classifies all 7 server PRE_DELIVERY_LOCAL_ERROR_CODES, uppercase AGENTHUB_NOT_CONFIGURED, and custom 503 pre_delivery: true as not_delivered', () => {
    const cases: Array<{ code: string; payload?: Record<string, unknown> }> = [
      ...SERVER_PRE_DELIVERY_CODES.map((code) => ({ code })),
      { code: 'AGENTHUB_NOT_CONFIGURED' },
      { code: 'runner_offline' },
      { code: 'custom_pre_delivery_reason', payload: { ok: false, pre_delivery: true, error: 'custom_pre_delivery_reason' } },
    ];

    for (const tc of cases) {
      expect(isPreDelivery503(503, [tc.code], tc.payload)).toBe(true);
      const classified = classifyRemoteCommandResult({
        result: {
          ok: false,
          status: 503,
          data: null,
          errorCode: tc.code,
          errorMessage: tc.code,
          errorPayload: tc.payload,
        },
        command: { action: 'send_prompt', text: 'hello' },
        hubSessionId: 'hub_1',
        clientCmdId: `cmd_${tc.code}`,
        deliveredQuestionId: () => undefined,
      });
      expect(classified.ok).toBe(false);
      expect(classified.outcome).toBe('not_delivered');
      expect(classified.errorCode).toBe(tc.code);
    }
  });

  it('keeps generic 503 without pre_delivery: true and proxy 502/504 as indeterminate, and never bypasses non-503 status rules', () => {
    expect(isPreDelivery503(503, ['upstream_503'], { ok: false, error: 'upstream_503' })).toBe(false);
    expect(isPreDelivery503(502, ['host_queue_full'], { pre_delivery: true })).toBe(false);
    expect(isPreDelivery503(504, ['host_queue_timeout'], { pre_delivery: true })).toBe(false);
    expect(isPreDelivery503(429, ['host_queue_full'], { pre_delivery: true })).toBe(false);
    expect(isPreDelivery503(499, ['host_queue_full'], { pre_delivery: true })).toBe(false);
    expect(isPreDelivery503(409, ['queue_conflict'], { pre_delivery: true })).toBe(false);

    for (const [status, code, expected] of [
      [503, 'upstream_503', 'indeterminate'],
      [502, 'host_queue_full', 'indeterminate'],
      [504, 'host_queue_timeout', 'indeterminate'],
      [429, 'rate_limited', 'indeterminate'],
      [499, 'client_closed', 'indeterminate'],
      [409, 'queue_conflict', 'failed'],
      [400, 'invalid_request', 'failed'],
    ] as const) {
      const classified = classifyRemoteCommandResult({
        result: {
          ok: false,
          status,
          data: null,
          errorCode: code,
          errorPayload: status === 503 ? { ok: false, error: code } : { ok: false, pre_delivery: true, error: code },
        },
        command: { action: 'send_prompt', text: 'hello' },
        hubSessionId: 'hub_1',
        clientCmdId: `cmd_${status}_${code}`,
        deliveredQuestionId: () => undefined,
      });
      expect(classified.outcome).toBe(expected);
    }
  });

  it('clears remoteInFlightJournal on direct pre-delivery 503 so draft restoration is not blocked', () => {
    stubBrowserEnv();
    for (const code of SERVER_PRE_DELIVERY_CODES) {
      const hubSessionId = `hub_direct_${code}`;
      const cmd = { action: 'send_prompt', text: 'restore me' };
      const cmdId = acquireDirectPromptCmdId('pc', hubSessionId, cmd, () => `cmd_${code}`);
      expect(hasDirectPromptCmdId('pc', hubSessionId)).toBe(true);

      const classified = classifyRemoteCommandResult({
        result: {
          ok: false,
          status: 503,
          data: null,
          errorCode: code,
          errorPayload: { ok: false, local_direct: true, pre_delivery: true, error: code },
        },
        command: cmd,
        hubSessionId,
        clientCmdId: cmdId,
        deliveredQuestionId: () => undefined,
      });
      expect(classified.outcome).toBe('not_delivered');
      if (classified.outcome !== 'indeterminate') {
        clearDirectPromptCmdId('pc', hubSessionId, cmdId);
      }
      expect(hasDirectPromptCmdId('pc', hubSessionId)).toBe(false);
    }
  });
});

describe('remote queue pre-delivery 503 classification, journal cleanup, single-RPC failure, draft restore, and copy', () => {
  afterEach(() => {
    activeHarness = null;
    clearAllInFlightCmdJournal();
    vi.unstubAllGlobals();
  });

  it('classifies all 7 server codes, uppercase AGENTHUB_NOT_CONFIGURED, and custom 503 pre_delivery: true as not_delivered while preserving control boundaries', () => {
    for (const code of SERVER_PRE_DELIVERY_CODES) {
      expect(classifyRemoteQueueError(Object.assign(new Error(code), { status: 503, code }))).toBe('not_delivered');
      expect(classifyRemoteQueueError(Object.assign(new Error(code.toUpperCase()), { status: 503, code: code.toUpperCase() }))).toBe('not_delivered');
    }
    expect(classifyRemoteQueueError(Object.assign(new Error('AGENTHUB_NOT_CONFIGURED'), { status: 503, code: 'AGENTHUB_NOT_CONFIGURED' }))).toBe('not_delivered');
    expect(classifyRemoteQueueError(Object.assign(new Error('custom_503'), {
      status: 503,
      code: 'custom_503',
      payload: { ok: false, pre_delivery: true, error: 'custom_503' },
    }))).toBe('not_delivered');

    // Control cases: generic 503 and non-503 statuses keep existing semantics
    expect(classifyRemoteQueueError(Object.assign(new Error('upstream_503'), {
      status: 503,
      code: 'upstream_503',
      payload: { ok: false, error: 'upstream_503' },
    }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('bad_gateway'), {
      status: 502,
      code: 'bad_gateway',
      payload: { pre_delivery: true },
    }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('gateway_timeout'), {
      status: 504,
      code: 'gateway_timeout',
      payload: { pre_delivery: true },
    }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('queue_conflict'), {
      status: 409,
      code: 'queue_conflict',
      payload: { pre_delivery: true },
    }))).toBe('conflict');
    expect(classifyRemoteQueueError(Object.assign(new Error('rate_limited'), {
      status: 429,
      code: 'rate_limited',
      payload: { pre_delivery: true },
    }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('aborted'), {
      status: 499,
      code: 'aborted',
      payload: { pre_delivery: true },
    }))).toBe('indeterminate');
    expect(classifyRemoteQueueError(Object.assign(new Error('INVALID_JSON'), {
      status: 503,
      code: 'INVALID_JSON',
      payload: { pre_delivery: true },
    }))).toBe('indeterminate');
  });

  it('formats clear Chinese and English copy for all pre-delivery codes instead of generic fallback', () => {
    const genericZh = formatRemoteQueueError('unrecognized_error_code', false);
    const genericEn = formatRemoteQueueError('unrecognized_error_code', true);
    const preDeliveryCodes = [
      ...SERVER_PRE_DELIVERY_CODES,
      'AGENTHUB_NOT_CONFIGURED',
      'HOST_QUEUE_FULL',
    ];
    for (const code of preDeliveryCodes) {
      const zh = formatRemoteQueueError(code, false);
      const en = formatRemoteQueueError(code, true);
      expect(zh).not.toBe(genericZh);
      expect(en).not.toBe(genericEn);
      expect(zh.length).toBeGreaterThan(0);
      expect(en.length).toBeGreaterThan(0);
    }
  });

  it('fails queue enqueue in a single RPC on pre-delivery 503, clears queueRetryJournal, restores composer draft, and keeps generic 503 indeterminate', async () => {
    const { store } = stubBrowserEnv();
    const cases: Array<{ body: Record<string, unknown>; expectedNotGeneric: boolean }> = [
      ...SERVER_PRE_DELIVERY_CODES.map((code) => ({
        body: { ok: false, local_direct: true, pre_delivery: true, error: code, message: code },
        expectedNotGeneric: true,
      })),
      { body: { ok: false, error: 'AGENTHUB_NOT_CONFIGURED' }, expectedNotGeneric: true },
      { body: { ok: false, pre_delivery: true, error: 'custom_local_pre_delivery' }, expectedNotGeneric: false },
    ];

    const genericZh = formatRemoteQueueError('unrecognized_error_code', false);

    for (const [idx, tc] of cases.entries()) {
      store.clear();
      const session = makeSession(`hub-pre-delivery-${idx}`);
      const scopeKey = buildSessionDraftScopeKey(session);
      const original = `Draft preserved ${idx}`;
      const toasts: string[] = [];
      const calls: Array<{ method: string; action?: string }> = [];

      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
        calls.push({ method, action: body.action });
        if (body.action === 'enqueue') {
          return jsonResponse(tc.body, 503);
        }
        return jsonResponse({ revision: '1', items: [] });
      }));

      const qh = createHarness();
      const dh = createHarness();
      const queue = runHarness(qh, () => useRemotePromptQueue('https://gw.test', false, session, [], (m) => toasts.push(m)));
      writeSessionDraft(scopeKey, original);
      const props = findComposerProps(runHarness(dh, () => DockComp({
        startingTurn: false, controlPhase: 'controlled',
        queue: { ...queue, items: [] },
        sendSessionCommand: async () => true,
        session,
        sessionScopeKey: scopeKey,
        runnerLabel: 'pc', modelOptions: [], codexGoal: false, canSendGoalNow: false,
        isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, controlPending: false, browserOnline: true,
        canDeliverNow: false, canEnqueuePrompt: true, canSteer: false, syncDrafts: false,
        pushToast: (m) => toasts.push(m),
        onDispatchPayload: async () => false,
      })));

      await props.onSubmitPrompt({ prompt: original });

      // Single RPC: only the enqueue POST, zero list/detail reconcile calls
      expect(calls).toEqual([{ method: 'POST', action: 'enqueue' }]);
      // Journal cleared
      expect(readQueueRetryJournalEntries('https://gw.test')).toEqual([]);
      // Draft restored
      expect(readSessionDraft(scopeKey)).toBe(original);
      // Toast shown
      expect(toasts).toHaveLength(1);
      if (tc.expectedNotGeneric) {
        expect(toasts[0]).not.toBe(genericZh);
      }

      cleanupHarness(dh);
      cleanupHarness(qh);
    }

    // Control: generic 503 upstream_503 without pre_delivery: true stays indeterminate, reconciles, and keeps journal
    store.clear();
    const ctrlSession = makeSession('hub-control-503');
    const ctrlScopeKey = buildSessionDraftScopeKey(ctrlSession);
    const ctrlCalls: Array<{ method: string; action?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) as { action?: string } : {};
      ctrlCalls.push({ method, action: body.action });
      if (method === 'GET') return jsonResponse({ binding: null, cursor: 1, commands: [] });
      if (body.action === 'list') return jsonResponse({ revision: '1', items: [] });
      return jsonResponse({ ok: false, error: 'upstream_503' }, 503);
    }));
    const qhCtrl = createHarness();
    const dhCtrl = createHarness();
    const ctrlQueue = runHarness(qhCtrl, () => useRemotePromptQueue('https://gw.test', false, ctrlSession, [], () => {}));
    writeSessionDraft(ctrlScopeKey, 'Control draft');
    const ctrlProps = findComposerProps(runHarness(dhCtrl, () => DockComp({
      startingTurn: false, controlPhase: 'controlled',
      queue: { ...ctrlQueue, items: [] },
      sendSessionCommand: async () => true,
      session: ctrlSession,
      sessionScopeKey: ctrlScopeKey,
      runnerLabel: 'pc', modelOptions: [], codexGoal: false, canSendGoalNow: false,
      isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, controlPending: false, browserOnline: true,
      canDeliverNow: false, canEnqueuePrompt: true, canSteer: false, syncDrafts: false,
      onDispatchPayload: async () => false,
    })));
    await ctrlProps.onSubmitPrompt({ prompt: 'Control draft' });
    expect(ctrlCalls).toEqual([
      { method: 'POST', action: 'enqueue' },
      { method: 'POST', action: 'list' },
      { method: 'GET', action: undefined },
    ]);
    expect(readQueueRetryJournalEntries('https://gw.test')).toHaveLength(1);
    cleanupHarness(dhCtrl);
    cleanupHarness(qhCtrl);
  });
});

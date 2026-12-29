/**
 * Regression tests for client snapshot-first disconnect reconciliation and strict early-EOF handling.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => {
      let val = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [val, (next: T | ((prev: T) => T)) => { val = typeof next === 'function' ? (next as (prev: T) => T)(val) : next; }];
    },
  };
});

import { inspectCanonicalSnapshotCompletion } from '../src/state/productRunSnapshotCompletion';
import { reconcileDetachedRunDisconnect } from '../src/state/productRunDisconnectReconciler';
import { DEFAULT_PRODUCT_SETTINGS, streamProductRun, type StreamProductRunParams } from '../src/state/productSseClient';
import { setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import type { ActiveStreamingRun, LastRunOutcome, QueuedFollowUpItem } from '../src/types/product';

const encoder = new TextEncoder();

function makeEntry(overrides: Partial<SessionTreeEntry> & Pick<SessionTreeEntry, 'id' | 'kind'>): SessionTreeEntry {
  return {
    parentId: null,
    timestamp: '2026-12-28T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    ...overrides,
  };
}

function makeSession(entries: SessionTreeEntry[], activeLeafId?: string | null, sessionId = 'sess-reconcile'): PersistentChatSession {
  return {
    sessionId,
    title: 'Disconnect Reconcile Chat',
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    ...(activeLeafId !== undefined ? { activeLeafId } : {}),
    entries,
    todos: [],
  };
}

function makeSseResponse(chunks: string[], headers: Record<string, string> = {}, errorAfterChunks?: Error): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]!));
        return;
      }
      if (errorAfterChunks) controller.error(errorAfterChunks);
      else controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubBrowserWindow() {
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', protocol: 'http:', pathname: '/', search: '', hash: '' },
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  });
}

function makeActionsHarness(initialSession: PersistentChatSession, queuedItems: QueuedFollowUpItem[] = []) {
  let sessions: PersistentChatSession[] = [initialSession];
  let streamingRun: ActiveStreamingRun | null = null;
  let lastRunAborted = false;
  let lastRunOutcome: LastRunOutcome | undefined;
  let queuedBySession: Record<string, QueuedFollowUpItem[]> = queuedItems.length > 0
    ? { [initialSession.sessionId]: queuedItems }
    : {};
  const toasts: string[] = [];
  const nextSendCalls: Array<{ text?: string; sid?: string; queuedId?: string }> = [];

  const sessionsRef = { current: sessions };
  const streamingRunRef = { current: streamingRun as ActiveStreamingRun | null };
  const queuedBySessionRef = { current: queuedBySession };
  const runAbortRef = { current: null as AbortController | null };
  const manualAbortedRef = { current: false };
  const sendPromptRef = {
    current: vi.fn(async (text?: string, sid?: string, opts?: { queuedId?: string }) => {
      nextSendCalls.push({ text, sid, queuedId: opts?.queuedId });
      return true;
    }),
  };

  const deps: ProductRunActionsDeps = {
    connectionMode: 'server-hub',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
    models: [],
    selectedWorkspacePath: '/ws',
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    selectedModelId: 'gpt-5.4',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    effortLevel: '',
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    pendingApproval: null,
    pendingApprovals: [],
    setPendingApprovals: vi.fn(),
    setActivePageState: vi.fn(),
    setSessions: (next) => {
      sessions = typeof next === 'function' ? next(sessions) : next;
      sessionsRef.current = sessions;
    },
    setStreamingRun: (next) => {
      streamingRun = typeof next === 'function' ? next(streamingRun) : next;
      streamingRunRef.current = streamingRun;
    },
    setLastRunAborted: (next) => { lastRunAborted = typeof next === 'function' ? next(lastRunAborted) : next; },
    setLastRunOutcome: (next) => { lastRunOutcome = typeof next === 'function' ? next(lastRunOutcome) : next; },
    setQueuedBySession: (next) => {
      queuedBySession = typeof next === 'function' ? next(queuedBySession) : next;
      queuedBySessionRef.current = queuedBySession;
    },
    setCheckpoints: vi.fn(),
    setCompiledPrompt: vi.fn(),
    setActiveSessionId: vi.fn(),
    enqueuePrompt: vi.fn(),
    removeQueuedPrompt: vi.fn((id: string) => {
      const next: Record<string, QueuedFollowUpItem[]> = {};
      for (const [k, items] of Object.entries(queuedBySessionRef.current)) {
        const kept = items.filter((it) => it.id !== id);
        if (kept.length > 0) next[k] = kept;
      }
      queuedBySession = next;
      queuedBySessionRef.current = next;
    }),
    pushToast: (msg: string) => { toasts.push(msg); },
    refreshAgentHub: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    activeSessionIdRef: { current: initialSession.sessionId },
    sessionsRef,
    streamingRunRef,
    queuedBySessionRef,
    runAbortRef,
    manualAbortedRef,
    startingRunRef: { current: false },
    runEpochRef: { current: 0 },
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef: { current: new Set<string>() },
    sendPromptRef,
  };

  return {
    actions: useProductRunActions(deps),
    getSessions: () => sessions,
    getLastRunAborted: () => lastRunAborted,
    getLastRunOutcome: () => lastRunOutcome,
    getQueued: () => queuedBySession[initialSession.sessionId] ?? [],
    toasts,
    nextSendCalls,
  };
}

beforeEach(() => {
  stubBrowserWindow();
  setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('inspectCanonicalSnapshotCompletion pure structural helper', () => {
  it('does not settle a disconnected turn using the next user’s reply', () => {
    const sent = makeEntry({ id: 'sent', kind: 'user', parentId: null, content: 'first' });
    const next = makeEntry({ id: 'next', kind: 'user', parentId: sent.id, content: 'second' });
    const answer = makeEntry({ id: 'answer', kind: 'assistant', parentId: next.id, content: 'second reply' });
    const canonical = makeSession([sent, next, answer], answer.id);
    expect(inspectCanonicalSnapshotCompletion({ canonical, adoptedUserEntryId: sent.id }).status).toBe('none');
    expect(inspectCanonicalSnapshotCompletion({ canonical, adoptedUserEntryId: next.id }).status).toBe('completed');
  });

  it('returns completed for a new non-error assistant entry on the active branch', () => {
    const u1 = makeEntry({ id: 'u1', kind: 'user', parentId: null, content: 'turn 1' });
    const a1 = makeEntry({ id: 'a1', kind: 'assistant', parentId: 'u1', content: 'reply 1' });
    const u2 = makeEntry({ id: 'u2_srv', kind: 'user', parentId: 'a1', content: 'turn 2' });
    const a2 = makeEntry({ id: 'a2_srv', kind: 'assistant', parentId: 'u2_srv', content: 'reply 2' });
    const canonical = makeSession([u1, a1, u2, a2], 'a2_srv');

    const res = inspectCanonicalSnapshotCompletion({
      canonical,
      preRunEntryIds: new Set(['u1', 'a1']),
      userEntry: makeEntry({ id: 'run_local_user', kind: 'user', parentId: 'a1', content: 'turn 2' }),
      adoptedUserEntryId: 'u2_srv',
      activeLeafId: 'a1',
    });

    expect(res).toEqual({ status: 'completed', assistantEntry: a2 });
  });

  it('matches structurally when adoptedUserEntryId is absent and detects server-persisted isError replies', () => {
    const u1 = makeEntry({ id: 'u1', kind: 'user', parentId: null, content: 'hello' });
    const a1Err = makeEntry({ id: 'a1_err', kind: 'assistant', parentId: 'u1', content: 'Upstream 502', isError: true });
    const canonical = makeSession([u1, a1Err], 'a1_err');

    const res = inspectCanonicalSnapshotCompletion({
      canonical,
      preRunEntryIds: new Set(),
      userEntry: makeEntry({ id: 'client_tmp_user', kind: 'user', parentId: null, content: 'hello' }),
    });

    expect(res).toEqual({ status: 'error', assistantEntry: a1Err });
  });

  it('returns none when the active branch has no final assistant reply, only a tool-calling turn, or no baseline', () => {
    const u1 = makeEntry({ id: 'u1', kind: 'user', parentId: null, content: 'hi' });
    const aTool = makeEntry({
      id: 'a_tool', kind: 'assistant', parentId: 'u1', content: '',
      toolCalls: [{ id: 'tc1', name: 'read_file', arguments: {} }],
    });
    const canonicalToolOnly = makeSession([u1, aTool], 'a_tool');

    expect(inspectCanonicalSnapshotCompletion({
      canonical: canonicalToolOnly,
      preRunEntryIds: new Set(),
      adoptedUserEntryId: 'u1',
    })).toEqual({ status: 'none' });

    const canonicalUserOnly = makeSession([u1], 'u1');
    expect(inspectCanonicalSnapshotCompletion({
      canonical: canonicalUserOnly,
      preRunEntryIds: new Set(),
      adoptedUserEntryId: 'u1',
    })).toEqual({ status: 'none' });

    const aDone = makeEntry({ id: 'a_done', kind: 'assistant', parentId: 'u1', content: 'done' });
    const canonicalDone = makeSession([u1, aDone], 'a_done');
    expect(inspectCanonicalSnapshotCompletion({ canonical: canonicalDone })).toEqual({ status: 'none' });

    // Inactive branch should not count as completed on the active branch.
    const uOther = makeEntry({ id: 'u_other', kind: 'user', parentId: null, content: 'other' });
    const canonicalInactive = makeSession([u1, aDone, uOther], 'u_other');
    expect(inspectCanonicalSnapshotCompletion({
      canonical: canonicalInactive,
      preRunEntryIds: new Set(),
      adoptedUserEntryId: 'u1',
    })).toEqual({ status: 'none' });
  });

  it('detects completion after activeLeafId for reattach without userEntry', () => {
    const u1 = makeEntry({ id: 'u1', kind: 'user', parentId: null, content: 'q1' });
    const a1 = makeEntry({ id: 'a1', kind: 'assistant', parentId: 'u1', content: 'done' });
    const canonical = makeSession([u1, a1], 'a1');

    expect(inspectCanonicalSnapshotCompletion({
      canonical,
      preRunEntryIds: new Set(['u1']),
      activeLeafId: 'u1',
    })).toEqual({ status: 'completed', assistantEntry: a1 });
  });
});

describe('streamProductRun strict early-EOF handling', () => {
  it('throws an explicit incomplete-stream error on clean EOF before run_start without x-osmat-run-id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => makeSseResponse([])));

    const params: StreamProductRunParams = {
      connectionMode: 'server-hub',
      streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
      runId: 'run-early-eof',
      sessionId: 'sess-eof',
      prompt: 'hello',
      modelId: 'gpt-5.4',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      effort: '',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
      models: [],
      signal: new AbortController().signal,
      onEvent: () => {},
    };

    await expect(streamProductRun(params)).rejects.toThrow('SSE stream ended before completion');
  });
});

describe('snapshot-first disconnect reconciliation in sendPrompt and reattachActiveSessionRun', () => {
  it('settles sendPrompt as completed with zero toasts, single session fetch, and unpaused queue after 404 reconnect', async () => {
    const u0 = makeEntry({ id: 'u0', kind: 'user', parentId: null, content: 'earlier' });
    const a0 = makeEntry({ id: 'a0', kind: 'assistant', parentId: 'u0', content: 'earlier reply' });
    const initialSession = makeSession([u0, a0], 'a0', 'sess-1');
    const canonicalDone = makeSession([
      u0,
      a0,
      makeEntry({ id: 'u1_srv', kind: 'user', parentId: 'a0', content: 'next question' }),
      makeEntry({ id: 'a1_srv', kind: 'assistant', parentId: 'u1_srv', content: 'final canonical answer' }),
    ], 'a1_srv', 'sess-1');

    let sessionFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/runs/stream')) {
        return makeSseResponse(
          [
            `id: 1\nevent: run_start\ndata: ${JSON.stringify({
              type: 'run_start', runId: 'run-404-done', sessionId: 'sess-1', userEntryId: 'u1_srv',
              modelId: 'gpt-5.4', resolvedMode: 'pi-sovereign', executionPlane: 'cloud-hub', timestamp: '2026-12-28T00:00:01.000Z',
            })}\n\n`,
            `id: 2\nevent: text_delta\ndata: ${JSON.stringify({
              type: 'text_delta', runId: 'run-404-done', sessionId: 'sess-1', turn: 1, delta: 'partial',
            })}\n\n`,
          ],
          { 'X-Osmat-Run-Id': 'run-404-done', 'X-Osmat-Session-Id': 'sess-1' },
          new Error('socket hang up'),
        );
      }
      if (url.includes('/v1/runs/run-404-done/events')) {
        return makeJsonResponse({ ok: false, error: 'run_not_found' }, 404);
      }
      if (url.includes('/v1/runs/active')) {
        return makeJsonResponse({ runs: [] }, 200);
      }
      if (url.includes('/v1/sessions/sess-1')) {
        sessionFetches += 1;
        return makeJsonResponse({ session: canonicalDone }, 200);
      }
      return makeJsonResponse({ ok: true }, 200);
    }));

    const queued: QueuedFollowUpItem = {
      id: 'q-next', sessionId: 'sess-1', text: 'follow up prompt', createdAt: 1,
    };
    const harness = makeActionsHarness(initialSession, [queued]);
    await harness.actions.sendPrompt('next question', 'sess-1');

    expect(harness.getLastRunOutcome()).toBe('completed');
    expect(harness.toasts).toEqual([]);
    expect(sessionFetches).toBe(1);
    expect(harness.getSessions()[0]?.activeLeafId).toBe('a1_srv');
    expect(harness.getSessions()[0]?.entries.at(-1)?.content).toBe('final canonical answer');
    expect(harness.nextSendCalls).toEqual([{ text: 'follow up prompt', sid: 'sess-1', queuedId: 'q-next' }]);
    expect(harness.getQueued().every((item) => !item.paused)).toBe(true);
  });

  it('settles as error and pauses queue when canonical snapshot contains an isError assistant entry', async () => {
    const u0 = makeEntry({ id: 'u0', kind: 'user', parentId: null, content: 'earlier' });
    const initialSession = makeSession([u0], 'u0', 'sess-err');
    const canonicalErr = makeSession([
      u0,
      makeEntry({ id: 'u1_srv', kind: 'user', parentId: 'u0', content: 'run fail' }),
      makeEntry({ id: 'a1_err', kind: 'assistant', parentId: 'u1_srv', content: 'Provider 500', isError: true }),
    ], 'a1_err', 'sess-err');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/runs/stream')) {
        return makeSseResponse(
          [
            `id: 1\nevent: run_start\ndata: ${JSON.stringify({
              type: 'run_start', runId: 'run-srv-err', sessionId: 'sess-err', userEntryId: 'u1_srv',
              modelId: 'gpt-5.4', resolvedMode: 'pi-sovereign', executionPlane: 'cloud-hub', timestamp: '2026-12-28T00:00:01.000Z',
            })}\n\n`,
          ],
          { 'X-Osmat-Run-Id': 'run-srv-err', 'X-Osmat-Session-Id': 'sess-err' },
          new Error('ECONNRESET'),
        );
      }
      if (url.includes('/v1/runs/run-srv-err/events')) return makeJsonResponse({ ok: false, error: 'run_not_found' }, 404);
      if (url.includes('/v1/runs/active')) return makeJsonResponse({ runs: [] }, 200);
      if (url.includes('/v1/sessions/sess-err')) return makeJsonResponse({ session: canonicalErr }, 200);
      return makeJsonResponse({ ok: true }, 200);
    }));

    const queued: QueuedFollowUpItem = { id: 'q-err', sessionId: 'sess-err', text: 'do not run', createdAt: 1 };
    const harness = makeActionsHarness(initialSession, [queued]);
    await harness.actions.sendPrompt('run fail', 'sess-err');

    expect(harness.getLastRunOutcome()).toBe('error');
    expect(harness.nextSendCalls).toEqual([]);
    expect(harness.getQueued()[0]?.paused).toBe(true);
  });

  it('settles as error, emits toast, and pauses queue on early clean EOF without x-osmat-run-id when no reply persisted', async () => {
    const u0 = makeEntry({ id: 'u0', kind: 'user', parentId: null, content: 'earlier' });
    const initialSession = makeSession([u0], 'u0', 'sess-early');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/runs/stream')) return makeSseResponse([]);
      if (url.includes('/v1/runs/active')) return makeJsonResponse({ runs: [] }, 200);
      if (url.includes('/v1/sessions/sess-early')) return makeJsonResponse({ session: initialSession }, 200);
      return makeJsonResponse({ ok: true }, 200);
    }));

    const queued: QueuedFollowUpItem = { id: 'q-early', sessionId: 'sess-early', text: 'queued after eof', createdAt: 1 };
    const harness = makeActionsHarness(initialSession, [queued]);
    await harness.actions.sendPrompt('prompt before eof', 'sess-early');

    expect(harness.getLastRunOutcome()).toBe('error');
    expect(harness.toasts.length).toBe(1);
    expect(harness.toasts[0]).toContain('SSE stream ended before completion');
    expect(harness.nextSendCalls).toEqual([]);
    expect(harness.getQueued()[0]?.paused).toBe(true);
  });

  it('settles as error and pauses queue when canonical snapshot fetch fails', async () => {
    const u0 = makeEntry({ id: 'u0', kind: 'user', parentId: null, content: 'earlier' });
    const initialSession = makeSession([u0], 'u0', 'sess-snap-fail');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/runs/stream')) return makeSseResponse([], { 'X-Osmat-Run-Id': 'run-sf' }, new Error('reset'));
      if (url.includes('/v1/runs/run-sf/events')) return makeJsonResponse({ ok: false }, 404);
      if (url.includes('/v1/runs/active')) return makeJsonResponse({ runs: [] }, 200);
      if (url.includes('/v1/sessions/sess-snap-fail')) return makeJsonResponse({ ok: false, error: 'internal' }, 500);
      return makeJsonResponse({ ok: true }, 200);
    }));

    const queued: QueuedFollowUpItem = { id: 'q-sf', sessionId: 'sess-snap-fail', text: 'paused item', createdAt: 1 };
    const harness = makeActionsHarness(initialSession, [queued]);
    await harness.actions.sendPrompt('will fail snapshot', 'sess-snap-fail');

    expect(harness.getLastRunOutcome()).toBe('error');
    expect(harness.toasts.length).toBe(1);
    expect(harness.nextSendCalls).toEqual([]);
    expect(harness.getQueued()[0]?.paused).toBe(true);
  });

  it('applies snapshot-first completion reconciliation in reattachActiveSessionRun without redundant session fetches', async () => {
    const u1 = makeEntry({ id: 'u1', kind: 'user', parentId: null, content: 'running turn' });
    const initialSession = makeSession([u1], 'u1', 'sess-reattach');
    const canonicalDone = makeSession([
      u1,
      makeEntry({ id: 'a1', kind: 'assistant', parentId: 'u1', content: 'finished while reattaching' }),
    ], 'a1', 'sess-reattach');

    let activeCalls = 0;
    let sessionFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/active')) {
        activeCalls += 1;
        return activeCalls === 1
          ? makeJsonResponse({
            runs: [{ runId: 'run-re-1', sessionId: 'sess-reattach', startedAt: '2026-12-28T00:00:00.000Z', finished: false, lastSeq: 1 }],
          })
          : makeJsonResponse({ runs: [] });
      }
      if (url.includes('/v1/runs/run-re-1/events')) {
        return makeJsonResponse({ ok: false, error: 'run_not_found' }, 404);
      }
      if (url.includes('/v1/sessions/sess-reattach')) {
        sessionFetches += 1;
        return makeJsonResponse({ session: canonicalDone });
      }
      return makeJsonResponse({ ok: true });
    }));

    const queued: QueuedFollowUpItem = { id: 'q-re', sessionId: 'sess-reattach', text: 'next after reattach', createdAt: 1 };
    const harness = makeActionsHarness(initialSession, [queued]);
    await harness.actions.reattachActiveSessionRun('sess-reattach');

    expect(harness.getLastRunOutcome()).toBe('completed');
    expect(harness.toasts).toEqual([]);
    expect(sessionFetches).toBe(1);
    expect(harness.getSessions()[0]?.activeLeafId).toBe('a1');
    expect(harness.nextSendCalls).toEqual([{ text: 'next after reattach', sid: 'sess-reattach', queuedId: 'q-re' }]);
  });

  it('keeps reconcileDetachedRunDisconnect returning resolvedSawRunError=false on confirmed snapshot completion', async () => {
    const u1 = makeEntry({ id: 'u1', kind: 'user', parentId: null, content: 'hi' });
    const a1 = makeEntry({ id: 'a1', kind: 'assistant', parentId: 'u1', content: 'ok' });
    const canonical = makeSession([u1, a1], 'a1', 'sess-direct');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/active')) return makeJsonResponse({ runs: [] });
      if (url.includes('/v1/sessions/sess-direct')) return makeJsonResponse({ session: canonical });
      return makeJsonResponse({ ok: true });
    }));

    const pushToast = vi.fn();
    const appendErrorTextIfEmpty = vi.fn();
    const cancelPendingDelta = vi.fn();
    const finalizeTail = vi.fn();
    const setLastRunOutcome = vi.fn();

    const res = await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4390',
      sessionId: 'sess-direct',
      runIds: ['r-direct'],
      myEpoch: 1,
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      signal: new AbortController().signal,
      sawTerminal: false,
      sawRunError: false,
      streamError: new Error('socket hang up'),
      processor: { cancelPendingDelta, finalizeTail, appendErrorTextIfEmpty },
      streamingRunRef: { current: null },
      runAbortRef: { current: null },
      setStreamingRun: vi.fn(),
      setLastRunOutcome,
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast,
      preRunEntryIds: new Set(),
      userEntry: u1,
      adoptedUserEntryId: 'u1',
      activeLeafId: null,
    });

    expect(res.keepActiveState).toBe(false);
    expect(res.snapshotOutcome).toBe('completed');
    expect(res.resolvedSawRunError).toBe(false);
    expect(res.canonicalSnapshot).toEqual(canonical);
    expect(setLastRunOutcome).toHaveBeenCalledWith('completed');
    expect(pushToast).not.toHaveBeenCalled();
    expect(appendErrorTextIfEmpty).not.toHaveBeenCalled();
    expect(cancelPendingDelta).toHaveBeenCalledTimes(1);
    expect(finalizeTail).not.toHaveBeenCalled();
  });
});

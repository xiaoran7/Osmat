/**
 * Regression tests for HTTP 410 `replay_gap` on finished vs active runs.
 * Author: Tanner
 */
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setStreamingDeltaSnapshot } from '../src/state/ephemeralStores';
import { setActiveConnectionInfo, resetActiveConnectionInfo } from '../src/state/productBootstrapConn';
import {
  reconcileDetachedRunDisconnect,
  resyncSessionSnapshotOnReplayGap,
} from '../src/state/productRunDisconnectReconciler';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import {
  attachActiveProductRunStream,
  streamProductRun,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import type { ReplayGapInfo } from '../src/state/productSseReplayRecovery';
import type { ActiveStreamingRun, LastRunOutcome } from '../src/types/product';

const encoder = new TextEncoder();

function sseFrame(id: number, event: string, data: Record<string, unknown>): Uint8Array {
  return encoder.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function makeSseResponse(chunks: Uint8Array[], headers: Record<string, string> = {}): Response {
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!);
        return;
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

function makeEntry(id: string, parentId: string | null, kind: SessionTreeEntry['kind'], content: string): SessionTreeEntry {
  return {
    id,
    parentId,
    kind,
    timestamp: '2026-12-28T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    content,
  };
}

function makeSession(entries: SessionTreeEntry[]): PersistentChatSession {
  return {
    sessionId: 'sess-finished-gap',
    title: 'Finished Gap Session',
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'gpt-5.4',
    agentId: 'osmat',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    entries,
    todos: [],
  };
}

describe('HTTP 410 replay_gap finished run handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setStreamingDeltaSnapshot(null);
    resetActiveConnectionInfo();
  });

  it('exits attachActiveProductRunStream cleanly after one snapshot resync when replay_gap reports finished: true', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json(
        {
          ok: false,
          error: 'replay_gap',
          resyncRequired: true,
          runId: 'run-done-gap',
          afterSeq: 12,
          oldestRetainedSeq: 200,
          latestSeq: 1224,
          finished: true,
        },
        { status: 410 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const gapInfos: ReplayGapInfo[] = [];
    const seenEventIds: number[] = [];
    const events: NormalizedRunStreamEvent[] = [];

    const completed = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-done-gap/events?after=12',
      sessionId: 'sess-finished-gap',
      modelId: 'gpt-5.4',
      signal: new AbortController().signal,
      initialLastSeq: 12,
      onEvent: (ev) => events.push(ev),
      onEventId: (seq) => seenEventIds.push(seq),
      onReplayGap: async (info) => {
        gapInfos.push(info);
      },
    });

    expect(completed).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(gapInfos).toEqual([
      {
        runId: 'run-done-gap',
        afterSeq: 12,
        latestSeq: 1224,
        oldestRetainedSeq: 200,
        nextSeq: 1224,
        resyncAttempt: 1,
        finished: true,
      },
    ]);
    expect(seenEventIds).toEqual([1224]);
    expect(events).toEqual([]);
  });

  it('fails closed when onReplayGap throws even if replay_gap reports finished: true', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json(
        {
          ok: false,
          error: 'replay_gap',
          resyncRequired: true,
          runId: 'run-done-fail',
          afterSeq: 0,
          oldestRetainedSeq: 100,
          latestSeq: 1124,
          finished: true,
        },
        { status: 410 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const seenEventIds: number[] = [];
    const completed = await attachActiveProductRunStream({
      eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-done-fail/events?after=0',
      sessionId: 'sess-finished-gap',
      modelId: 'gpt-5.4',
      signal: new AbortController().signal,
      onEvent: () => {},
      onEventId: (seq) => seenEventIds.push(seq),
      onReplayGap: async () => {
        throw new Error('canonical snapshot hydration failed');
      },
    });

    expect(completed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenEventIds).toEqual([]);
  });

  it('continues resync-and-reattach for active runs when finished is false or omitted', async () => {
    for (const finishedField of [{ finished: false }, {}]) {
      const urls: string[] = [];
      const gapFlags: Array<boolean | undefined> = [];
      const events: NormalizedRunStreamEvent[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          urls.push(String(input));
          if (urls.length === 1) {
            return Response.json(
              {
                ok: false,
                error: 'replay_gap',
                resyncRequired: true,
                runId: 'run-active-gap',
                afterSeq: 0,
                oldestRetainedSeq: 50,
                latestSeq: 1074,
                ...finishedField,
              },
              { status: 410 },
            );
          }
          return makeSseResponse([
            sseFrame(1075, 'run_done', {
              type: 'run_done',
              runId: 'run-active-gap',
              sessionId: 'sess-finished-gap',
              turnsExecuted: 1,
              resolvedModel: 'gpt-5.4',
            }),
          ]);
        }),
      );

      const completed = await attachActiveProductRunStream({
        eventsUrl: 'http://127.0.0.1:4390/v1/runs/run-active-gap/events?after=0',
        sessionId: 'sess-finished-gap',
        modelId: 'gpt-5.4',
        signal: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
        onReplayGap: async (info) => {
          gapFlags.push(info.finished);
        },
      });

      expect(completed).toBe(true);
      expect(gapFlags).toEqual([false]);
      expect(urls).toEqual([
        'http://127.0.0.1:4390/v1/runs/run-active-gap/events?after=0',
        'http://127.0.0.1:4390/v1/runs/run-active-gap/events?after=1074',
      ]);
      expect(events.map((e) => e.type)).toEqual(['run_done']);
    }
  });

  it.each([false, true])('reconciles a finished replay gap without an interruption toast (isError=%s)', async (isError) => {
    setActiveConnectionInfo({
      mode: 'server-hub',
      hubOrigin: 'http://127.0.0.1:4390',
      label: 'test-hub',
    });
    const initialUser = makeEntry('u1', null, 'user', 'hello');
    const canonicalAssistant = { ...makeEntry('a1', 'u1', 'assistant', 'final canonical answer'), isError };
    let sessions = [makeSession([initialUser])];
    const sessionsRef = { current: sessions };
    const setSessions = vi.fn(
      (next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
        sessions = typeof next === 'function' ? next(sessions) : next;
        sessionsRef.current = sessions;
      },
    );
    const runEpochRef = { current: 1 };
    const manualAbortedRef = { current: false };
    const deletedSessionIdsRef = { current: new Set<string>() };
    const streamingRunRef = {
      current: {
        runId: 'run-stream-gap',
        sessionId: 'sess-finished-gap',
        startedAtMs: Date.now(),
        thinkingText: '',
        assistantText: '',
        activeTools: [],
        todos: [],
      } as ActiveStreamingRun | null,
    };
    const runAbortRef = { current: null as AbortController | null };
    const setStreamingRun = vi.fn((next: ActiveStreamingRun | null | ((prev: ActiveStreamingRun | null) => ActiveStreamingRun | null)) => {
      streamingRunRef.current = typeof next === 'function' ? next(streamingRunRef.current) : next;
    });
    const pushToast = vi.fn();
    let lastOutcome: LastRunOutcome | null = null;

    const processor = createRunStreamEventProcessor(
      {
        activeSessionIdRef: { current: 'sess-finished-gap' },
        promptCompileSeqRef: { current: 0 },
        liveEntriesRef: { current: [initialUser] },
        sessionsRef,
        streamingRunRef,
        runEpochRef,
        manualAbortedRef,
        deletedSessionIdsRef,
        setSessions,
        setStreamingRun,
        setLastRunAborted: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt: vi.fn(),
        setPendingApprovals: vi.fn(),
        pushToast,
      },
      {
        sid: 'sess-finished-gap',
        initialRunId: 'run-stream-gap',
        myEpoch: 1,
        initialModel: 'gpt-5.4',
        initialMode: 'pi-sovereign',
        initialEntries: [initialUser],
        promptScopeKey: 'scope-1',
      },
    );

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith('/v1/runs/stream')) {
          return makeSseResponse(
            [
              sseFrame(1, 'run_start', {
                type: 'run_start',
                runId: 'run-stream-gap',
                sessionId: 'sess-finished-gap',
                mode: 'pi-sovereign',
                modelId: 'gpt-5.4',
              }),
              sseFrame(2, 'text_delta', {
                type: 'text_delta',
                runId: 'run-stream-gap',
                sessionId: 'sess-finished-gap',
                turn: 1,
                delta: 'partial ',
              }),
            ],
            { 'X-Osmat-Run-Id': 'run-stream-gap', 'X-Osmat-Session-Id': 'sess-finished-gap' },
          );
        }
        if (url.includes('/v1/runs/run-stream-gap/events')) {
          return Response.json(
            {
              ok: false,
              error: 'replay_gap',
              resyncRequired: true,
              runId: 'run-stream-gap',
              afterSeq: 2,
              oldestRetainedSeq: 200,
              latestSeq: 1224,
              finished: true,
            },
            { status: 410 },
          );
        }
        if (url.includes('/v1/sessions/sess-finished-gap')) {
          return Response.json({ session: makeSession([initialUser, canonicalAssistant]) });
        }
        if (url.includes('/v1/runs/active')) {
          return Response.json({ runs: [] });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const abortCtrl = new AbortController();
    let sawTerminal = false;
    let streamError: unknown = null;
    try {
      await streamProductRun({
        connectionMode: 'server-hub',
        streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
        runId: 'run-stream-gap',
        sessionId: 'sess-finished-gap',
        prompt: 'hello',
        modelId: 'gpt-5.4',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
        settings: {
          upstreamBaseUrl: 'https://example.invalid',
          upstreamApiKey: '',
          startInstruction: '',
        } as Parameters<typeof streamProductRun>[0]['settings'],
        hostCapabilities: {} as Parameters<typeof streamProductRun>[0]['hostCapabilities'],
        models: [],
        signal: abortCtrl.signal,
        onReplayGap: async (info) => {
          await resyncSessionSnapshotOnReplayGap({
            connectionMode: 'server-hub',
            baseUrl: 'http://127.0.0.1:4390',
            sessionId: 'sess-finished-gap',
            runIds: ['run-stream-gap'],
            myEpoch: 1,
            runEpochRef,
            deletedSessionIdsRef,
            signal: abortCtrl.signal,
            setSessions,
            pausePendingDelta: processor.pausePendingDelta,
            resyncFromSnapshot: processor.resyncFromSnapshot,
            finishedCheck: info.finished ? { preRunEntryIds: new Set<string>(), userEntry: initialUser } : undefined,
            upsertApproval: vi.fn(),
            clearRunApproval: vi.fn(),
          });
          if (info.finished && 1 === runEpochRef.current && !abortCtrl.signal.aborted) sawTerminal = true;
        },
        onEvent: (ev) => {
          if (ev.type === 'run_done' || ev.type === 'run_error') sawTerminal = true;
          processor.handleEvent(ev);
        },
      });
    } catch (err) {
      streamError = err;
    }

    expect(streamError).toBeNull();
    expect(sawTerminal).toBe(true);
    expect(requestedUrls.filter((u) => u.includes('/events'))).toHaveLength(1);

    const reconciled = await reconcileDetachedRunDisconnect({
      connectionMode: 'server-hub',
      baseUrl: 'http://127.0.0.1:4390',
      sessionId: 'sess-finished-gap',
      runIds: ['run-stream-gap'],
      myEpoch: 1,
      runEpochRef,
      manualAbortedRef,
      deletedSessionIdsRef,
      signal: abortCtrl.signal,
      sawTerminal,
      sawRunError: processor.getState().sawRunError,
      streamError,
      processor,
      streamingRunRef,
      runAbortRef,
      setStreamingRun,
      setLastRunAborted: vi.fn(),
      setLastRunOutcome: (o) => { lastOutcome = o; },
      upsertApproval: vi.fn(),
      clearRunApproval: vi.fn(),
      pushToast,
    });

    expect(reconciled.keepActiveState).toBe(false);
    expect(lastOutcome).toBe(isError ? 'error' : 'completed');
    expect(reconciled.sawRunError).toBe(isError);
    expect(pushToast).not.toHaveBeenCalled();
    expect(sessions[0]?.entries.map((e) => e.content)).toEqual(['hello', 'final canonical answer']);
  });
});

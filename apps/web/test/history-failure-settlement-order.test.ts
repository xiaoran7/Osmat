import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';

const { reactHarness, streamState } = await vi.hoisted(async () => {
  const { createReactHookHarness } = await import('./helpers/reactHookHarness');
  return {
    reactHarness: createReactHookHarness(),
    streamState: { onFrame: null as ((frame: RemoteEventEnvelope) => void) | null },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/agentHubPreload')>();
  return {
    ...actual,
    createRemotePreloader: () => ({
      resync: vi.fn(),
      clear: vi.fn(),
      update: vi.fn(),
      warm: vi.fn(),
      accept: vi.fn(),
      waitInFlight: vi.fn(async () => false),
    }),
  };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (_cursor: number, onFrame: (frame: RemoteEventEnvelope) => void) => {
      streamState.onFrame = onFrame;
      return () => {
        if (streamState.onFrame === onFrame) streamState.onFrame = null;
      };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { settleFailedTurn } from '../src/lib/remoteTurnRetry';
import { useAgentHubStore } from '../src/state/useAgentHubStore';

const RUNNER_ID = 'pc';
const PROVIDER_SID = '01234567-1234-4321-9123-123456789abc';
const WORKSPACE = '/repo';

function stubBrowserGlobals() {
  vi.stubGlobal('window', {
    location: {
      href: 'https://osmat.example.test/',
      hostname: 'osmat.example.test',
      protocol: 'https:',
      origin: 'https://osmat.example.test',
      port: '',
      pathname: '/',
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
  });
  vi.stubGlobal('document', { hidden: false, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal('navigator', { onLine: true });
}

function makeQuotaFailureEvent(hubSessionId: string, turnId: string, cursor: number): RemoteEventEnvelope {
  return {
    runner_id: RUNNER_ID,
    cursor,
    payload: {
      type: 'event',
      hub_session_id: hubSessionId,
      event: {
        kind: 'error',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            turnId,
            willRetry: false,
            error: {
              codexErrorInfo: { usageLimitReached: { httpStatusCode: 429 } },
              message: 'No credits left',
            },
          },
        },
      },
    },
  };
}

function makeTurnFailedEvent(hubSessionId: string, turnId: string, cursor: number): RemoteEventEnvelope {
  return {
    runner_id: RUNNER_ID,
    cursor,
    payload: {
      type: 'event',
      hub_session_id: hubSessionId,
      event: {
        kind: 'turn/failed',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            turnId,
            error: { message: 'Turn failed cleanly' },
          },
        },
      },
    },
  };
}

function makeBinding(
  hubSessionId: string,
  executionState: string,
  currentTurnId: string | null,
  overrides: Record<string, unknown> = {},
) {
  return {
    hub_session_id: hubSessionId,
    provider_session_id: PROVIDER_SID,
    host_generation: 'gen-1',
    workspace_path: WORKSPACE,
    control_connected: true,
    execution_state: executionState,
    current_turn_id: currentTurnId,
    ...overrides,
  };
}

describe('useAgentHubStore settles history failure before applying bindings', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T10:00:00Z'));
    clearCachedRemoteSessionEvents();
    stubBrowserGlobals();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearCachedRemoteSessionEvents();
  });

  it('preserves failedTurnId on history refresh when idle detail binding cursor >= failure cursor', async () => {
    const hubSessionId = 'hub-refresh-failure';
    let snapshotState: { cursor: number; executionState: string; currentTurnId: string | null } = {
      cursor: 10,
      executionState: 'idle',
      currentTurnId: null,
    };
    let detailSettled = false;
    const quotaEvent = makeQuotaFailureEvent(hubSessionId, 'turn-1', 15);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(`/v3/remote/runners/${RUNNER_ID}/commands`) && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { client_cmd_id: string };
        return Response.json({
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: { turn: { id: 'turn-1' } },
          },
        });
      }
      const pathname = new URL(url, 'https://hub.example.test').pathname;
      if (pathname === '/v3/remote/events') {
        return Response.json({
          events: detailSettled ? [quotaEvent] : [],
          next_cursor: detailSettled ? 15 : 10,
          cursor: detailSettled ? 20 : 10,
          has_more: false,
          truncated: false,
        });
      }
      if (pathname === `/v3/remote/sessions/${RUNNER_ID}/${hubSessionId}`) {
        return Response.json({
          provider: 'codex',
          cursor: detailSettled ? 20 : 10,
          binding: makeBinding(hubSessionId, 'idle', null),
          commands: [],
        });
      }
      if (pathname === '/v3/remote/sessions') {
        return Response.json({
          ok: true,
          cursor: snapshotState.cursor,
          runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1' }],
          sessions: [{
            runner_id: RUNNER_ID,
            hub_session_id: hubSessionId,
            provider: 'codex',
            online: true,
            binding: makeBinding(hubSessionId, snapshotState.executionState, snapshotState.currentTurnId),
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'auth-refresh-failure',
      initialTarget: { runnerId: RUNNER_ID, hubSessionId },
      onToast: () => {},
    }));
    const flush = async () => {
      await vi.advanceTimersByTimeAsync(0);
      mounted.rerender();
    };

    try {
      await flush();
      expect(mounted.get().activeSession?.executionState).toBe('idle');

      // Send an optimistic prompt whose turn-1 is accepted, then fails with quota error before echo.
      const sent = await mounted.get().sendOptimisticPrompt('first prompt');
      await flush();
      expect(sent).toBe(true);
      expect(mounted.get().activeSession?.currentTurnId).toBe('turn-1');
      expect(mounted.get().activeItems).toMatchObject([
        { kind: 'user', text: 'first prompt', optimisticStatus: 'sent' },
      ]);

      // History refresh returns settled idle binding at cursor 20 (>= failure cursor 15) + quota error at cursor 15.
      detailSettled = true;
      await mounted.get().refreshActiveHistory(true);
      await flush();

      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'idle',
        currentTurnId: null,
        failedTurnId: 'turn-1',
        bindingCursor: 20,
      });

      // Un-echoed optimistic prompt clears optimisticStatus and renders before the error notice.
      const items = mounted.get().activeItems;
      expect(items.length).toBe(2);
      expect(items[0]).toMatchObject({ kind: 'user', text: 'first prompt' });
      expect(items[0]?.optimisticStatus).toBeUndefined();
      expect(items[1]).toMatchObject({ id: 'err:turn-1', kind: 'system' });

      // Stale running snapshot for turn-1 cannot resurrect the failed turn.
      snapshotState = { cursor: 22, executionState: 'running', currentTurnId: 'turn-1' };
      await mounted.get().refreshSnapshot({ silent: true });
      await flush();
      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'failed',
        currentTurnId: null,
        failedTurnId: 'turn-1',
      });

      // A genuinely newer turn (turn-2) starts normally and clears failedTurnId.
      snapshotState = { cursor: 25, executionState: 'running', currentTurnId: 'turn-2' };
      await mounted.get().refreshSnapshot({ silent: true });
      await flush();
      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'running',
        currentTurnId: 'turn-2',
      });
      expect(mounted.get().activeSession?.failedTurnId).toBeUndefined();
    } finally {
      mounted.unmount();
    }
  });

  it('preserves failedTurnId on preload adoption when idle bindingSnapshot cursor >= failure cursor', async () => {
    const hubA = 'hub-other';
    const hubB = 'hub-preload-failure';
    let snapshotState: { cursor: number; executionState: string; currentTurnId: string | null } = {
      cursor: 10,
      executionState: 'idle',
      currentTurnId: null,
    };
    const errorNoticeEvent = makeQuotaFailureEvent(hubB, 'turn-1', 14);
    const failureEvent = makeTurnFailedEvent(hubB, 'turn-1', 15);
    let hubBDetailFetches = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(`/v3/remote/runners/${RUNNER_ID}/commands`) && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { client_cmd_id: string };
        return Response.json({
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: { turn: { id: 'turn-1' } },
          },
        });
      }
      const pathname = new URL(url, 'https://hub.example.test').pathname;
      if (pathname === '/v3/remote/events') {
        return Response.json({ events: [], next_cursor: 10, cursor: 10, has_more: false, truncated: false });
      }
      if (pathname === `/v3/remote/sessions/${RUNNER_ID}/${hubB}`) {
        hubBDetailFetches += 1;
        return Response.json({
          provider: 'codex',
          cursor: 10,
          binding: makeBinding(hubB, 'idle', null),
          commands: [],
        });
      }
      if (pathname === `/v3/remote/sessions/${RUNNER_ID}/${hubA}`) {
        return Response.json({
          provider: 'codex',
          cursor: 10,
          binding: makeBinding(hubA, 'idle', null),
          commands: [],
        });
      }
      if (pathname === '/v3/remote/sessions') {
        return Response.json({
          ok: true,
          cursor: snapshotState.cursor,
          runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1' }],
          sessions: [
            {
              runner_id: RUNNER_ID,
              hub_session_id: hubA,
              title: 'Session A',
              provider: 'codex',
              online: true,
              binding: makeBinding(hubA, 'idle', null),
            },
            {
              runner_id: RUNNER_ID,
              hub_session_id: hubB,
              title: 'Session B',
              provider: 'codex',
              online: true,
              binding: makeBinding(hubB, snapshotState.executionState, snapshotState.currentTurnId),
            },
          ],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'auth-preload-failure',
      initialTarget: { runnerId: RUNNER_ID, hubSessionId: hubB },
      onToast: () => {},
    }));
    const flush = async () => {
      await vi.advanceTimersByTimeAsync(0);
      mounted.rerender();
    };

    try {
      await flush();
      // Send an optimistic prompt for hubB so turn-1 is running and un-echoed.
      const sent = await mounted.get().sendOptimisticPrompt('preload prompt');
      await flush();
      expect(sent).toBe(true);
      expect(mounted.get().activeSession?.currentTurnId).toBe('turn-1');

      // Switch away to hubA while hubB's turn-1 is still tracked as running.
      mounted.get().selectRemoteSession(RUNNER_ID, hubA);
      mounted.rerender();
      await flush();
      expect(mounted.get().activeTarget?.hubSessionId).toBe(hubA);

      // Populate preload cache for hubB with settled idle bindingSnapshot at cursor 20 and turn/failed at cursor 15.
      setCachedRemoteSessionEvents(RUNNER_ID, hubB, [errorNoticeEvent, failureEvent], 15, {
        commands: [],
        direct: false,
        cursorMeta: { cursor: 15, lastPolledGlobalCursor: 20 },
        bindingSnapshot: {
          runnerId: RUNNER_ID,
          binding: makeBinding(hubB, 'idle', null),
          provider: 'codex',
          cursor: 20,
          requestedAt: Date.now(),
        },
      });

      const fetchesBeforeAdopt = hubBDetailFetches;
      // Re-open hubB; refreshActiveHistory({ opening: true }) adopts the preloaded entry without refetching detail.
      mounted.get().selectRemoteSession(RUNNER_ID, hubB);
      mounted.rerender();
      await flush();
      expect(hubBDetailFetches).toBe(fetchesBeforeAdopt);

      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'idle',
        currentTurnId: null,
        failedTurnId: 'turn-1',
        bindingCursor: 20,
      });

      // Un-echoed optimistic prompt clears optimisticStatus and renders before the error notice.
      const items = mounted.get().activeItems;
      expect(items.length).toBe(2);
      expect(items[0]).toMatchObject({ kind: 'user', text: 'preload prompt' });
      expect(items[0]?.optimisticStatus).toBeUndefined();
      expect(items[1]).toMatchObject({ id: 'err:turn-1', kind: 'system' });

      // Stale running snapshot for turn-1 stays failed.
      snapshotState = { cursor: 22, executionState: 'running', currentTurnId: 'turn-1' };
      await mounted.get().refreshSnapshot({ silent: true });
      await flush();
      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'failed',
        currentTurnId: null,
        failedTurnId: 'turn-1',
      });

      // Newer turn-2 starts normally and clears failedTurnId.
      snapshotState = { cursor: 25, executionState: 'running', currentTurnId: 'turn-2' };
      await mounted.get().refreshSnapshot({ silent: true });
      await flush();
      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'running',
        currentTurnId: 'turn-2',
      });
      expect(mounted.get().activeSession?.failedTurnId).toBeUndefined();
    } finally {
      mounted.unmount();
    }
  });

  function mountDelayedRefreshStore(opts: {
    hubSessionId: string;
    authFingerprint: string;
    initialBinding?: Record<string, unknown>;
    settledBinding: Record<string, unknown>;
    settledCursor: number;
    failureEvent: RemoteEventEnvelope;
    onSettledEvents?: () => Promise<void> | void;
  }) {
    let settled = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(`/v3/remote/runners/${RUNNER_ID}/commands`) && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { client_cmd_id: string };
        return Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-1' } } },
        });
      }
      const pathname = new URL(url, 'https://hub.example.test').pathname;
      if (pathname === '/v3/remote/events') {
        if (settled) await opts.onSettledEvents?.();
        return Response.json({
          events: settled ? [opts.failureEvent] : [],
          next_cursor: settled ? opts.failureEvent.cursor : 10,
          cursor: settled ? opts.settledCursor : 10,
          has_more: false,
          truncated: false,
        });
      }
      if (pathname === `/v3/remote/sessions/${RUNNER_ID}/${opts.hubSessionId}`) {
        return Response.json({
          provider: 'codex',
          cursor: settled ? opts.settledCursor : 10,
          binding: makeBinding(opts.hubSessionId, 'idle', null, settled ? opts.settledBinding : opts.initialBinding),
          commands: [],
        });
      }
      if (pathname === '/v3/remote/sessions') {
        return Response.json({
          ok: true,
          cursor: 10,
          runners: [{ runner_id: RUNNER_ID, online: true, host_generation: 'gen-1' }],
          sessions: [{
            runner_id: RUNNER_ID,
            hub_session_id: opts.hubSessionId,
            title: String(opts.initialBinding?.title ?? 'Initial title'),
            provider: 'codex',
            online: true,
            binding: makeBinding(opts.hubSessionId, 'idle', null, opts.initialBinding),
          }],
        });
      }
      return Response.json({ ok: true });
    }));
    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: opts.authFingerprint,
      initialTarget: { runnerId: RUNNER_ID, hubSessionId: opts.hubSessionId },
      onToast: () => {},
    }));
    const flush = async () => {
      await vi.advanceTimersByTimeAsync(0);
      mounted.rerender();
    };
    return { mounted, flush, setSettled: (next: boolean) => { settled = next; } };
  }

  it('applies control_connected=false and updated title on delayed history refresh when detail cursor > failure cursor (BUG 1a)', async () => {
    const hubSessionId = 'hub-bug-1a';
    const { mounted, flush, setSettled } = mountDelayedRefreshStore({
      hubSessionId,
      authFingerprint: 'auth-bug-1a',
      initialBinding: { title: 'Initial title' },
      settledBinding: { control_connected: false, title: 'Updated after release' },
      settledCursor: 16,
      failureEvent: makeTurnFailedEvent(hubSessionId, 'turn-1', 15),
      onSettledEvents: () => { vi.setSystemTime(Date.now() + 50); },
    });

    try {
      await flush();
      expect(await mounted.get().sendOptimisticPrompt('trigger turn')).toBe(true);
      await flush();
      expect(mounted.get().activeSession).toMatchObject({ currentTurnId: 'turn-1', controlConnected: true });

      setSettled(true);
      await mounted.get().refreshActiveHistory(true);
      await flush();

      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'idle',
        currentTurnId: null,
        failedTurnId: 'turn-1',
        controlConnected: false,
        title: 'Updated after release',
        bindingCursor: 16,
      });
    } finally {
      mounted.unmount();
    }
  });

  it('does not reject updated metadata on delayed history refresh when detail cursor === failure cursor (BUG 1b)', async () => {
    const hubSessionId = 'hub-bug-1b';
    const updatedProviderSid = 'fedcba98-7654-4321-89ab-cdef01234567';
    const { mounted, flush, setSettled } = mountDelayedRefreshStore({
      hubSessionId,
      authFingerprint: 'auth-bug-1b',
      initialBinding: { title: 'Initial title', provider_session_id: undefined },
      settledBinding: {
        title: 'Same-cursor updated title',
        workspace_path: '/repo-updated',
        provider_session_id: updatedProviderSid,
      },
      settledCursor: 15,
      failureEvent: makeTurnFailedEvent(hubSessionId, 'turn-1', 15),
      onSettledEvents: () => { vi.setSystemTime(Date.now() + 50); },
    });

    try {
      await flush();
      expect(await mounted.get().sendOptimisticPrompt('trigger same-cursor')).toBe(true);
      await flush();
      expect(mounted.get().activeSession?.currentTurnId).toBe('turn-1');

      setSettled(true);
      await mounted.get().refreshActiveHistory(true);
      await flush();

      expect(mounted.get().activeSession).toMatchObject({
        executionState: 'idle',
        currentTurnId: null,
        title: 'Same-cursor updated title',
        workspacePath: '/repo-updated',
        providerSessionId: updatedProviderSid,
        bindingCursor: 15,
      });
    } finally {
      mounted.unmount();
    }
  });

  it('passes detailRequestedAt during background preload fetchAndCommit and applies bindingSnapshot on delayed adoption', async () => {
    const { createRemotePreloader: createRealPreloader } = await vi.importActual<typeof import('../src/state/agentHubPreload')>(
      '../src/state/agentHubPreload',
    );
    const hubSessionId = 'hub-preload-delayed';
    const failureEvent = makeTurnFailedEvent(hubSessionId, 'turn-1', 15);
    const requestedAt = Date.now();
    const observedTimestamps: Array<number | undefined> = [];

    let sessions = [{
      runnerId: RUNNER_ID,
      hubSessionId,
      providerSessionId: PROVIDER_SID,
      hostGeneration: 'gen-1',
      workspacePath: WORKSPACE,
      agent: 'codex' as const,
      title: 'Before preload',
      online: true,
      controlConnected: true,
      executionState: 'running' as const,
      currentTurnId: 'turn-1',
      bindingCursor: 10,
      bindingStateAtMs: requestedAt - 100,
    }];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(String(input), 'https://hub.example.test').pathname;
      if (pathname === '/v3/remote/events') {
        vi.setSystemTime(requestedAt + 60);
        return Response.json({
          events: [failureEvent],
          next_cursor: 15,
          cursor: 16,
          has_more: false,
          truncated: false,
        });
      }
      if (pathname === `/v3/remote/sessions/${RUNNER_ID}/${hubSessionId}`) {
        return Response.json({
          provider: 'codex',
          cursor: 16,
          binding: makeBinding(hubSessionId, 'idle', null, {
            control_connected: false,
            title: 'Preloaded after failure',
          }),
          commands: [],
        });
      }
      return Response.json({ ok: true });
    }));

    const preloader = createRealPreloader(() => ({
      sessions,
      runners: [{ id: RUNNER_ID, online: true, hostGeneration: 'gen-1' }],
      alreadyPreviewed: new Set<string>(),
      streamConnected: true,
      onTurnFailed: (failure, observedAtMs) => {
        observedTimestamps.push(observedAtMs);
        sessions = settleFailedTurn(sessions, failure, observedAtMs ?? Date.now()) as typeof sessions;
      },
    }));

    preloader.warm({ runnerId: RUNNER_ID, hubSessionId });
    await vi.advanceTimersByTimeAsync(200);

    expect(observedTimestamps).toEqual([requestedAt]);
    expect(sessions[0]).toMatchObject({
      failedTurnId: 'turn-1',
      bindingStateAtMs: requestedAt,
      bindingCursor: 15,
    });

    const cachedHit = peekRemoteSession({ runnerId: RUNNER_ID, hubSessionId });
    expect(cachedHit?.bindingSnapshot?.requestedAt).toBe(requestedAt);
    const snap = cachedHit!.bindingSnapshot!;
    const afterApply = applyBindingUpdatesToSessions(
      sessions,
      [{ runnerId: snap.runnerId, binding: snap.binding, provider: snap.provider, cursor: snap.cursor }],
      [{ id: RUNNER_ID, online: true, hostGeneration: 'gen-1' }],
      snap.requestedAt,
    );
    expect(afterApply[0]).toMatchObject({
      executionState: 'idle',
      currentTurnId: null,
      failedTurnId: 'turn-1',
      controlConnected: false,
      title: 'Preloaded after failure',
      bindingCursor: 16,
    });
  });

  it('keeps #1937 fence intact when real-time SSE failure arrives at T2 > T1 before stale T1 history response settles', async () => {
    const hubSessionId = 'hub-fence-preserved';
    let releaseDelayedHistory: (() => void) | null = null;
    const failureEvent = makeTurnFailedEvent(hubSessionId, 'turn-1', 15);
    const { mounted, flush, setSettled } = mountDelayedRefreshStore({
      hubSessionId,
      authFingerprint: 'auth-fence-preserved',
      initialBinding: { title: 'Live title' },
      settledBinding: { control_connected: false, title: 'Stale T1 title' },
      settledCursor: 16,
      failureEvent,
      onSettledEvents: () => new Promise<void>(resolve => { releaseDelayedHistory = resolve; }),
    });

    try {
      await flush();
      expect(await mounted.get().sendOptimisticPrompt('in-flight turn')).toBe(true);
      await flush();
      expect(mounted.get().activeSession).toMatchObject({ currentTurnId: 'turn-1', controlConnected: true });

      // Start history refresh at T1; hold its response in flight.
      const t1 = Date.now();
      setSettled(true);
      const refreshPromise = mounted.get().refreshActiveHistory(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(releaseDelayedHistory).not.toBeNull();

      // At T2 > T1, real-time SSE turn/failed arrives (no observedAtMs -> uses Date.now() = T2).
      const t2 = t1 + 100;
      vi.setSystemTime(t2);
      expect(streamState.onFrame).not.toBeNull();
      streamState.onFrame!(failureEvent);
      await flush();
      expect(mounted.get().activeSession).toMatchObject({
        failedTurnId: 'turn-1',
        bindingStateAtMs: t2,
        bindingCursor: 15,
        controlConnected: true,
      });

      // Stale T1 history response finally resolves at T3 = T2 + 50.
      vi.setSystemTime(t2 + 50);
      releaseDelayedHistory!();
      await refreshPromise;
      await flush();

      // bindingStateAtMs stays monotonic at T2, and stale T1 control_connected=false flip is still blocked.
      expect(mounted.get().activeSession).toMatchObject({
        failedTurnId: 'turn-1',
        bindingStateAtMs: t2,
        controlConnected: true,
      });
    } finally {
      mounted.unmount();
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';

const { reactHarness } = await vi.hoisted(async () => {
  const { createReactHookHarness } = await import('./helpers/reactHookHarness');
  return { reactHarness: createReactHookHarness() };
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
    subscribeRemoteStream: () => () => {},
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { clearCachedRemoteSessionEvents, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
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

function makeBinding(hubSessionId: string, executionState: string, currentTurnId: string | null) {
  return {
    hub_session_id: hubSessionId,
    provider_session_id: PROVIDER_SID,
    host_generation: 'gen-1',
    workspace_path: WORKSPACE,
    control_connected: true,
    execution_state: executionState,
    current_turn_id: currentTurnId,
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
});

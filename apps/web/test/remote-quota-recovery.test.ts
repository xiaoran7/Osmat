import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveAgentHubSessionStatus, isRemoteSessionRunning } from '../src/lib/agenthubSessionTree';
import { createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import { createAuthPauseGuard } from '../src/lib/remoteStreamGuard';
import { latestFailedTurn, settleFailedTurn, terminalFailure, type FailedRemoteTurn } from '../src/lib/remoteTurnRetry';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions, applyPromptReceipt, mergeOptimisticTranscript, pruneReconciledOptimisticPrompts } from '../src/state/agentHubFsm';
import { hasLoadedHistory, settleHistoryFailure } from '../src/state/agentHubHistory';
import { startAgentHubStreamSync } from '../src/state/agentHubStreamSync';
import { createTimerBag } from '../src/state/ephemeralStores';
import { canApplyTurnStart } from '../src/lib/remoteCommandReconcile';
import { makeRemoteTestSession, mountAgentHubActions } from './helpers/agentHubActionsHarness';

const provider = '01234567-1234-4321-9123-123456789abc';
const session = {
  ...makeRemoteTestSession('hub'), executionState: 'running', currentTurnId: 'old', providerSessionId: provider,
};
const binding = {
  hub_session_id: 'hub', provider_session_id: provider, host_generation: 'gen-1', workspace_path: '/repo',
  control_connected: true, execution_state: 'running', current_turn_id: 'old',
};
const frame = (kind: string, params: object) => ({
  runner_id: 'pc', cursor: 15, payload: { type: 'event', event: { kind, hub_session_id: 'hub', raw: { params } } },
});
const error = { codexErrorInfo: { usageLimitReached: { httpStatusCode: 429 } }, message: 'No credits' };
const quota = frame('error', { turnId: 'old', willRetry: false, error });
const steer = { expectedTurnId: 'old', acquireControl: false, model: 'test', permissionMode: 'plan' as const };

afterEach(() => vi.unstubAllGlobals());

describe('Remote terminal quota and control recovery', () => {
  it('settles the right sidebar session on a terminal quota error without waiting for turn/completed', () => {
    const other = { ...session, runnerId: 'other' };
    const failure = terminalFailure(quota)!;
    const next = settleFailedTurn([session, other], failure, 100);
    expect(next[1]).toBe(other);
    expect(next[0]).toMatchObject({ executionState: 'failed', currentTurnId: null, bindingCursor: 15, desktopActive: false });
    expect(isRemoteSessionRunning(next[0])).toBe(false);
    expect(deriveAgentHubSessionStatus(next[0]!).dotClass).toBe('idle');
    const replay = applyBindingUpdatesToSessions(next, [{ runnerId: 'pc', binding, cursor: 18 }], [], 200);
    expect(stabilizeSessions(replay, [session], 300, 24)[0]?.executionState).toBe('failed');
    const started = stabilizeSessions(replay, [{ ...session, currentTurnId: 'new' }], 301, 25);
    expect(isRemoteSessionRunning(started[0])).toBe(true);
    expect(settleFailedTurn(started, failure)).toBe(started);
    expect(settleFailedTurn([session], { ...failure, hostGeneration: 'different' })[0]).toBe(session);
  });

  it('keeps a failed turn settled across idle snapshots, late acknowledgements and stale running replays', () => {
    const failure = terminalFailure(quota)!;
    const next = settleFailedTurn([{ ...session, executionState: 'failed' }], failure, 100);
    expect(next[0]?.currentTurnId).toBeNull();
    const idle = stabilizeSessions(next, [{ ...session, executionState: 'idle', currentTurnId: null }], 200, 18);
    expect(canApplyTurnStart(idle[0]!, 'gen-1', 201, 'old')).toBe(false);
    expect(stabilizeSessions(idle, [session], 202, 19)[0]).toMatchObject({ executionState: 'failed', currentTurnId: null });
    const desktop = stabilizeSessions(idle, [{ ...session, currentTurnId: null, controlConnected: false, desktopActive: true }], 203, 20);
    expect(isRemoteSessionRunning(desktop[0])).toBe(true);
    const waiting = [{ ...session, executionState: 'awaiting_permission' }];
    expect(settleFailedTurn(waiting, failure)).toBe(waiting);
    const beforeReceipt = { ...session, currentTurnId: null, executionState: 'idle', bindingCursor: 14 };
    const recorded = settleFailedTurn([beforeReceipt], failure);
    expect(recorded[0]).toMatchObject({ executionState: 'idle', failedTurnId: 'old' });
    expect(canApplyTurnStart(recorded[0]!, 'gen-1', 202, 'old')).toBe(false);
    expect(canApplyTurnStart(recorded[0]!, 'gen-1', 202, 'new')).toBe(true);
    const newerIdle = { ...beforeReceipt, bindingCursor: 16 };
    expect(settleFailedTurn([newerIdle], failure)[0]).toBe(newerIdle);
    const unnumbered = { ...beforeReceipt, executionState: 'running' };
    expect(settleFailedTurn([unnumbered], failure)[0]?.executionState).toBe('failed');
    const occupied = { ...unnumbered, desktopActive: true };
    expect(settleFailedTurn([occupied], failure)[0]).toBe(occupied);
  });

  it('keeps an accepted prompt visible without blocking continue when quota runs out before the first echo', () => {
    const prompt = { runnerId: 'pc', hubSessionId: 'hub', text: 'first', id: 'opt', createdAt: 10, status: 'sent' as const, turnId: 'old' };
    const notice = { id: 'err:old', kind: 'system' as const, text: 'usage limit reached' };
    const settled = pruneReconciledOptimisticPrompts([prompt], [notice], 'pc', 'hub', [], undefined, 'old');
    const shown = mergeOptimisticTranscript([notice], settled, 'pc', 'hub');
    expect(shown.map(item => item.text)).toEqual(['first', 'usage limit reached']);
    expect(shown[0]?.optimisticStatus).toBeUndefined();
    expect(pruneReconciledOptimisticPrompts(settled, [notice], 'pc', 'hub', [], undefined, 'old')).toBe(settled);
    const echoed = { id: 'user:old', kind: 'user' as const, text: 'first', turnId: 'old' };
    expect(pruneReconciledOptimisticPrompts(settled, [echoed, notice], 'pc', 'hub')).toEqual([]);
  });

  it('reads quota failures on cold history, excludes retry events, arbitrary 429s, tools and newer turns', () => {
    const onTurnFailed = vi.fn();
    const source = () => ({ sessions: [session], runners: [], alreadyPreviewed: new Set<string>(), onTurnFailed });
    expect(hasLoadedHistory([quota])).toBe(true);
    settleHistoryFailure(source, session, [quota]);
    expect(onTurnFailed).toHaveBeenCalledWith(expect.objectContaining({ turnId: 'old', hubSessionId: 'hub' }));
    expect(latestFailedTurn([quota, frame('turn/started', { turn: { id: 'new' } })], session)).toBeUndefined();
    expect(terminalFailure(frame('error', { turnId: 'old', willRetry: true, error }))).toBeUndefined();
    expect(terminalFailure(frame('error', { turnId: 'old', error: { message: 'HTTP 429' } }))).toBeUndefined();
    expect(terminalFailure(frame('error', { turnId: 'old', error: { message: 'Could not load usage limit settings' } }))).toBeUndefined();
    expect(terminalFailure(frame('item/completed', { turnId: 'old', error }))).toBeUndefined();
    expect(terminalFailure(frame('turn/failed', { turnId: 'old' }))?.turnId).toBe('old');
    expect(terminalFailure(frame('error', { turnId: 'old', error: { message: "You've hit your usage limit" } }))?.turnId).toBe('old');
    expect(terminalFailure(frame('turn/completed', { turn: { id: 'old', status: 'failed' } }))?.turnId).toBe('old');
    const stale = frame('turn/completed', { turn: { status: 'failed' } });
    expect(terminalFailure({ ...stale, payload: { event: { ...stale.payload.event, binding } } })).toBeUndefined();
    expect(latestFailedTurn([quota, { ...frame('turn/started', {}), runner_id: 'other' }], session)?.turnId).toBe('old');
  });

  function setup(code: string, active = false, uncertain = false, httpStatus = 200) {
    const requests: Array<{ command: Record<string, unknown>; client_cmd_id: string; hub_session_id: string }> = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.body) {
        expect(url).toContain('/v3/remote/sessions');
        return Response.json({
          runners: [{ runner_id: 'pc', online: true, hello: {
            host_generation: 'gen-1', capabilities: { connect_initial_prompt: true },
            discovery: { candidates: [{
              provider_session_id: provider, provider: 'codex', desktop_active: active, execution_state: 'idle',
              resumable: true, workspace_path: '/repo',
            }] },
          } }],
          sessions: code === 'session_not_bound' ? [] : [{ runner_id: 'pc', provider: 'codex', online: true,
            binding: { ...binding, execution_state: 'unknown', control_connected: false, current_turn_id: null } }],
        });
      }
      const body = JSON.parse(String(init.body));
      requests.push(body);
      const receipt = { client_cmd_id: body.client_cmd_id, status: uncertain ? 'indeterminate' : 'rejected', code };
      if (requests.length === 1) return Response.json({ receipt, ...(httpStatus !== 200 && { error: code }) }, { status: httpStatus });
      return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'new' } } } });
    });
    vi.stubGlobal('fetch', fetch);
    return { requests, fetch };
  }

  it('starts a normal turn once after a matching rejected steer and a fresh idle binding', async () => {
    const { requests } = setup('session_control_lost');
    const { actions, getPrompts } = mountAgentHubActions(session);
    const sent = await actions.sendOptimisticPrompt('continue', steer);
    expect(requests.map(item => item.command)).toEqual([
      { action: 'send_prompt', text: 'continue', acquire_control: false, expected_turn_id: 'old' },
      { action: 'send_prompt', text: 'continue', acquire_control: true, permission_mode: 'plan', model: 'test' },
    ]);
    expect(requests[1]!.client_cmd_id).not.toBe(requests[0]!.client_cmd_id);
    expect(sent).toBe(true);
    expect(getPrompts()).toMatchObject([{ text: 'continue', status: 'sent', turnId: 'new', acquireControl: true }]);
  });

  it('rebinds only a confirmed resumable native thread using the same hub id and atomic initial prompt', async () => {
    const { requests } = setup('session_not_bound', false, false, 409);
    const { actions, getPrompts } = mountAgentHubActions({ ...session, executionState: 'failed', currentTurnId: null });
    const sent = await actions.sendOptimisticPrompt('continue', { model: 'test', permissionMode: 'plan' });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ hub_session_id: 'hub', command: {
      action: 'connect', mode: 'take_control', provider_session_id: provider, permission_mode: 'plan',
      initial_prompt: { text: 'continue', model: 'test', permission_mode: 'plan' },
    } });
    expect(sent).toBe(true);
    expect(getPrompts()).toHaveLength(1);
  });

  it.each([
    ['desktop writer', true, false], ['indeterminate receipt', false, true],
  ] as const)('does not resubmit on %s', async (_label, active, uncertain) => {
    const { requests } = setup('session_control_lost', active, uncertain);
    const { actions, getPrompts } = mountAgentHubActions(session);
    expect(await actions.sendOptimisticPrompt('continue', steer)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(getPrompts()).toMatchObject([{ text: 'continue', status: 'failed' }]);
  });

  it('never resubmits when a new turn starts while checking the binding', async () => {
    const { requests } = setup('session_control_lost');
    const sessions = [session];
    const { actions } = mountAgentHubActions(session, sessions);
    const sent = actions.sendOptimisticPrompt('continue', steer);
    sessions[0] = { ...session, currentTurnId: 'new' };
    expect(await sent).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it('does not recover after switching accounts or when an error names another session', async () => {
    const { requests } = setup('session_control_lost');
    const { actions, connectionEpochRef } = mountAgentHubActions(session);
    const pending = actions.sendOptimisticPrompt('continue', steer);
    connectionEpochRef.current++;
    expect(await pending).toBe(false);
    expect(requests).toHaveLength(1);
    const reject = vi.fn(async (_url: string, init: RequestInit) => Response.json({
      hub_session_id: 'another', error: 'session_control_lost',
      receipt: { client_cmd_id: JSON.parse(String(init.body)).client_cmd_id, status: 'rejected', code: 'session_control_lost' },
    }, { status: 409 }));
    vi.stubGlobal('fetch', reject);
    expect(await mountAgentHubActions(session).actions.sendOptimisticPrompt('continue', steer)).toBe(false);
    expect(reject).toHaveBeenCalledTimes(1);
  });

  it('does not treat a nested receipt from another session as permission to send again', async () => {
    const receipt = { client_cmd_id: 'test', hub_session_id: 'other', status: 'rejected', code: 'session_not_bound' };
    const { requests, fetch } = setup('session_not_bound');
    fetch.mockImplementationOnce(async (_url: string, init?: RequestInit) => Response.json({
      error: receipt.code, receipt: { ...receipt, client_cmd_id: JSON.parse(String(init?.body)).client_cmd_id },
    }, { status: 400 }));
    const target = { ...session, executionState: 'failed', currentTurnId: null };
    expect(await mountAgentHubActions(target).actions.sendOptimisticPrompt('continue')).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(0);
    const pending = [{ runnerId: 'pc', hubSessionId: 'hub', providerSessionId: provider, text: 'first', id: 'opt',
      clientCmdId: 'test', createdAt: 10, status: 'sent' as const, retryCommand: { command: {}, hostGeneration: 'gen-1' } }];
    expect(applyPromptReceipt(pending, 'pc', receipt)).toBe(pending);
    for (const change of [{ provider_session_id: 'other-thread' }, { host_generation: 'old' }, { hub_session_id: 'other' }]) {
      const wrongBinding = { ...receipt, hub_session_id: 'hub', result: { binding: { ...binding, ...change } } };
      expect(applyPromptReceipt(pending, 'pc', wrongBinding)).toBe(pending);
    }
    const rejected = applyPromptReceipt(pending, 'pc', { ...receipt, hub_session_id: 'hub' });
    expect(rejected[0]?.errorMessage).toContain('工作站已断开这个会话');
  });
});

function encodeSseEvent(data: Record<string, unknown>, id?: number): Uint8Array {
  const idLine = id && id > 0 ? `id: ${id}\n` : '';
  return new TextEncoder().encode(`${idLine}event: message\ndata: ${JSON.stringify(data)}\n\n`);
}

function mountFailureStreamHarness(snapshotCursor: number, onTurnFailed: (failure: FailedRemoteTurn) => void) {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let streamOpened!: () => void;
  const opened = new Promise<void>((resolve) => {
    streamOpened = resolve;
  });
  vi.stubGlobal('window', {
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { href: 'https://gw.test/', hostname: 'gw.test', protocol: 'https:', origin: 'https://gw.test', port: '', pathname: '/' },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
  });
  vi.stubGlobal('document', { addEventListener: () => {}, removeEventListener: () => {}, hidden: false });
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    if (String(input).includes('/v3/remote/stream')) {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          controller = ctrl;
          streamOpened();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ ok: true });
  }));

  const timersRef = { current: createTimerBag() };
  const snapshotCursorRef = { current: snapshotCursor };
  const stop = startAgentHubStreamSync({
    endpointKey: 'ep-fence',
    globalCursorRef: { current: snapshotCursor },
    snapshotCursorRef,
    cursorRegressionRef: { current: { armed: false, regressedWatermark: null } },
    activeTargetRef: { current: null },
    activeEventsRef: { current: [] },
    activeEventsOwnerKeyRef: { current: null },
    streamStateRef: { current: 'disconnected' },
    backoffAttemptRef: { current: 0 },
    authGuardRef: { current: createAuthPauseGuard() },
    rateLimitRef: { current: createRateLimitCooldownTracker() },
    timersRef,
    preloader: {
      resync: () => {}, accept: () => {}, clear: () => {}, update: () => {}, warm: () => {}, waitInFlight: async () => false,
    },
    applyBindings: () => {},
    onTurnFailed,
    commitActiveEvents: () => {},
    hydrateRunnerHello: () => {},
    refreshSnapshot: async () => {},
    refreshActiveHistory: async () => {},
    setStreamState: () => {},
    setOptimisticPrompts: () => {},
    setGlobalApprovals: () => {},
    setGlobalQuestions: () => {},
  });

  return {
    async push(frames: Array<{ runner_id: string; cursor: number; payload: Record<string, unknown> }>) {
      await opened;
      for (const item of frames) {
        controller!.enqueue(encodeSseEvent(item, item.cursor));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    cleanup() {
      stop();
      timersRef.current.clearAll();
      try { controller?.close(); } catch { /* already closed */ }
    },
  };
}

describe('SSE terminal failure snapshotCursorRef fence', () => {
  it('ignores replayed turn/failed, quota error, and failed turn/completed frames at or below snapshotCursorRef', async () => {
    let sessions = [
      { ...makeRemoteTestSession('hub-a', 'runner-a'), executionState: 'running', currentTurnId: null, bindingCursor: undefined },
      { ...makeRemoteTestSession('hub-b', 'runner-b'), executionState: 'idle', currentTurnId: null, bindingCursor: undefined },
    ];
    const onTurnFailed = vi.fn((failure: FailedRemoteTurn) => {
      sessions = settleFailedTurn(sessions, failure, 500);
    });
    const harness = mountFailureStreamHarness(100, onTurnFailed);
    try {
      await harness.push([
        { runner_id: 'runner-a', cursor: 50, payload: { type: 'event', event: { kind: 'turn/failed', hub_session_id: 'hub-a', raw: { params: { turnId: 'stale-a1' } } } } },
        { runner_id: 'runner-a', cursor: 80, payload: { type: 'event', event: { kind: 'error', hub_session_id: 'hub-a', raw: { params: { turnId: 'stale-a2', willRetry: false, error } } } } },
        { runner_id: 'runner-b', cursor: 100, payload: { type: 'event', event: { kind: 'turn/completed', hub_session_id: 'hub-b', raw: { params: { turn: { id: 'stale-b1', status: 'failed' } } } } } },
      ]);
      expect(onTurnFailed).not.toHaveBeenCalled();
      expect(sessions[0]).toMatchObject({ runnerId: 'runner-a', executionState: 'running' });
      expect(sessions[0]?.failedTurnId).toBeUndefined();
      expect(sessions[1]).toMatchObject({ runnerId: 'runner-b', executionState: 'idle' });
      expect(sessions[1]?.failedTurnId).toBeUndefined();
    } finally {
      harness.cleanup();
    }
  });

  it('settles immediately when a fresh failure frame arrives above snapshotCursorRef', async () => {
    let sessions = [
      { ...makeRemoteTestSession('hub-a', 'runner-a'), executionState: 'running', currentTurnId: 'live-turn', bindingCursor: 100 },
    ];
    const onTurnFailed = vi.fn((failure: FailedRemoteTurn) => {
      sessions = settleFailedTurn(sessions, failure, 600);
    });
    const harness = mountFailureStreamHarness(100, onTurnFailed);
    try {
      await harness.push([
        { runner_id: 'runner-a', cursor: 101, payload: { type: 'event', event: { kind: 'turn/failed', hub_session_id: 'hub-a', raw: { params: { turnId: 'live-turn' } } } } },
      ]);
      expect(onTurnFailed).toHaveBeenCalledTimes(1);
      expect(sessions[0]).toMatchObject({ executionState: 'failed', currentTurnId: null, failedTurnId: 'live-turn', bindingCursor: 101 });
    } finally {
      harness.cleanup();
    }
  });

  it('allows cursor === 0 frames past the fence so settleFailedTurn settles matching currentTurnId and ignores unstamped sessions', async () => {
    let sessions = [
      { ...makeRemoteTestSession('hub-a', 'runner-a'), executionState: 'running', currentTurnId: 'turn-zero', bindingCursor: undefined },
      { ...makeRemoteTestSession('hub-b', 'runner-b'), executionState: 'running', currentTurnId: null, bindingCursor: undefined },
    ];
    const onTurnFailed = vi.fn((failure: FailedRemoteTurn) => {
      sessions = settleFailedTurn(sessions, failure, 700);
    });
    const harness = mountFailureStreamHarness(100, onTurnFailed);
    try {
      await harness.push([
        { runner_id: 'runner-a', cursor: 0, payload: { type: 'event', event: { kind: 'turn/failed', hub_session_id: 'hub-a', raw: { params: { turnId: 'turn-zero' } } } } },
        { runner_id: 'runner-b', cursor: 0, payload: { type: 'event', event: { kind: 'turn/failed', hub_session_id: 'hub-b', raw: { params: { turnId: 'turn-other' } } } } },
      ]);
      expect(onTurnFailed).toHaveBeenCalledTimes(2);
      expect(sessions[0]).toMatchObject({ executionState: 'failed', currentTurnId: null, failedTurnId: 'turn-zero' });
      expect(sessions[1]).toMatchObject({ executionState: 'running', currentTurnId: null });
      expect(sessions[1]?.failedTurnId).toBeUndefined();
    } finally {
      harness.cleanup();
    }
  });
});

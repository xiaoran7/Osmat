import { afterEach, describe, expect, it, vi } from 'vitest';
import type { dispatchRemoteCommand } from '../src/lib/agenthubRemoteClient';
import { estimateTokenUsageUsd } from '../src/lib/usageCost';
import { dispatchRemotePrompt } from '../src/state/agentHubSendPrompt';
import { clearSessionRunUsage, getSessionRunUsage, recordSessionRunUsage } from '../src/state/ephemeralStores';
import {
  DEFAULT_PRODUCT_SETTINGS,
  streamProductRun,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import { makeRemoteTestSession } from './helpers/agentHubActionsHarness';

/**
 * Behavioral regression tests for remote `session_not_bound` recovery
 * capability guard, `initial_prompt` model omission, and `browser-local`
 * offline preview `reported: false` usage reporting.
 * Author: Tanner
 */

const PROVIDER_SESSION_ID = '01234567-1234-4321-9123-123456789abc';
const trackedSessions: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (trackedSessions.length > 0) {
    clearSessionRunUsage(trackedSessions.pop()!);
  }
});

function stubIdleSnapshotFetch(
  capabilities: Record<string, unknown>,
  overrides: {
    localDirect?: boolean;
    gatewayPending?: boolean;
    gatewayUnavailable?: boolean;
    hasMore?: boolean;
    discoveryHasMore?: boolean;
    discoveryTruncated?: boolean;
    desktopActive?: boolean;
    sessions?: Array<Record<string, unknown>>;
    expectLocalLive?: boolean;
  } = {},
) {
  const fetchMock = vi.fn(async (url: string) => {
    expect(url).toContain('/v3/remote/sessions');
    if (overrides.expectLocalLive) {
      expect(url).toContain('osmat_local=live');
    }
    return Response.json({
      ...(overrides.localDirect ? { local_direct: true } : {}),
      ...(overrides.gatewayPending ? { gateway_pending: true } : {}),
      ...(overrides.gatewayUnavailable ? { gateway_unavailable: true } : {}),
      ...(overrides.hasMore ? { has_more: true } : {}),
      runners: [
        {
          runner_id: 'pc',
          online: true,
          ...(overrides.localDirect ? { local_direct: true } : {}),
          hello: {
            host_generation: 'gen-1',
            capabilities,
            discovery: {
              ...(overrides.discoveryHasMore ? { has_more: true } : {}),
              ...(overrides.discoveryTruncated ? { truncated: true } : {}),
              candidates: [
                {
                  provider_session_id: PROVIDER_SESSION_ID,
                  provider: 'codex',
                  desktop_active: overrides.desktopActive ?? false,
                  execution_state: 'idle',
                  resumable: true,
                  workspace_path: '/repo',
                },
              ],
            },
          },
        },
      ],
      sessions: overrides.sessions ?? [],
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function makeUnboundDispatchHarness(options: {
  model?: string;
  effort?: string;
  localDirect?: boolean;
  signal?: AbortSignal;
} = {}) {
  const target = {
    ...makeRemoteTestSession('hub'),
    providerSessionId: PROVIDER_SESSION_ID,
    executionState: 'failed',
    currentTurnId: null,
  };
  let sessions = [target];
  const sessionsRef = { current: sessions };
  const dispatched: Array<{
    runnerId: string;
    hubSessionId: string;
    hostGen: string;
    command: Record<string, unknown>;
    clientCmdId: string;
  }> = [];
  const dispatch: typeof dispatchRemoteCommand = vi.fn(async (runnerId, hubSessionId, hostGen, command, clientCmdId) => {
    dispatched.push({ runnerId, hubSessionId, hostGen, command, clientCmdId });
    if (dispatched.length === 1) {
      return {
        ok: false,
        status: 409,
        outcome: 'failed',
        clientCmdId,
        errorCode: 'session_not_bound',
        errorPayload: {
          hub_session_id: hubSessionId,
          client_cmd_id: clientCmdId,
          receipt: { client_cmd_id: clientCmdId, status: 'rejected', code: 'session_not_bound' },
        },
      };
    }
    return {
      ok: true,
      status: 200,
      outcome: 'executed',
      clientCmdId,
      data: {
        hub_session_id: hubSessionId,
        client_cmd_id: clientCmdId,
        receipt: { client_cmd_id: clientCmdId, status: 'accepted', result: { turn: { id: 'turn-recovered' } } },
      },
    };
  });

  const run = () =>
    dispatchRemotePrompt({
      target,
      hostGen: 'gen-1',
      localDirect: options.localDirect ?? false,
      text: 'continue',
      options: { permissionMode: 'plan', model: options.model, effort: options.effort },
      optId: 'opt-1',
      selected: true,
      signal: options.signal,
      sameConnection: () => true,
      isCurrent: () => true,
      dispatch,
      onQueued: vi.fn(),
      setOptimisticPrompts: vi.fn(),
      canonicalItems: [],
      sessionsRef,
      setSessions: (updater) => {
        sessions = typeof updater === 'function' ? updater(sessions) : updater;
        sessionsRef.current = sessions;
      },
    });

  return { run, dispatched, dispatch };
}

describe('dispatchRemotePrompt session_not_bound recovery and model omission', () => {
  it('recovers when runner omits connectInitialPrompt (undefined) and trims non-empty model', async () => {
    stubIdleSnapshotFetch({});
    const { run, dispatched } = makeUnboundDispatchHarness({ model: '  gpt-5  ' });

    const result = await run();
    expect(result?.res.ok).toBe(true);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.command).toMatchObject({
      action: 'connect',
      mode: 'take_control',
      provider_session_id: PROVIDER_SESSION_ID,
      permission_mode: 'plan',
      model: 'gpt-5',
      initial_prompt: {
        text: 'continue',
        permission_mode: 'plan',
        model: 'gpt-5',
      },
    });
  });

  it('aborts recovery when runner explicitly sets connectInitialPrompt to false', async () => {
    stubIdleSnapshotFetch({ connect_initial_prompt: false });
    const { run, dispatched } = makeUnboundDispatchHarness({ model: 'gpt-5' });

    const result = await run();
    expect(result?.res.ok).toBe(false);
    expect(result?.rejection).toBe('session_not_bound');
    expect(dispatched).toHaveLength(1);
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
  ] as const)('omits model from both reconnect command and initial_prompt when options.model is %s', async (_label, model) => {
    stubIdleSnapshotFetch({});
    const { run, dispatched } = makeUnboundDispatchHarness({ model });

    const result = await run();
    expect(result?.res.ok).toBe(true);
    expect(dispatched).toHaveLength(2);

    const reconnectCmd = dispatched[1]!.command;
    expect('model' in reconnectCmd).toBe(false);
    const initialPrompt = reconnectCmd.initial_prompt as Record<string, unknown>;
    expect(initialPrompt).toBeDefined();
    expect('model' in initialPrompt).toBe(false);
  });

  it('recovers local-direct unbound Codex session when osmat_local=live snapshot has gateway_pending and full discovery', async () => {
    const fetchMock = stubIdleSnapshotFetch({}, {
      localDirect: true,
      gatewayPending: true,
      expectLocalLive: true,
    });
    const { run, dispatched } = makeUnboundDispatchHarness({ localDirect: true });

    const result = await run();
    expect(result?.res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toMatchObject({
      runnerId: 'pc',
      hubSessionId: 'hub',
      hostGen: 'gen-1',
      command: {
        action: 'connect',
        mode: 'take_control',
        provider_session_id: PROVIDER_SESSION_ID,
        permission_mode: 'plan',
        initial_prompt: {
          text: 'continue',
          permission_mode: 'plan',
        },
      },
    });
  });

  it.each([
    ['local-direct discovery.has_more=true', { localDirect: true, gatewayPending: true, discoveryHasMore: true }, true],
    ['local-direct discovery.truncated=true', { localDirect: true, gatewayPending: true, discoveryTruncated: true }, true],
    ['local-direct gateway_unavailable=true', { localDirect: true, gatewayUnavailable: true }, true],
    ['local-direct top-level has_more=true', { localDirect: true, hasMore: true }, true],
    ['local-direct desktop_active=true', { localDirect: true, gatewayPending: true, desktopActive: true }, true],
    [
      'local-direct live sibling binding',
      {
        localDirect: true,
        gatewayPending: true,
        sessions: [
          {
            runner_id: 'pc',
            hub_session_id: 'hub-sibling',
            host_generation: 'gen-1',
            provider_session_id: PROVIDER_SESSION_ID,
            agent: 'codex',
            online: true,
            control_connected: true,
            execution_state: 'idle',
          },
        ],
      },
      true,
    ],
    ['cloud-only gateway_pending=true', { localDirect: false, gatewayPending: true }, false],
  ] as const)('fails closed with 0 reconnect writes when %s', async (_label, snapshotOverrides, localDirect) => {
    stubIdleSnapshotFetch({}, snapshotOverrides);
    const { run, dispatched } = makeUnboundDispatchHarness({ localDirect });

    const result = await run();
    expect(result?.res.ok).toBe(false);
    expect(result?.rejection).toBe('session_not_bound');
    expect(dispatched).toHaveLength(1);
  });

  it('cancels cleanly without reconnect writes when user aborts during readIdleCodex', async () => {
    const ac = new AbortController();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      ac.abort(new DOMException('Aborted', 'AbortError'));
      init?.signal?.throwIfAborted();
      return Response.json({ ok: true, local_direct: true, gateway_pending: true, runners: [], sessions: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { run, dispatched } = makeUnboundDispatchHarness({ localDirect: true, signal: ac.signal });

    const result = await run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result?.cancelled).toBe(true);
    expect(result?.res.ok).toBe(false);
    expect(dispatched).toHaveLength(1);
  });
});

describe('streamProductRun browser-local offline preview usage reporting', () => {
  it('emits usage.reported === false and avoids fabricating a $0.00 priced run', async () => {
    const sessionId = 'sess-offline-preview-usage';
    trackedSessions.push(sessionId);
    const events: NormalizedRunStreamEvent[] = [];

    await streamProductRun({
      connectionMode: 'browser-local',
      streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
      runId: 'run-offline-1',
      sessionId,
      prompt: 'preview',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      effort: 'medium',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'browser', workspaceRoot: '' },
      models: [],
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    });

    const doneEv = events.find((ev) => ev.type === 'run_done');
    expect(doneEv).toBeDefined();
    if (!doneEv || doneEv.type !== 'run_done') throw new Error('expected run_done event');
    expect(doneEv.usage.reported).toBe(false);

    const price = { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
    expect(estimateTokenUsageUsd(doneEv.usage, price)).toBeNull();

    recordSessionRunUsage(sessionId, {
      turnsExecuted: doneEv.turnsExecuted,
      usage: doneEv.usage,
      price,
    });
    expect(getSessionRunUsage(sessionId)).toBeUndefined();

    recordSessionRunUsage(sessionId, {
      turnsExecuted: 1,
      usage: doneEv.usage,
      price,
    });
    const snapshot = getSessionRunUsage(sessionId);
    expect(snapshot?.lastRunCostUsd).toBeNull();
    expect(snapshot?.sessionUsage?.pricedRunCount).toBe(0);
    expect(snapshot?.sessionUsage?.totalCostUsd).toBeNull();
    expect(snapshot?.sessionUsage?.hasUnpricedRuns).toBe(true);
  });
});

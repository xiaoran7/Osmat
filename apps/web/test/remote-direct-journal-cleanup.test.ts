/**
 * Regression tests for clearing direct prompt `remoteInFlightJournal` entries on every settled outcome:
 * deterministic failures, draft restoration gate, retry ID freshness, indeterminate retention,
 * `executeUnknownOutcomeRetry` settlement, prompt dismissal, and SSE receipt cleanup.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';
import { createRateLimitCooldownTracker } from '../src/lib/rateLimitCooldown';
import {
  buildSendPromptCommand,
  classifyRemoteCommandResult,
  executeUnknownOutcomeRetry,
  type RemoteCommandDispatchResult,
} from '../src/lib/remoteCommandRetry';
import {
  acquireDirectPromptCmdId,
  clearAllInFlightCmdJournal,
  clearDirectPromptCmdIdById,
  hasDirectPromptCmdId,
  readQueueRetryJournalEntries,
  REMOTE_INFLIGHT_CMD_JOURNAL_KEY,
  writeQueueRetryJournalEntry,
} from '../src/lib/remoteInFlightJournal';
import { createAuthPauseGuard } from '../src/lib/remoteStreamGuard';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import type { GatewayCursorRegressionState } from '../src/state/agentHubGatewayFeedback';
import { startAgentHubStreamSync } from '../src/state/agentHubStreamSync';
import { createTimerBag } from '../src/state/ephemeralStores';
import { makeRemoteTestSession, mountAgentHubActions } from './helpers/agentHubActionsHarness';

function installMemoryWindow(origin = 'https://gateway.example.test') {
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  const winListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();
  const mockWin = {
    localStorage: storage,
    location: {
      href: `${origin}/`,
      hostname: new URL(origin).hostname,
      protocol: 'https:',
      origin,
      port: '',
      pathname: '/',
    },
    addEventListener(type: string, cb: EventListener) {
      const set = winListeners.get(type) ?? new Set<EventListener>();
      set.add(cb);
      winListeners.set(type, set);
    },
    removeEventListener(type: string, cb: EventListener) {
      winListeners.get(type)?.delete(cb);
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
  };
  const mockDoc = {
    hidden: false,
    addEventListener(type: string, cb: EventListener) {
      const set = docListeners.get(type) ?? new Set<EventListener>();
      set.add(cb);
      docListeners.set(type, set);
    },
    removeEventListener(type: string, cb: EventListener) {
      docListeners.get(type)?.delete(cb);
    },
  };
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('document', mockDoc);
  vi.stubGlobal('navigator', { onLine: true });
  return { storage, mockWin, mockDoc };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeDirectRetryPrompt(overrides: Partial<OptimisticRemotePrompt> = {}): OptimisticRemotePrompt {
  const command = buildSendPromptCommand({ text: 'hello direct', acquireControl: true });
  return {
    id: 'opt_1',
    runnerId: 'pc',
    hubSessionId: 'hub-1',
    text: 'hello direct',
    rawText: 'hello direct',
    clientCmdId: 'cmd-orig-1',
    status: 'failed',
    errorCode: 'command_outcome_unknown',
    errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。',
    createdAt: 1000,
    acquireControl: true,
    retryCommand: { hostGeneration: 'gen-1', command },
    ...overrides,
  };
}

describe('Direct prompt journal cleanup on settled outcomes', () => {
  beforeEach(() => {
    installMemoryWindow();
    clearAllInFlightCmdJournal();
  });

  afterEach(() => {
    clearAllInFlightCmdJournal();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    { label: 'HTTP 400', makeResp: () => jsonResponse({ error: 'invalid_request' }, 400) },
    { label: 'HTTP 409', makeResp: () => jsonResponse({ error: 'host_generation_mismatch' }, 409) },
    { label: 'HTTP 422', makeResp: () => jsonResponse({ error: 'unprocessable_entity' }, 422) },
    { label: 'HTTP 501', makeResp: () => jsonResponse({ error: 'not_implemented' }, 501) },
    {
      label: 'HTTP 200 rejected receipt',
      makeResp: (cmdId: string) =>
        jsonResponse({ receipt: { client_cmd_id: cmdId, status: 'rejected', code: 'permission_denied' } }, 200),
    },
    {
      label: 'HTTP 200 failed receipt',
      makeResp: (cmdId: string) =>
        jsonResponse({ receipt: { client_cmd_id: cmdId, status: 'failed', code: 'turn_failed' } }, 200),
    },
  ])('clears direct journal, unblocks draft restore, and mints fresh retry ID on $label', async ({ makeResp }) => {
    const sentCmdIds: string[] = [];
    let attempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
        sentCmdIds.push(body.client_cmd_id);
        attempt += 1;
        if (attempt === 1) return makeResp(body.client_cmd_id);
        return jsonResponse({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-2' } } },
        });
      }),
    );

    const session = makeRemoteTestSession('hub-1', 'pc');
    const { actions } = mountAgentHubActions(session);

    // Track the exact draft-restore condition checked by AgentHubComposerDock.tsx:543
    let canRestoreDraftOnFailure = false;
    const ok1 = await actions.sendOptimisticPrompt('deterministic failure prompt', {
      acquireControl: true,
      onOptimisticFailed: () => {
        canRestoreDraftOnFailure = !hasDirectPromptCmdId(session.runnerId, session.hubSessionId);
      },
    });
    expect(ok1).toBe(false);
    expect(canRestoreDraftOnFailure).toBe(true);
    expect(hasDirectPromptCmdId(session.runnerId, session.hubSessionId)).toBe(false);

    // Retrying / sending the identical prompt must mint a fresh clientCmdId
    const ok2 = await actions.sendOptimisticPrompt('deterministic failure prompt', { acquireControl: true });
    expect(ok2).toBe(true);
    expect(sentCmdIds).toHaveLength(2);
    expect(sentCmdIds[1]).not.toBe(sentCmdIds[0]);
    expect(hasDirectPromptCmdId(session.runnerId, session.hubSessionId)).toBe(false);
  });

  it('retains direct journal entry and reuses clientCmdId on indeterminate outcomes', async () => {
    const session = makeRemoteTestSession('hub-indet', 'pc');
    const cases: Array<{ label: string; stub: () => void }> = [
      {
        label: 'network error',
        stub: () => {
          vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
        },
      },
      {
        label: 'HTTP 504',
        stub: () => {
          vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'gateway_timeout' }, 504)));
        },
      },
      {
        label: 'indeterminate receipt',
        stub: () => {
          vi.stubGlobal(
            'fetch',
            vi.fn(async (_url: string, init?: RequestInit) => {
              const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
              return jsonResponse({ receipt: { client_cmd_id: body.client_cmd_id, status: 'indeterminate' } }, 200);
            }),
          );
        },
      },
    ];

    for (const c of cases) {
      clearAllInFlightCmdJournal();
      c.stub();
      const { actions, getPrompts } = mountAgentHubActions(session);
      let draftRestoreAllowed = true;
      const ok = await actions.sendOptimisticPrompt(`indet ${c.label}`, {
        acquireControl: true,
        onOptimisticFailed: () => {
          draftRestoreAllowed = !hasDirectPromptCmdId(session.runnerId, session.hubSessionId);
        },
      });
      expect(ok, c.label).toBe(false);
      expect(draftRestoreAllowed, c.label).toBe(false);
      expect(hasDirectPromptCmdId(session.runnerId, session.hubSessionId), c.label).toBe(true);

      const firstPrompt = getPrompts()[0];
      expect(firstPrompt?.clientCmdId, c.label).toBeTruthy();
      expect(firstPrompt?.retryCommand?.command, c.label).toBeTruthy();
      const reacquired = acquireDirectPromptCmdId(
        session.runnerId,
        session.hubSessionId,
        firstPrompt!.retryCommand!.command,
        () => 'should-not-mint',
      );
      expect(reacquired, c.label).toBe(firstPrompt?.clientCmdId);
    }
  });

  it('clears direct journal when executeUnknownOutcomeRetry reconciles a prior send', async () => {
    const prompt = makeDirectRetryPrompt();
    const persistedId = acquireDirectPromptCmdId(
      prompt.runnerId,
      prompt.hubSessionId,
      prompt.retryCommand!.command,
      () => prompt.clientCmdId!,
    );
    expect(persistedId).toBe('cmd-orig-1');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(true);

    let prompts: OptimisticRemotePrompt[] = [prompt];
    const outcome = await executeUnknownOutcomeRetry({
      prompt,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => {
        prompts = updater(prompts);
      },
      refreshActiveHistory: vi.fn(async () => {}),
      isConnectionCurrent: () => true,
      canRefreshActiveHistory: () => true,
      dispatchCommand: vi.fn(),
      fetchDetail: vi.fn(async () => ({
        ok: true as const,
        status: 200,
        data: {
          commands: [
            {
              command: { client_cmd_id: 'cmd-orig-1', hub_session_id: 'hub-1' },
              receipt: { client_cmd_id: 'cmd-orig-1', status: 'succeeded', result: { turn: { id: 'turn-1' } } },
            },
          ],
        },
      })),
    });

    expect(outcome).toBe('reconciled');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(false);
    // Next identical turn must mint a fresh clientCmdId
    const nextId = acquireDirectPromptCmdId(
      prompt.runnerId,
      prompt.hubSessionId,
      prompt.retryCommand!.command,
      () => 'cmd-fresh-after-reconcile',
    );
    expect(nextId).toBe('cmd-fresh-after-reconcile');
  });

  it('clears direct journal when executeUnknownOutcomeRetry resends and succeeds (resent_ok)', async () => {
    const prompt = makeDirectRetryPrompt({ clientCmdId: 'cmd-notfound-1' });
    acquireDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, prompt.retryCommand!.command, () => 'cmd-notfound-1');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(true);

    let prompts: OptimisticRemotePrompt[] = [prompt];
    const outcome = await executeUnknownOutcomeRetry({
      prompt,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => {
        prompts = updater(prompts);
      },
      refreshActiveHistory: vi.fn(async () => {}),
      isConnectionCurrent: () => true,
      canRefreshActiveHistory: () => true,
      fetchDetail: vi.fn(async () => ({ ok: true as const, status: 200, data: { commands: [] } })),
      dispatchCommand: vi.fn(async (_rid, _hub, _gen, _cmd, cmdId): Promise<RemoteCommandDispatchResult> => ({
        ok: true,
        status: 200,
        data: { receipt: { client_cmd_id: cmdId, status: 'accepted', result: { turn: { id: 'turn-2' } } } },
        outcome: 'executed',
        clientCmdId: cmdId,
      })),
    });

    expect(outcome).toBe('resent_ok');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(false);
  });

  it('replaces old rejected clientCmdId with rotated activeClientCmdId on terminal_failure when fresh resend returns indeterminate', async () => {
    const prompt = makeDirectRetryPrompt({ clientCmdId: 'cmd-rejected-old' });
    acquireDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, prompt.retryCommand!.command, () => 'cmd-rejected-old');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(true);

    let prompts: OptimisticRemotePrompt[] = [prompt];
    const outcome = await executeUnknownOutcomeRetry({
      prompt,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => {
        prompts = updater(prompts);
      },
      refreshActiveHistory: vi.fn(async () => {}),
      isConnectionCurrent: () => true,
      canRefreshActiveHistory: () => true,
      makeCmdId: () => 'cmd-fresh-2',
      fetchDetail: vi.fn(async () => ({
        ok: true as const,
        status: 200,
        data: {
          commands: [
            {
              command: { client_cmd_id: 'cmd-rejected-old', hub_session_id: 'hub-1' },
              receipt: { client_cmd_id: 'cmd-rejected-old', status: 'rejected', code: 'permission_denied' },
            },
          ],
        },
      })),
      dispatchCommand: vi.fn(async (_rid, _hub, _gen, _cmd, cmdId): Promise<RemoteCommandDispatchResult> => ({
        ok: false,
        status: 504,
        data: null,
        errorCode: 'command_outcome_unknown',
        errorMessage: 'timeout',
        outcome: 'indeterminate',
        clientCmdId: cmdId,
      })),
    });

    expect(outcome).toBe('resent_failed');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(true);
    expect(
      acquireDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, prompt.retryCommand!.command, () => 'cmd-unexpected-3'),
    ).toBe('cmd-fresh-2');
    // Retry card retains the newly minted activeClientCmdId for follow-up reconciliation
    expect(prompts[0]?.clientCmdId).toBe('cmd-fresh-2');
    expect(prompts[0]?.errorCode).toBe('command_outcome_unknown');
  });

  it('retains direct journal when executeUnknownOutcomeRetry resends an unreconciled prompt and hits indeterminate again', async () => {
    const prompt = makeDirectRetryPrompt({ clientCmdId: 'cmd-still-indet' });
    acquireDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, prompt.retryCommand!.command, () => 'cmd-still-indet');

    let prompts: OptimisticRemotePrompt[] = [prompt];
    const outcome = await executeUnknownOutcomeRetry({
      prompt,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => {
        prompts = updater(prompts);
      },
      refreshActiveHistory: vi.fn(async () => {}),
      isConnectionCurrent: () => true,
      canRefreshActiveHistory: () => true,
      fetchDetail: vi.fn(async () => ({ ok: true as const, status: 200, data: { commands: [] } })),
      dispatchCommand: vi.fn(async (_rid, _hub, _gen, _cmd, cmdId): Promise<RemoteCommandDispatchResult> => ({
        ok: false,
        status: 504,
        data: null,
        errorCode: 'command_outcome_unknown',
        errorMessage: 'timeout',
        outcome: 'indeterminate',
        clientCmdId: cmdId,
      })),
    });

    expect(outcome).toBe('resent_failed');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(true);
  });

  it('clears direct journal when executeUnknownOutcomeRetry resends and receives a terminal rejected receipt', async () => {
    const prompt = makeDirectRetryPrompt({ clientCmdId: 'cmd-term-reject' });
    acquireDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId, prompt.retryCommand!.command, () => 'cmd-term-reject');

    let prompts: OptimisticRemotePrompt[] = [prompt];
    const outcome = await executeUnknownOutcomeRetry({
      prompt,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => {
        prompts = updater(prompts);
      },
      refreshActiveHistory: vi.fn(async () => {}),
      isConnectionCurrent: () => true,
      canRefreshActiveHistory: () => true,
      fetchDetail: vi.fn(async () => ({ ok: true as const, status: 200, data: { commands: [] } })),
      dispatchCommand: vi.fn(async (_rid, _hub, _gen, _cmd, cmdId): Promise<RemoteCommandDispatchResult> =>
        classifyRemoteCommandResult({
          result: {
            ok: true,
            status: 200,
            data: { receipt: { client_cmd_id: cmdId, status: 'rejected', code: 'turn_conflict' } },
          },
          command: prompt.retryCommand!.command,
          hubSessionId: prompt.hubSessionId,
          clientCmdId: cmdId,
          deliveredQuestionId: () => undefined,
        }),
      ),
    });

    expect(outcome).toBe('resent_failed');
    expect(hasDirectPromptCmdId(prompt.runnerId, prompt.hubSessionId)).toBe(false);
  });

  it('clears direct journal when dismissOptimisticPrompt removes a failed indeterminate prompt', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'gateway_timeout' }, 504)));
    const session = makeRemoteTestSession('hub-dismiss', 'pc');
    const { actions, getPrompts } = mountAgentHubActions(session);

    const ok = await actions.sendOptimisticPrompt('dismiss me', { acquireControl: true });
    expect(ok).toBe(false);
    expect(hasDirectPromptCmdId(session.runnerId, session.hubSessionId)).toBe(true);

    const optPrompt = getPrompts()[0];
    expect(optPrompt?.id).toBeTruthy();
    actions.dismissOptimisticPrompt(optPrompt!.id);

    expect(getPrompts()).toHaveLength(0);
    expect(hasDirectPromptCmdId(session.runnerId, session.hubSessionId)).toBe(false);
    const cmd = buildSendPromptCommand({ text: 'dismiss me', acquireControl: true });
    const nextId = acquireDirectPromptCmdId(session.runnerId, session.hubSessionId, cmd, () => 'cmd-after-dismiss');
    expect(nextId).toBe('cmd-after-dismiss');
  });

  it('clearDirectPromptCmdIdById clears only matching runner direct entry and preserves queue entries', () => {
    const cmd = buildSendPromptCommand({ text: 'scoped', acquireControl: true });
    acquireDirectPromptCmdId('pc-a', 'hub-1', cmd, () => 'cmd-shared');
    acquireDirectPromptCmdId('pc-b', 'hub-1', cmd, () => 'cmd-shared');
    writeQueueRetryJournalEntry(JSON.stringify(['https://ep', 'pc-a', 'hub-1']), 'a'.repeat(64), 'cmd-shared');

    clearDirectPromptCmdIdById('pc-a', 'cmd-shared');

    expect(hasDirectPromptCmdId('pc-a', 'hub-1')).toBe(false);
    expect(hasDirectPromptCmdId('pc-b', 'hub-1')).toBe(true);
    expect(readQueueRetryJournalEntries('https://ep')).toHaveLength(1);
    expect(window.localStorage.getItem(REMOTE_INFLIGHT_CMD_JOURNAL_KEY)).toContain('cmd-shared');
  });

  it('clears direct journal on settled SSE receipts and retains on indeterminate SSE receipts', async () => {
    const settledStatuses = ['accepted', 'running', 'succeeded', 'queued', 'rejected', 'failed', 'cancelled', 'canceled'] as const;
    const allStatuses = [...settledStatuses, 'indeterminate'] as const;

    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }),
    );

    const globalCursorRef = { current: 0 };
    const snapshotCursorRef = { current: 0 };
    const cursorRegressionRef: { current: GatewayCursorRegressionState } = {
      current: { armed: false, regressedWatermark: null },
    };
    const stop = startAgentHubStreamSync({
      endpointKey: 'ep-receipt',
      globalCursorRef,
      snapshotCursorRef,
      cursorRegressionRef,
      activeTargetRef: { current: { runnerId: 'pc', hubSessionId: 'hub-sse' } },
      activeEventsRef: { current: [] as RemoteEventEnvelope[] },
      activeEventsOwnerKeyRef: { current: null },
      streamStateRef: { current: 'disconnected' },
      backoffAttemptRef: { current: 0 },
      authGuardRef: { current: createAuthPauseGuard() },
      rateLimitRef: { current: createRateLimitCooldownTracker() },
      timersRef: { current: createTimerBag() },
      preloader: {
        resync: vi.fn(),
        accept: vi.fn(),
        clear: vi.fn(),
        update: vi.fn(),
        warm: vi.fn(),
        waitInFlight: vi.fn(async () => false),
      },
      applyBindings: vi.fn(),
      commitActiveEvents: vi.fn(),
      hydrateRunnerHello: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      setStreamState: vi.fn(),
      setOptimisticPrompts: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
    });

    try {
      await vi.waitFor(() => {
        expect(streamController).not.toBeNull();
      });

      const encoder = new TextEncoder();
      let cursor = 1;
      for (const status of allStatuses) {
        const hubSessionId = `hub-${status}`;
        const clientCmdId = `cmd-${status}`;
        const cmd = buildSendPromptCommand({ text: `sse ${status}`, acquireControl: true });
        acquireDirectPromptCmdId('pc', hubSessionId, cmd, () => clientCmdId);
        expect(hasDirectPromptCmdId('pc', hubSessionId)).toBe(true);

        // Deliberately omit hub_session_id in receipt payload to verify runnerId + client_cmd_id cleanup
        const frame = {
          cursor: cursor++,
          runner_id: 'pc',
          payload: {
            type: 'receipt',
            receipt: {
              client_cmd_id: clientCmdId,
              status,
            },
          },
        };
        streamController!.enqueue(encoder.encode(`id: ${frame.cursor}\nevent: message\ndata: ${JSON.stringify(frame)}\n\n`));
      }

      await vi.waitFor(() => {
        expect(globalCursorRef.current).toBe(allStatuses.length);
      });

      for (const status of settledStatuses) {
        expect(hasDirectPromptCmdId('pc', `hub-${status}`), `settled receipt ${status}`).toBe(false);
      }
      expect(hasDirectPromptCmdId('pc', 'hub-indeterminate'), 'indeterminate receipt').toBe(true);
    } finally {
      streamController?.close();
      stop();
    }
  });
});

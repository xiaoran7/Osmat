/**
 * Osmat — Remote v3 Launch & Approval Retry Idempotency Regression Suite.
 * Verifies:
 * 1. Non-atomic launch clears `item.launch` once `connect` succeeds so retrying a failed
 *    `send_prompt` reuses the existing `hubSessionId` without creating a duplicate orphan session.
 * 2. Non-atomic launch preserves `item.launch` when `connect` fails so session creation can retry.
 * 3. `settleApprovalDispatch` preserves `clientCmdId` across transient errors after a pending
 *    (`command_outcome_unknown`, `indeterminate`, or HTTP 202 queued) attempt until a terminal
 *    receipt, `confirmed`, `already_resolved`, or map reset (`cmdIds.clear()`) occurs.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { applyLaunchDispatchOutcomeToOptimisticPrompt } from '../src/lib/remoteCommandReconcile';
import { getOrCreateApprovalCmdId, settleApprovalDispatch } from '../src/lib/remoteCommandRetry';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-idem',
    hostGeneration: 'gen-1',
    online: true,
    workspaces: ['/repo'],
    workspaceLabels: {},
    remoteFsSupported: false,
    connectInitialPrompt: false,
    candidates: [],
    pendingQuestions: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-idem',
    hubSessionId: 'hub-1',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: true,
    pendingApprovals: [],
    pendingQuestions: [],
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Non-atomic launch retry idempotency', () => {
  it('clears item.launch when non-atomic connect succeeds and separate send_prompt fails', () => {
    const initial: OptimisticRemotePrompt[] = [{
      id: 'opt_prompt_1',
      runnerId: 'runner-idem',
      hubSessionId: 'hub-created',
      text: 'fix tests',
      rawText: 'fix tests',
      clientCmdId: 'prompt-cmd-1',
      createdAt: 1000,
      status: 'sending',
      acquireControl: true,
      retryCommand: { hostGeneration: 'gen-1', command: { action: 'send_prompt', acquire_control: true, text: 'fix tests' } },
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
    }];
    const connectCmd = { action: 'connect', mode: 'create', workspace_path: '/repo' };
    const sendCmd = { action: 'send_prompt', acquire_control: true, text: 'fix tests' };

    const next = applyLaunchDispatchOutcomeToOptimisticPrompt(initial, {
      promptClientCmdId: 'prompt-cmd-1',
      launchClientCmdId: 'launch-cmd-1',
      supportsAtomicInitialPrompt: false,
      connectSucceeded: true,
      hostGeneration: 'gen-1',
      connectCommand: connectCmd,
      initialPromptCommand: sendCmd,
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
      result: {
        ok: false,
        status: 503,
        data: null,
        errorCode: 'runner_offline',
        errorMessage: 'Runner offline',
        clientCmdId: 'prompt-cmd-1',
      },
    });

    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      id: 'opt_prompt_1',
      status: 'failed',
      clientCmdId: 'prompt-cmd-1',
      errorCode: 'runner_offline',
    });
    expect(next[0]?.launch).toBeUndefined();
    expect(next[0]?.retryCommand).toBeUndefined();
  });

  it('retains item.launch when non-atomic connect fails so session creation can still retry', () => {
    const initial: OptimisticRemotePrompt[] = [{
      id: 'opt_prompt_2',
      runnerId: 'runner-idem',
      hubSessionId: 'hub-pending',
      text: 'start session',
      rawText: 'start session',
      clientCmdId: 'prompt-cmd-2',
      createdAt: 1000,
      status: 'sending',
      acquireControl: true,
      retryCommand: { hostGeneration: 'gen-1', command: { action: 'send_prompt', acquire_control: true, text: 'start session' } },
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
    }];
    const connectCmd = { action: 'connect', mode: 'create', workspace_path: '/repo' };
    const sendCmd = { action: 'send_prompt', acquire_control: true, text: 'start session' };

    const next = applyLaunchDispatchOutcomeToOptimisticPrompt(initial, {
      promptClientCmdId: 'prompt-cmd-2',
      launchClientCmdId: 'launch-cmd-2',
      supportsAtomicInitialPrompt: false,
      connectSucceeded: false,
      hostGeneration: 'gen-1',
      connectCommand: connectCmd,
      initialPromptCommand: sendCmd,
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
      result: {
        ok: false,
        status: 503,
        data: null,
        errorCode: 'runner_offline',
        errorMessage: 'Runner offline',
        clientCmdId: 'launch-cmd-2',
      },
    });

    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      id: 'opt_prompt_2',
      status: 'failed',
      clientCmdId: 'launch-cmd-2',
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
    });
  });

  it('retries failed initial prompt on existing hubSessionId with zero duplicate connect calls', async () => {
    const runner = makeRunner({ connectInitialPrompt: false });
    let prompts: OptimisticRemotePrompt[] = [];
    let sessions: RemoteSessionInfo[] = [];
    let activeTarget: ActiveRemoteTarget | null = null;
    const posted: Array<{ action: string; hub: string; cmdId: string }> = [];

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        hub_session_id: string;
        client_cmd_id: string;
        command: { action: string };
      };
      posted.push({ action: body.command.action, hub: body.hub_session_id, cmdId: body.client_cmd_id });
      if (posted.length === 1) {
        return Response.json({
          hub_session_id: body.hub_session_id,
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
        });
      }
      if (posted.length === 2) {
        return Response.json({ error: 'runner_offline' }, { status: 503 });
      }
      return Response.json({
        hub_session_id: body.hub_session_id,
        receipt: {
          client_cmd_id: body.client_cmd_id,
          status: 'accepted',
          result: { turn: { id: 'turn-retry-ok' } },
        },
      });
    }));

    const renderActions = (activeSession: RemoteSessionInfo | null) => {
      let actions!: ReturnType<typeof useAgentHubActions>;
      function Harness() {
        actions = useAgentHubActions({
          runners: [runner],
          sessionsRef: { current: sessions },
          navigationEpochRef: { current: 1 },
          connectionEpochRef: { current: 1 },
          activeSession,
          activeRunner: runner,
          canonicalItems: [],
          optimisticPrompts: prompts,
          setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
          setSessions: (u) => { sessions = typeof u === 'function' ? u(sessions) : u; },
          setActiveTarget: (u) => { activeTarget = typeof u === 'function' ? u(activeTarget) : u; },
          setControlPhase: vi.fn(),
          setGlobalApprovals: vi.fn(),
          setGlobalQuestions: vi.fn(),
          refreshSnapshot: vi.fn(async () => {}),
          refreshActiveHistory: vi.fn(async () => {}),
          idempotencyRef: { current: createIdempotencyGuard() },
          timersRef: { current: createTimerBag() },
          onToastRef: { current: vi.fn() },
        });
        return null;
      }
      renderToStaticMarkup(createElement(Harness));
      return actions;
    };

    const hubId = await renderActions(null).launchWorkspaceSession(runner, '/repo', 'repo', {
      initialPrompt: 'run checks',
      agentType: 'codex',
    });
    expect(hubId).toBeTruthy();
    expect(posted.map((p) => p.action)).toEqual(['connect', 'send_prompt']);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.status).toBe('failed');
    expect(prompts[0]?.launch).toBeUndefined();

    // Newly created session has no providerSessionId yet; retrying must NOT spawn a duplicate connect.
    const session = makeSession({ hubSessionId: hubId!, runnerId: runner.id, providerSessionId: undefined });
    sessions = [session];
    const retried = await renderActions(session).retryOptimisticPrompt(prompts[0]!.id);
    expect(retried).toBe(true);
    expect(posted.map((p) => p.action)).toEqual(['connect', 'send_prompt', 'send_prompt']);
    expect(posted.filter((p) => p.action === 'connect')).toHaveLength(1);
    expect(posted[2]?.hub).toBe(hubId);
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn-retry-ok' });
  });
});

describe('Approval retry clientCmdId preservation across transient errors', () => {
  it.each([
    { label: 'command_outcome_unknown', initial: { ok: false, data: null, errorCode: 'command_outcome_unknown' } },
    { label: 'indeterminate', initial: { ok: false, data: null, errorCode: 'indeterminate' } },
    { label: 'HTTP 202 queued', initial: { ok: true, data: { receipt: { status: 'queued' } } } },
  ])('preserves clientCmdId across transient errors after $label', ({ initial }) => {
    const cmdIds = new Map<string, string>();
    let seq = 0;
    const makeId = () => `cmd-ap-${++seq}`;
    const key = 'r1:hub-1:g1:t1:ap-1';

    const originalCmdId = getOrCreateApprovalCmdId(cmdIds, key, true, makeId);
    const pending = settleApprovalDispatch(
      cmdIds,
      key,
      true,
      initial as Parameters<typeof settleApprovalDispatch>[3],
    );
    expect(pending.outcome).toBe('pending');
    expect(getOrCreateApprovalCmdId(cmdIds, key, true, makeId)).toBe(originalCmdId);

    for (const errorCode of ['runner_offline', 'daemon_starting', 'network_offline', 'rate_limited']) {
      const transient = settleApprovalDispatch(cmdIds, key, true, {
        ok: false,
        data: null,
        errorCode,
      });
      expect(transient.outcome).toBe(false);
      expect(getOrCreateApprovalCmdId(cmdIds, key, true, makeId)).toBe(originalCmdId);
    }
    expect(seq).toBe(1);

    const confirmed = settleApprovalDispatch(cmdIds, key, true, {
      ok: true,
      data: { receipt: { status: 'accepted' } },
    } as Parameters<typeof settleApprovalDispatch>[3]);
    expect(confirmed.outcome).toBe('confirmed');
    expect(cmdIds.size).toBe(0);
  });

  it('clears pending clientCmdId on terminal receipt, already_resolved, or first-attempt failure', () => {
    const cmdIds = new Map<string, string>();
    let seq = 0;
    const makeId = () => `cmd-ap-${++seq}`;

    // 1. Server-proven terminal rejection receipt via errorPayload clears pending clientCmdId
    const key1 = 'r1:hub-1:g1:t1:ap-term-1';
    const id1 = getOrCreateApprovalCmdId(cmdIds, key1, true, makeId);
    settleApprovalDispatch(cmdIds, key1, true, { ok: false, data: null, errorCode: 'command_outcome_unknown' });
    settleApprovalDispatch(cmdIds, key1, true, {
      ok: false,
      data: null,
      errorCode: 'command_rejected',
      errorPayload: { receipt: { status: 'rejected', client_cmd_id: id1 } },
    });
    expect(getOrCreateApprovalCmdId(cmdIds, key1, true, makeId)).not.toBe(id1);

    // 2. Terminal failed receipt via data.receipt clears pending clientCmdId
    const key2 = 'r1:hub-1:g1:t1:ap-term-2';
    const id2 = getOrCreateApprovalCmdId(cmdIds, key2, false, makeId);
    settleApprovalDispatch(cmdIds, key2, false, { ok: false, data: null, errorCode: 'indeterminate' });
    settleApprovalDispatch(cmdIds, key2, false, {
      ok: false,
      data: { receipt: { status: 'failed', client_cmd_id: id2 } } as unknown as null,
      errorCode: 'command_failed',
    });
    expect(getOrCreateApprovalCmdId(cmdIds, key2, false, makeId)).not.toBe(id2);

    // 3. Mismatched receipt client_cmd_id does NOT clear the active pending clientCmdId
    const key3 = 'r1:hub-1:g1:t1:ap-mismatch';
    const id3 = getOrCreateApprovalCmdId(cmdIds, key3, true, makeId);
    settleApprovalDispatch(cmdIds, key3, true, { ok: false, data: null, errorCode: 'command_outcome_unknown' });
    settleApprovalDispatch(cmdIds, key3, true, {
      ok: false,
      data: null,
      errorCode: 'command_rejected',
      errorPayload: { receipt: { status: 'rejected', client_cmd_id: 'other-cmd-id' } },
    });
    expect(getOrCreateApprovalCmdId(cmdIds, key3, true, makeId)).toBe(id3);

    // 4. already_resolved clears both allow and decline entries
    settleApprovalDispatch(cmdIds, key3, true, { ok: false, data: null, errorCode: 'approval_not_pending' });
    expect(cmdIds.has(`${key3}:allow`)).toBe(false);

    // 5. Deterministic first-attempt failure without prior pending clears clientCmdId immediately
    const key4 = 'r1:hub-1:g1:t1:ap-first-fail';
    const id4 = getOrCreateApprovalCmdId(cmdIds, key4, true, makeId);
    const failed = settleApprovalDispatch(cmdIds, key4, true, {
      ok: false,
      data: null,
      errorCode: 'runner_offline',
    });
    expect(failed.outcome).toBe(false);
    expect(getOrCreateApprovalCmdId(cmdIds, key4, true, makeId)).not.toBe(id4);
  });

  it('invalidates pending approval marker automatically when cmdIds.clear() resets state', () => {
    const cmdIds = new Map<string, string>();
    const key = 'r1:hub-1:g1:t1:ap-reset';

    const firstId = getOrCreateApprovalCmdId(cmdIds, key, true, () => 'cmd-reused-id');
    expect(firstId).toBe('cmd-reused-id');
    settleApprovalDispatch(cmdIds, key, true, { ok: false, data: null, errorCode: 'command_outcome_unknown' });

    // Simulate reconnect or tenant switch resetting approvalCmdIdsRef.current
    cmdIds.clear();

    // Even if the next attempt mints an ID (or deterministic stub reuses one), it is a fresh first attempt
    getOrCreateApprovalCmdId(cmdIds, key, true, () => 'cmd-reused-id');
    settleApprovalDispatch(cmdIds, key, true, { ok: false, data: null, errorCode: 'runner_offline' });
    expect(cmdIds.has(`${key}:allow`)).toBe(false);
  });

  it('clears pending clientCmdId on accepted receipt with response_sent:false only when client_cmd_id matches', () => {
    const cmdIds = new Map<string, string>();
    let seq = 0;
    const makeId = () => `cmd-ap-rs-${++seq}`;

    // 1. Matching client_cmd_id with status: accepted and response_sent: false clears pending ID
    const key1 = 'r1:hub-1:g1:t1:ap-rs-match';
    const id1 = getOrCreateApprovalCmdId(cmdIds, key1, true, makeId);
    settleApprovalDispatch(cmdIds, key1, true, { ok: false, data: null, errorCode: 'command_outcome_unknown' });
    const settledMatch = settleApprovalDispatch(cmdIds, key1, true, {
      ok: false,
      data: {
        receipt: {
          status: 'accepted',
          client_cmd_id: id1,
          result: { approval_id: 'ap-rs-match', response_sent: false },
        },
      } as unknown as null,
      errorCode: 'command_rejected',
    });
    expect(settledMatch.outcome).toBe(false);
    expect(getOrCreateApprovalCmdId(cmdIds, key1, true, makeId)).not.toBe(id1);

    // 2. Mismatched client_cmd_id with status: accepted and response_sent: false keeps pending ID pinned
    const key2 = 'r1:hub-1:g1:t1:ap-rs-mismatch';
    const id2 = getOrCreateApprovalCmdId(cmdIds, key2, false, makeId);
    settleApprovalDispatch(cmdIds, key2, false, { ok: false, data: null, errorCode: 'indeterminate' });
    const settledMismatch = settleApprovalDispatch(cmdIds, key2, false, {
      ok: false,
      data: {
        receipt: {
          status: 'accepted',
          client_cmd_id: 'other-cmd-id',
          result: { approval_id: 'ap-rs-mismatch', response_sent: false },
        },
      } as unknown as null,
      errorCode: 'command_rejected',
    });
    expect(settledMismatch.outcome).toBe(false);
    expect(getOrCreateApprovalCmdId(cmdIds, key2, false, makeId)).toBe(id2);
  });
});

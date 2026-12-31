/**
 * Behavioral regression tests for Remote v3 unknown-outcome retry receipt extraction,
 * HTTP 400/409 turn-mismatch classification, and SSE-interleaved active-retry reconciliation.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSendPromptCommand,
  canReconcileActiveRetryPrompt,
  canReconcileOptimisticPrompt,
  executeUnknownOutcomeRetry,
  extractRemoteCommandReceipt,
  isTerminalTurnMismatchResult,
  isUnknownOutcomeError,
  promptWithReceipt,
} from '../src/lib/remoteCommandRetry';
import { remotePermissionSettings } from '../src/lib/composerPermissions';
import {
  acquireDirectPromptCmdId,
  clearAllInFlightCmdJournal,
  hasDirectPromptCmdId,
} from '../src/lib/remoteInFlightJournal';
import { mergeOptimisticTranscript, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';

function makeUnknownPrompt(overrides: Partial<OptimisticRemotePrompt> = {}): OptimisticRemotePrompt {
  return {
    id: 'opt-retry-1',
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    text: 'continue task',
    rawText: 'continue task',
    clientCmdId: 'cmd-orig-1',
    createdAt: 1_700_000_000_000,
    status: 'failed',
    errorCode: 'command_outcome_unknown',
    errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。',
    acquireControl: true,
    retryCommand: {
      hostGeneration: 'gen-1',
      command: { action: 'send_prompt', text: 'continue task', acquire_control: true },
    },
    ...overrides,
  };
}

describe('Remote v3 non-2xx receipt extraction and HTTP 400/409 turn-mismatch classification', () => {
  it('extracts receipts from data.receipt and errorPayload.receipt while ignoring malformed payloads', () => {
    const dataReceipt = { client_cmd_id: 'cmd-1', status: 'accepted' };
    expect(extractRemoteCommandReceipt({ data: { receipt: dataReceipt }, errorPayload: null })).toEqual(dataReceipt);

    const errReceipt = { client_cmd_id: 'cmd-2', status: 'rejected', code: 'session_closed' };
    expect(extractRemoteCommandReceipt({ data: null, errorPayload: { ok: false, error: 'session_closed', receipt: errReceipt } })).toEqual(errReceipt);

    expect(extractRemoteCommandReceipt({ data: null, errorPayload: { receipt: { code: 'missing_status' } } })).toBeUndefined();
    expect(extractRemoteCommandReceipt({ data: null, errorPayload: { receipt: ['not-an-object'] } })).toBeUndefined();
    expect(extractRemoteCommandReceipt(null)).toBeUndefined();
  });

  it('classifies turn_changed and turn_not_active on both HTTP 400 and HTTP 409', () => {
    for (const status of [400, 409]) {
      expect(isTerminalTurnMismatchResult({ ok: false, status, errorCode: 'turn_changed' })).toBe(true);
      expect(isTerminalTurnMismatchResult({ ok: false, status, errorCode: 'turn_not_active' })).toBe(true);
      expect(isTerminalTurnMismatchResult({ ok: false, status, errorCode: ' TURN_CHANGED ' })).toBe(true);
      expect(isTerminalTurnMismatchResult({ ok: false, status, errorCode: 'host_generation_mismatch' })).toBe(false);
    }
    expect(isTerminalTurnMismatchResult({ ok: true, status: 409, errorCode: 'turn_changed' })).toBe(false);
    expect(isTerminalTurnMismatchResult({ ok: false, status: 500, errorCode: 'turn_changed' })).toBe(false);
  });

  it('breaks out of command_outcome_unknown loops on HTTP 400/409 terminal rejections with errorPayload.receipt (N=20)', async () => {
    let trappedLoops = 0;
    let missedTurnMismatches = 0;

    for (let i = 0; i < 20; i += 1) {
      const status = i % 2 === 0 ? 400 : 409;
      const code = i % 3 === 0 ? 'turn_changed' : i % 3 === 1 ? 'turn_not_active' : 'session_closed';
      const cmdId = `cmd-reject-${i}`;
      let prompts = [makeUnknownPrompt({ id: `opt-reject-${i}`, clientCmdId: cmdId })];

      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => {
          prompts = updater(prompts);
        },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: false, status: 503, data: null }),
        dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => ({
          ok: false,
          status,
          data: null,
          errorCode: code,
          errorMessage: `rejected:${code}`,
          errorPayload: {
            ok: false,
            error: code,
            receipt: { client_cmd_id: activeCmdId, status: 'rejected', code },
          },
          outcome: 'failed' as const,
          clientCmdId: activeCmdId!,
        }),
      });

      const updated = prompts[0]!;
      if (outcome !== 'resent_failed' || isUnknownOutcomeError(updated.errorCode) || updated.errorCode !== code || updated.retryCommand !== undefined) {
        trappedLoops += 1;
      }

      if ((code === 'turn_changed' || code === 'turn_not_active') && !isTerminalTurnMismatchResult({ ok: false, status, errorCode: code })) {
        missedTurnMismatches += 1;
      }
    }

    expect(trappedLoops).toBe(0);
    expect(missedTurnMismatches).toBe(0);
  });

  it('breaks out of command_outcome_unknown loops on HTTP 400 pre-receipt turn_changed / turn_not_active without receipt payload', async () => {
    for (const code of ['turn_changed', 'turn_not_active'] as const) {
      let prompts = [makeUnknownPrompt({ id: `opt-400-${code}`, clientCmdId: `cmd-400-${code}` })];
      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => {
          prompts = updater(prompts);
        },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: false, status: 503, data: null }),
        dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => ({
          ok: false,
          status: 400,
          data: null,
          errorCode: code,
          errorMessage: code,
          outcome: 'failed' as const,
          clientCmdId: activeCmdId!,
        }),
      });

      expect(outcome).toBe('resent_failed');
      expect(prompts[0]?.errorCode).toBe(code);
      expect(prompts[0]?.retryCommand).toBeUndefined();
    }
  });
});

describe('SSE-interleaved active-retry reconciliation and strict non-retry guard', () => {
  it('keeps canReconcileOptimisticPrompt strict for non-retry callers while allowing matching failed prompts in canReconcileActiveRetryPrompt', () => {
    const failedMatching = { status: 'failed' as const, turnId: undefined, clientCmdId: 'cmd-1' };
    const confirmedSent = { status: 'sent' as const, turnId: 'turn-1', clientCmdId: 'cmd-1' };
    const failedOtherCmd = { status: 'failed' as const, turnId: undefined, clientCmdId: 'cmd-other' };

    expect(canReconcileOptimisticPrompt(failedMatching, 'cmd-1')).toBe(false);
    expect(canReconcileActiveRetryPrompt(failedMatching, 'cmd-1')).toBe(true);
    expect(canReconcileActiveRetryPrompt(failedOtherCmd, 'cmd-1')).toBe(false);
    expect(canReconcileActiveRetryPrompt(confirmedSent, 'cmd-1')).toBe(false);
    expect(canReconcileOptimisticPrompt(confirmedSent, 'cmd-1')).toBe(false);
  });

  it('reconciles SSE-flipped failed prompts during both fetchDetail and dispatchCommand without ghost cards (N=20)', async () => {
    let droppedReconciles = 0;
    let droppedResends = 0;

    for (let i = 0; i < 20; i += 1) {
      // Scenario A: delayed SSE indeterminate/failed receipt arrives during fetchDetail, then detail proves committed
      const cmdReconcile = `cmd-sse-rec-${i}`;
      let promptsA = [makeUnknownPrompt({ id: `opt-sse-rec-${i}`, clientCmdId: cmdReconcile })];
      const onReconciled = vi.fn();

      const resA = await executeUnknownOutcomeRetry({
        prompt: promptsA[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => {
          promptsA = updater(promptsA);
        },
        refreshActiveHistory: async () => {},
        onReconciled,
        fetchDetail: async () => {
          promptsA = promptsA.map((item) =>
            promptWithReceipt(item, { client_cmd_id: cmdReconcile, status: i % 2 === 0 ? 'indeterminate' : 'failed', code: 'network_blip' }),
          );
          return {
            ok: true,
            status: 200,
            data: {
              binding: { hub_session_id: 'hub-1', workspace_path: '/repo', execution_state: 'running', control_connected: true, current_turn_id: `turn-rec-${i}` },
              cursor: 10 + i,
              commands: [
                {
                  command: { client_cmd_id: cmdReconcile, hub_session_id: 'hub-1', host_generation: 'gen-1', command: { action: 'send_prompt', text: 'continue task' } },
                  receipt: { client_cmd_id: cmdReconcile, status: 'accepted', result: { turn: { id: `turn-rec-${i}` } } },
                },
              ],
            },
          };
        },
      });

      const mergedA = mergeOptimisticTranscript(
        [{ id: `canon-rec-${i}`, kind: 'user', text: 'continue task', timestamp: 1_700_000_000_100, turnId: `turn-rec-${i}` }],
        promptsA,
        'runner-1',
        'hub-1',
      );
      if (
        resA !== 'reconciled' ||
        promptsA[0]?.status !== 'sent' ||
        promptsA[0]?.turnId !== `turn-rec-${i}` ||
        promptsA[0]?.retryCommand !== undefined ||
        onReconciled.mock.calls.length !== 1 ||
        mergedA.some((item) => item.optimisticStatus === 'failed')
      ) {
        droppedReconciles += 1;
      }

      // Scenario B: delayed SSE receipt flips prompt to failed during dispatchCommand, then resend succeeds
      const cmdResend = `cmd-sse-send-${i}`;
      let promptsB = [makeUnknownPrompt({ id: `opt-sse-send-${i}`, clientCmdId: cmdResend })];
      const onResentAccepted = vi.fn();

      const resB = await executeUnknownOutcomeRetry({
        prompt: promptsB[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => {
          promptsB = updater(promptsB);
        },
        refreshActiveHistory: async () => {},
        onResentAccepted,
        fetchDetail: async () => ({
          ok: true,
          status: 200,
          data: {
            binding: { hub_session_id: 'hub-1', workspace_path: '/repo', execution_state: 'idle', control_connected: true },
            cursor: 20 + i,
            commands: [],
          },
        }),
        dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => {
          promptsB = promptsB.map((item) =>
            promptWithReceipt(item, { client_cmd_id: activeCmdId!, status: 'indeterminate' }),
          );
          return {
            ok: true,
            status: 200,
            data: { receipt: { client_cmd_id: activeCmdId, status: 'accepted', result: { turn: { id: `turn-send-${i}` } } } },
            outcome: 'executed' as const,
            clientCmdId: activeCmdId!,
          };
        },
      });

      const mergedB = mergeOptimisticTranscript(
        [{ id: `canon-send-${i}`, kind: 'user', text: 'continue task', timestamp: 1_700_000_000_200, turnId: `turn-send-${i}` }],
        promptsB,
        'runner-1',
        'hub-1',
      );
      if (
        resB !== 'resent_ok' ||
        promptsB[0]?.status !== 'sent' ||
        promptsB[0]?.turnId !== `turn-send-${i}` ||
        promptsB[0]?.retryCommand !== undefined ||
        onResentAccepted.mock.calls.length !== 1 ||
        mergedB.some((item) => item.optimisticStatus === 'failed')
      ) {
        droppedResends += 1;
      }
    }

    expect(droppedReconciles).toBe(0);
    expect(droppedResends).toBe(0);
  });

  it('never overwrites a prompt already confirmed as sent with turnId during an active retry', async () => {
    const cmdId = 'cmd-confirmed-1';
    let prompts = [makeUnknownPrompt({ id: 'opt-confirmed-1', clientCmdId: cmdId })];

    await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => {
        prompts = updater(prompts);
      },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: false, status: 503, data: null }),
      dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => {
        prompts = prompts.map((item) =>
          promptWithReceipt(item, { client_cmd_id: activeCmdId!, status: 'accepted', result: { turn: { id: 'turn-confirmed-sse' } } }),
        );
        return {
          ok: false,
          status: 409,
          data: null,
          errorCode: 'turn_changed',
          errorMessage: 'turn_changed',
          outcome: 'failed' as const,
          clientCmdId: activeCmdId!,
        };
      },
    });

    expect(prompts[0]?.status).toBe('sent');
    expect(prompts[0]?.turnId).toBe('turn-confirmed-sse');
    expect(prompts[0]?.errorCode).toBeUndefined();
  });
});

function installMemoryLocalStorage() {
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
  vi.stubGlobal('window', { localStorage: storage });
  return storage;
}

describe('remoteInFlightJournal synchronization during executeUnknownOutcomeRetry', () => {
  afterEach(() => {
    clearAllInFlightCmdJournal();
    vi.unstubAllGlobals();
  });

  it('persists rotated activeClientCmdId on terminal_failure so reload + resend reuses it with 0 duplicate executions (N=20)', async () => {
    installMemoryLocalStorage();
    let duplicateExecutions = 0;

    for (let i = 0; i < 20; i += 1) {
      clearAllInFlightCmdJournal();
      const executedIds = new Set<string>();
      const runnerId = 'runner-1';
      const hubSessionId = `hub-rot-${i}`;
      const command = buildSendPromptCommand({
        text: `deploy step ${i}`,
        acquireControl: true,
        permissionMode: remotePermissionSettings('auto').permission_mode,
      });
      const origCmdId = acquireDirectPromptCmdId(runnerId, hubSessionId, command, () => `cmd-a-orig-${i}`);
      const rotatedCmdId = `cmd-a-rot-${i}`;
      let prompts = [
        makeUnknownPrompt({
          id: `opt-rot-${i}`,
          runnerId,
          hubSessionId,
          text: `deploy step ${i}`,
          rawText: `deploy step ${i}`,
          clientCmdId: origCmdId,
          retryCommand: { hostGeneration: 'gen-1', command },
        }),
      ];

      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        makeCmdId: () => rotatedCmdId,
        setOptimisticPrompts: (updater) => {
          prompts = updater(prompts);
        },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({
          ok: true,
          status: 200,
          data: {
            binding: { hub_session_id: hubSessionId, workspace_path: '/repo', execution_state: 'idle', control_connected: true },
            commands: [
              {
                command: { client_cmd_id: origCmdId, hub_session_id: hubSessionId },
                receipt: { client_cmd_id: origCmdId, status: 'rejected', code: 'turn_conflict' },
              },
            ],
          },
        }),
        dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => {
          // Runner executes rotatedCmdId, then receipt is lost
          executedIds.add(activeCmdId!);
          return {
            ok: false,
            status: 504,
            data: null,
            errorCode: 'command_outcome_unknown',
            errorMessage: 'receipt lost',
            outcome: 'indeterminate' as const,
            clientCmdId: activeCmdId!,
          };
        },
      });

      expect(outcome).toBe('resent_failed');
      expect(prompts[0]?.clientCmdId).toBe(rotatedCmdId);

      // Simulate page reload and user resending the same prompt
      const reacquiredCmdId = acquireDirectPromptCmdId(runnerId, hubSessionId, command, () => `cmd-a-dup-${i}`);
      expect(reacquiredCmdId).toBe(rotatedCmdId);
      executedIds.add(reacquiredCmdId);
      if (executedIds.size > 1) {
        duplicateExecutions += 1;
      }
    }

    expect(duplicateExecutions).toBe(0);
  });

  it('persists refreshed turn-start digest on not_found steer upgrade so reload + resend reuses activeClientCmdId with 0 duplicate executions (N=20)', async () => {
    installMemoryLocalStorage();
    let duplicateExecutions = 0;

    for (let i = 0; i < 20; i += 1) {
      clearAllInFlightCmdJournal();
      const executedIds = new Set<string>();
      const runnerId = 'runner-1';
      const hubSessionId = `hub-steer-${i}`;
      const text = `follow-up prompt ${i}`;
      const steerCommand = buildSendPromptCommand({
        text,
        acquireControl: false,
        expectedTurnId: `turn-ended-${i}`,
        permissionMode: remotePermissionSettings('auto').permission_mode,
      });
      const origCmdId = acquireDirectPromptCmdId(runnerId, hubSessionId, steerCommand, () => `cmd-b-orig-${i}`);
      let prompts = [
        makeUnknownPrompt({
          id: `opt-steer-${i}`,
          runnerId,
          hubSessionId,
          text,
          rawText: text,
          clientCmdId: origCmdId,
          acquireControl: false,
          expectedTurnId: `turn-ended-${i}`,
          permissionMode: 'auto',
          retryCommand: { hostGeneration: 'gen-1', command: steerCommand },
        }),
      ];

      let dispatchedCommand: Record<string, unknown> | undefined;
      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => {
          prompts = updater(prompts);
        },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({
          ok: true,
          status: 200,
          data: {
            binding: { hub_session_id: hubSessionId, workspace_path: '/repo', execution_state: 'idle', control_connected: true },
            commands: [],
          },
        }),
        dispatchCommand: async (_r, _h, _g, cmd, activeCmdId) => {
          dispatchedCommand = cmd;
          // Runner executes upgraded turn-start command, then receipt is lost
          executedIds.add(activeCmdId!);
          return {
            ok: false,
            status: 504,
            data: null,
            errorCode: 'command_outcome_unknown',
            errorMessage: 'receipt lost',
            outcome: 'indeterminate' as const,
            clientCmdId: activeCmdId!,
          };
        },
      });

      expect(outcome).toBe('resent_failed');
      expect(dispatchedCommand).toBeDefined();
      expect(dispatchedCommand?.expected_turn_id).toBeUndefined();
      expect(dispatchedCommand?.acquire_control).toBe(true);

      // Simulate page reload in idle state and user resending the same text (turn-start command)
      const idleResendCommand = buildSendPromptCommand({
        text,
        acquireControl: true,
        permissionMode: remotePermissionSettings('auto').permission_mode,
      });
      const reacquiredCmdId = acquireDirectPromptCmdId(runnerId, hubSessionId, idleResendCommand, () => `cmd-b-dup-${i}`);
      expect(reacquiredCmdId).toBe(origCmdId);
      executedIds.add(reacquiredCmdId);
      if (executedIds.size > 1) {
        duplicateExecutions += 1;
      }
    }

    expect(duplicateExecutions).toBe(0);
  });

  it('clears the persisted journal entry on confirmed success or confirmed terminal failure so later intentional resends mint a fresh clientCmdId', async () => {
    installMemoryLocalStorage();
    const runnerId = 'runner-1';

    // Case 1: terminal_failure rotation -> confirmed success clears rotated ID
    const permissionMode = remotePermissionSettings('auto').permission_mode;
    const cmdOk = buildSendPromptCommand({ text: 'repeat ok', acquireControl: true, permissionMode });
    const hubOk = 'hub-clear-ok';
    const origOk = acquireDirectPromptCmdId(runnerId, hubOk, cmdOk, () => 'cmd-ok-orig');
    let promptsOk = [makeUnknownPrompt({ id: 'opt-ok', runnerId, hubSessionId: hubOk, clientCmdId: origOk, retryCommand: { hostGeneration: 'gen-1', command: cmdOk } })];

    const resOk = await executeUnknownOutcomeRetry({
      prompt: promptsOk[0]!,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      makeCmdId: () => 'cmd-ok-rot',
      setOptimisticPrompts: (u) => {
        promptsOk = u(promptsOk);
      },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({
        ok: true,
        status: 200,
        data: {
          commands: [{ command: { client_cmd_id: origOk, hub_session_id: hubOk }, receipt: { client_cmd_id: origOk, status: 'rejected', code: 'permission_denied' } }],
        },
      }),
      dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => ({
        ok: true,
        status: 200,
        data: { receipt: { client_cmd_id: activeCmdId, status: 'accepted', result: { turn: { id: 'turn-ok-1' } } } },
        outcome: 'executed' as const,
        clientCmdId: activeCmdId!,
      }),
    });

    expect(resOk).toBe('resent_ok');
    expect(hasDirectPromptCmdId(runnerId, hubOk)).toBe(false);
    expect(acquireDirectPromptCmdId(runnerId, hubOk, cmdOk, () => 'cmd-ok-next')).toBe('cmd-ok-next');

    // Case 2: not_found steer upgrade -> confirmed terminal failure clears journal entry
    const steerCmd = buildSendPromptCommand({ text: 'repeat fail', acquireControl: false, expectedTurnId: 'turn-old', permissionMode });
    const idleCmd = buildSendPromptCommand({ text: 'repeat fail', acquireControl: true, permissionMode });
    const hubFail = 'hub-clear-fail';
    const origFail = acquireDirectPromptCmdId(runnerId, hubFail, steerCmd, () => 'cmd-fail-orig');
    let promptsFail = [
      makeUnknownPrompt({
        id: 'opt-fail',
        runnerId,
        hubSessionId: hubFail,
        text: 'repeat fail',
        rawText: 'repeat fail',
        clientCmdId: origFail,
        acquireControl: false,
        expectedTurnId: 'turn-old',
        permissionMode: 'auto',
        retryCommand: { hostGeneration: 'gen-1', command: steerCmd },
      }),
    ];

    const resFail = await executeUnknownOutcomeRetry({
      prompt: promptsFail[0]!,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => {
        promptsFail = u(promptsFail);
      },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({
        ok: true,
        status: 200,
        data: {
          binding: { hub_session_id: hubFail, workspace_path: '/repo', execution_state: 'idle', control_connected: true },
          commands: [],
        },
      }),
      dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => ({
        ok: false,
        status: 409,
        data: null,
        errorCode: 'turn_not_active',
        errorMessage: 'turn_not_active',
        errorPayload: { ok: false, error: 'turn_not_active', receipt: { client_cmd_id: activeCmdId, status: 'rejected', code: 'turn_not_active' } },
        outcome: 'failed' as const,
        clientCmdId: activeCmdId!,
      }),
    });

    expect(resFail).toBe('resent_failed');
    expect(hasDirectPromptCmdId(runnerId, hubFail)).toBe(false);
    expect(acquireDirectPromptCmdId(runnerId, hubFail, idleCmd, () => 'cmd-fail-next')).toBe('cmd-fail-next');
  });
});

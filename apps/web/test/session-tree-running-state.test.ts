/**
 * Regression tests for `preserveFinishedCodexTurn` provider & cursor scoping across
 * SSE binding updates (`applyBindingUpdatesToSessions`) and snapshot polling (`stabilizeSessions`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { preserveFinishedCodexTurn } from '../src/lib/agenthubSessionTree';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';

const WORKSPACE_ID = 'ws-test-0123456789abcdef';

function makeRunner(): RemoteRunnerInfo {
  return {
    id: 'pc',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: [WORKSPACE_ID],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [],
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'pc',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-1',
    title: 'Remote Session',
    agent: 'claude',
    workspacePath: WORKSPACE_ID,
    providerSessionId: 'claude:session-1',
    online: true,
    executionState: 'completed',
    controlConnected: true,
    currentTurnId: null,
    bindingStateAtMs: 1_000,
    bindingCursor: 10,
    ...overrides,
  };
}

describe('preserveFinishedCodexTurn provider and cursor scoping', () => {
  it.each([
    ['claude', 'claude:session-1'],
    ['gemini', 'gemini:session-1'],
    ['antigravity', 'antigravity:session-1'],
    ['osmat', 'osmat:session-1'],
    ['acp', 'acp:session-1'],
    ['Claude Code', 'claude:session-2'],
  ])('allows turn-2 running state with currentTurnId=null for non-Codex provider %s across SSE and polling', (agent, providerSessionId) => {
    const runner = makeRunner();
    const prev = makeSession({ agent, providerSessionId, executionState: 'completed', bindingCursor: 10 });

    const sseNext = applyBindingUpdatesToSessions(
      [prev],
      [{
        runnerId: 'pc',
        cursor: 11,
        binding: {
          hub_session_id: 'hub-1',
          provider_session_id: providerSessionId,
          host_generation: 'gen-1',
          agent,
          execution_state: 'running',
          control_connected: true,
          current_turn_id: null,
        },
      }],
      [runner],
      1_100,
    );
    expect(sseNext[0]?.executionState).toBe('running');
    expect(sseNext[0]?.bindingCursor).toBe(11);

    const pollIncoming = makeSession({
      agent,
      providerSessionId,
      executionState: 'running',
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });
    const pollNext = stabilizeSessions([prev], [pollIncoming], 1_100, 11);
    expect(pollNext[0]?.executionState).toBe('running');
    expect(pollNext[0]?.bindingCursor).toBe(11);
  });

  it('does not let empty or unknown incoming agent mask a known non-Codex previous.agent', () => {
    for (const maskedAgent of ['', 'unknown', 'agent']) {
      const prev = makeSession({ agent: 'Claude Code', executionState: 'completed', bindingCursor: undefined });
      const incoming = makeSession({
        agent: maskedAgent,
        executionState: 'running',
        bindingStateAtMs: 1_200,
        bindingCursor: undefined,
      });
      const result = preserveFinishedCodexTurn(prev, incoming);
      expect(result.executionState).toBe('running');
    }
  });

  it('allows Codex turn-2 running when bindingCursor strictly advances, while guarding stale equal/missing cursors', () => {
    const runner = makeRunner();
    const codexUuid = '01950000-1234-7000-8000-abcdef123456';

    // Mixed Codex provider label with missing cursor stays guarded.
    const prevUncursorized = makeSession({
      agent: 'Codex CLI',
      providerSessionId: codexUuid,
      executionState: 'completed',
      bindingCursor: undefined,
    });
    const staleUncursorized = makeSession({
      agent: 'codex',
      providerSessionId: codexUuid,
      executionState: 'running',
      bindingStateAtMs: 1_100,
      bindingCursor: 15,
    });
    expect(preserveFinishedCodexTurn(prevUncursorized, staleUncursorized).executionState).toBe('completed');

    // Equal or missing incoming cursor on a cursorized Codex session stays guarded.
    const prevCursorized = makeSession({
      agent: 'codex',
      providerSessionId: codexUuid,
      executionState: 'completed',
      bindingCursor: 20,
    });
    for (const nonAdvancingCursor of [undefined, 19, 20] as const) {
      const stale = makeSession({
        agent: 'codex',
        providerSessionId: codexUuid,
        executionState: 'running',
        bindingStateAtMs: 1_100,
        bindingCursor: nonAdvancingCursor,
      });
      expect(preserveFinishedCodexTurn(prevCursorized, stale).executionState).toBe('completed');
    }

    // Equal cursor via snapshot polling stays guarded for Codex.
    const stalePoll = makeSession({
      agent: 'codex',
      providerSessionId: codexUuid,
      executionState: 'running',
      bindingStateAtMs: undefined,
      bindingCursor: undefined,
    });
    expect(stabilizeSessions([prevCursorized], [stalePoll], 1_100, 20)[0]?.executionState).toBe('completed');

    // Strictly advancing cursor allows new Codex running turn across direct call, SSE, and polling.
    const advancingDirect = makeSession({
      agent: 'Codex CLI',
      providerSessionId: codexUuid,
      executionState: 'running',
      bindingStateAtMs: 1_200,
      bindingCursor: 21,
    });
    expect(preserveFinishedCodexTurn(prevCursorized, advancingDirect).executionState).toBe('running');

    const advancingSse = applyBindingUpdatesToSessions(
      [prevCursorized],
      [{
        runnerId: 'pc',
        cursor: 21,
        binding: {
          hub_session_id: 'hub-1',
          provider_session_id: codexUuid,
          host_generation: 'gen-1',
          agent: 'codex',
          execution_state: 'running',
          control_connected: true,
          current_turn_id: null,
        },
      }],
      [runner],
      1_200,
    );
    expect(advancingSse[0]?.executionState).toBe('running');
    expect(advancingSse[0]?.bindingCursor).toBe(21);

    const advancingPoll = stabilizeSessions([prevCursorized], [stalePoll], 1_200, 21);
    expect(advancingPoll[0]?.executionState).toBe('running');
    expect(advancingPoll[0]?.bindingCursor).toBe(21);
  });

  it('N=50 regression: zero suppressed SSE or snapshot-poll turn-2 running transitions on controlled Claude sessions', () => {
    const runner = makeRunner();
    let suppressedSseTurns = 0;
    let suppressedPollTurns = 0;

    for (let i = 0; i < 50; i++) {
      const baseCursor = 100 + i * 2;
      const prev = makeSession({
        hubSessionId: `hub-claude-${i}`,
        agent: 'claude',
        providerSessionId: `claude:session-${i}`,
        executionState: 'completed',
        controlConnected: true,
        currentTurnId: null,
        bindingStateAtMs: 1_000 + i * 10,
        bindingCursor: baseCursor,
      });

      const sseResult = applyBindingUpdatesToSessions(
        [prev],
        [{
          runnerId: 'pc',
          cursor: baseCursor + 1,
          binding: {
            hub_session_id: prev.hubSessionId,
            provider_session_id: prev.providerSessionId,
            host_generation: 'gen-1',
            agent: 'claude',
            execution_state: 'running',
            control_connected: true,
            current_turn_id: null,
          },
        }],
        [runner],
        1_005 + i * 10,
      );
      if (sseResult[0]?.executionState !== 'running') {
        suppressedSseTurns += 1;
      }

      const pollIncoming = makeSession({
        hubSessionId: prev.hubSessionId,
        agent: 'claude',
        providerSessionId: prev.providerSessionId,
        executionState: 'running',
        controlConnected: true,
        currentTurnId: null,
        bindingStateAtMs: undefined,
        bindingCursor: undefined,
      });
      const pollResult = stabilizeSessions([prev], [pollIncoming], 1_005 + i * 10, baseCursor + 1);
      if (pollResult[0]?.executionState !== 'running') {
        suppressedPollTurns += 1;
      }
    }

    expect(suppressedSseTurns).toBe(0);
    expect(suppressedPollTurns).toBe(0);
  });
});

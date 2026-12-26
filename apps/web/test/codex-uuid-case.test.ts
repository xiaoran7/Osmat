/**
 * Regression tests for case-insensitive providerSessionId matching across the five Web sites:
 * - preserveFinishedCodexTurn (agenthubSessionTree.ts)
 * - resolveActiveContextUsage (agentHubHistory.ts)
 * - buildConnectingSessionPlaceholder (agentHubDiff.ts)
 * - reconcileSessionSnapshot (sessionStateFence.ts)
 * - applyBindingUpdatesToSessions (agentHubFsm.ts)
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { preserveFinishedCodexTurn, sameProviderSessionId } from '../src/lib/agenthubSessionTree';
import { buildConnectingSessionPlaceholder } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { resolveActiveContextUsage } from '../src/state/agentHubHistory';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';

const lowerUuid = '01950000-1234-7000-8000-abcdef123456';
const upperUuid = lowerUuid.toUpperCase();

const baseSession: RemoteSessionInfo = {
  runnerId: 'pc',
  hubSessionId: 'hub-1',
  hostGeneration: 'gen-1',
  title: 'Codex Session',
  agent: 'codex',
  workspacePath: 'ws-test-0123456789abcdef',
  providerSessionId: lowerUuid,
  online: true,
  executionState: 'completed',
  controlConnected: true,
  currentTurnId: null,
  bindingStateAtMs: 500,
};

const baseRunner: RemoteRunnerInfo = {
  id: 'pc',
  online: true,
  hostGeneration: 'gen-1',
  workspaces: ['ws-test-0123456789abcdef'],
  workspaceLabels: {},
  remoteFsSupported: true,
  candidates: [{
    provider: 'codex',
    providerSessionId: lowerUuid,
    executionState: 'idle',
    desktopActive: false,
    workspacePath: 'ws-test-0123456789abcdef',
    title: 'Mixed Case Thread',
    contextUsed: 42_000,
    contextWindow: 200_000,
  }],
};

describe('Case-insensitive providerSessionId matching across web sites', () => {
  it('prevents finished Codex turn regression and snapshot/FSM fence bypasses across 20/20 mixed-case trials', () => {
    let turnRegressions = 0;
    let fenceBypasses = 0;
    for (let i = 0; i < 20; i++) {
      const prev: RemoteSessionInfo = {
        ...baseSession,
        providerSessionId: i % 2 === 0 ? upperUuid : ` ${upperUuid} `,
        executionState: 'completed',
        bindingStateAtMs: 500 + i,
      };
      const staleRunning: RemoteSessionInfo = {
        ...baseSession,
        providerSessionId: lowerUuid,
        executionState: 'running',
        bindingStateAtMs: undefined,
      };

      const preserved = preserveFinishedCodexTurn(prev, staleRunning);
      if (preserved.executionState !== 'completed') {
        turnRegressions += 1;
      }

      const fencedSnapshot = reconcileSessionSnapshot(prev, staleRunning, 400 + i);
      if (fencedSnapshot !== prev) {
        fenceBypasses += 1;
      }

      const fencedFsm = applyBindingUpdatesToSessions(
        [prev],
        [{
          runnerId: 'pc',
          binding: {
            hub_session_id: 'hub-1',
            provider_session_id: lowerUuid,
            host_generation: 'gen-1',
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-old',
          },
        }],
        [baseRunner],
        400 + i,
      );
      if (fencedFsm[0]?.executionState !== 'completed') {
        fenceBypasses += 1;
      }
    }
    expect(turnRegressions).toBe(0);
    expect(fenceBypasses).toBe(0);
  });

  it('resolves active context usage and connecting placeholders with mixed-case UUIDs without matching empty IDs', () => {
    expect(sameProviderSessionId(upperUuid, ` ${lowerUuid} `)).toBe(true);
    expect(sameProviderSessionId(lowerUuid, 'other-uuid')).toBe(false);

    const usage = resolveActiveContextUsage(
      { ...baseSession, providerSessionId: upperUuid },
      baseRunner,
      null,
      false,
      [],
    );
    expect(usage).toMatchObject({ used: 42_000, window: 200_000 });

    // Empty/undefined providerSessionId must never match a candidate with empty providerSessionId.
    const emptyRunner: RemoteRunnerInfo = {
      ...baseRunner,
      candidates: [{ ...baseRunner.candidates[0]!, providerSessionId: '' }],
    };
    const emptyUsage = resolveActiveContextUsage(
      { ...baseSession, providerSessionId: undefined },
      emptyRunner,
      null,
      false,
      [],
    );
    expect(emptyUsage).toBeNull();

    const placeholder = buildConnectingSessionPlaceholder(
      { runnerId: 'pc', hubSessionId: upperUuid },
      [baseRunner],
    );
    expect(placeholder.agent).toBe('codex');
    expect(placeholder.title).toBe('Mixed Case Thread');
    expect(placeholder.providerSessionId).toBe(lowerUuid);
  });

  it('still allows legitimate transitions when providerSessionId actually changes or timestamp is newer', () => {
    const prev: RemoteSessionInfo = { ...baseSession, providerSessionId: upperUuid, bindingStateAtMs: 500 };
    const newerSameThread: RemoteSessionInfo = {
      ...baseSession,
      providerSessionId: lowerUuid,
      executionState: 'idle',
      controlConnected: false,
      bindingStateAtMs: undefined,
    };
    const acceptedNewer = reconcileSessionSnapshot(prev, newerSameThread, 600);
    expect(acceptedNewer.controlConnected).toBe(false);
    expect(acceptedNewer.bindingStateAtMs).toBe(600);

    const differentThread: RemoteSessionInfo = {
      ...baseSession,
      providerSessionId: '01950000-1234-7000-8000-999999999999',
      executionState: 'running',
      bindingStateAtMs: undefined,
    };
    expect(preserveFinishedCodexTurn(prev, differentThread).executionState).toBe('running');
    expect(reconcileSessionSnapshot(prev, differentThread, 400).providerSessionId).toBe(differentThread.providerSessionId);
  });
});

/**
 * Regression tests for Codex release convergence and post-release desktop occupancy fencing
 * across `agenthubSessionOccupancy.ts`, `agenthubSessionTree.ts`, and `codexControlView.ts`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  deriveAgentHubSessionStatus,
  enrichSessionsWithRunners,
  isRemoteSessionRunning,
} from '../src/lib/agenthubSessionTree';
import { applyConfirmedControlWithOutcome } from '../src/lib/codexControlView';
import { mergeDedupedRemoteSessions } from '../../server/src/local-runner-merge';

const WS_ID = 'ws-test-0123456789abcdef';

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'pc-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-1',
    title: 'Codex handoff',
    agent: 'codex',
    workspacePath: WS_ID,
    providerSessionId: '01950000-0000-7000-8000-000000000001',
    online: true,
    executionState: 'unknown',
    controlConnected: false,
    currentTurnId: null,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<RemoteDiscoveryCandidate> = {}): RemoteDiscoveryCandidate {
  return {
    provider: 'codex',
    providerSessionId: '01950000-0000-7000-8000-000000000001',
    executionState: 'running',
    desktopActive: true,
    workspacePath: WS_ID,
    title: 'Codex handoff',
    ...overrides,
  };
}

function makeRunner(candidates: RemoteDiscoveryCandidate[], overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'pc-1',
    online: true,
    hostGeneration: 'gen-1',
    candidates,
    workspaces: [WS_ID],
    workspaceLabels: {},
    remoteFsSupported: true,
    ...overrides,
  };
}

describe('Codex release convergence & occupancy fence', () => {
  it('converges release in applyConfirmedControlWithOutcome after server merge clears stale desktop_active (20/20)', () => {
    let converged = 0;
    for (let i = 0; i < 20; i++) {
      const pid = `01950000-0000-7000-8000-${String(i).padStart(12, '0')}`;
      const hid = `hub-rel-${i}`;
      const merged = mergeDedupedRemoteSessions(
        [{
          runner_id: 'pc-1',
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          online: true,
          host_generation: 'gen-1',
          desktop_active: true,
          control_connected: false,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_010_000 + i,
          binding: {
            hub_session_id: hid,
            provider_session_id: pid,
            host_generation: 'gen-1',
            desktop_active: true,
            control_connected: false,
            execution_state: 'running',
            last_activity_at_ms: 1_700_000_010_000 + i,
          },
        }],
        'pc-1',
        'gen-1',
        [{
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          host_generation: 'gen-1',
          control_connected: false,
          execution_state: 'releasing_control',
        }],
        new Map(),
      );
      const row = merged[0]!;
      const session = makeSession({
        hubSessionId: hid,
        providerSessionId: pid,
        executionState: String(row.execution_state),
        controlConnected: Boolean(row.control_connected),
        desktopActive: Boolean(row.desktop_active),
        bindingStateAtMs: 1_700_000_020_000 + i,
      });
      const outcome = applyConfirmedControlWithOutcome(
        [session],
        'pc-1',
        {
          hubSessionId: hid,
          hostGeneration: 'gen-1',
          providerSessionId: pid,
          controlConnected: false,
          executionState: 'unknown',
          currentTurnId: null,
        },
        1_700_000_021_000 + i,
      );
      expect(outcome.accepted).toBe(true);
      expect(outcome.sessions[0]?.executionState).toBe('unknown');
      expect(outcome.sessions[0]?.controlConnected).toBe(false);
      if (outcome.accepted) converged += 1;
    }
    expect(converged).toBe(20);
  });

  it('preserves authoritative cand.desktopActive: true and live sidebar status when Desktop resumes with candidateAt <= bindingStateAtMs (20/20)', () => {
    let preserved = 0;
    for (let i = 0; i < 20; i++) {
      const pid = `01950000-0000-7000-8000-${String(100 + i).padStart(12, '0')}`;
      const releaseAt = 1_700_000_100_000 + i * 1_000;
      const released = makeSession({
        hubSessionId: `hub-resume-${i}`,
        providerSessionId: pid,
        executionState: i % 2 === 0 ? 'unknown' : 'idle',
        desktopActive: false,
        bindingStateAtMs: releaseAt,
      });
      // Workstation rollout mtime lags browser wall clock by 5s (or equals it)
      const candAt = releaseAt - (i % 5) * 1_000;
      const runner = makeRunner([
        makeCandidate({
          providerSessionId: pid,
          executionState: i % 3 === 0 ? 'idle' : 'running',
          desktopActive: true,
          lastActivityAtMs: candAt,
        }),
      ]);
      const enriched = enrichSessionsWithRunners([released], [runner])[0]!;
      expect(enriched.desktopActive).toBe(true);
      expect(isRemoteSessionRunning(enriched)).toBe(true);
      const status = deriveAgentHubSessionStatus({
        executionState: enriched.executionState,
        controlConnected: enriched.controlConnected,
        desktopActive: enriched.desktopActive,
        online: enriched.online,
        isEn: true,
      });
      expect(status).toEqual({
        dotClass: 'running',
        badgeLabel: 'Running on PC',
        badgeKind: 'shimmer',
      });
      if (enriched.desktopActive) preserved += 1;
    }
    expect(preserved).toBe(20);
  });

  it('preserves releasing_control, controlled-session, sibling-owner, offline, and stale-generation guards', () => {
    const pid = '01950000-0000-7000-8000-000000000200';
    const liveRunner = makeRunner([
      makeCandidate({
        providerSessionId: pid,
        executionState: 'running',
        desktopActive: true,
        lastActivityAtMs: 1_700_000_090_000,
      }),
    ]);

    // 1. releasing_control must not flip to desktopActive
    const releasing = makeSession({
      providerSessionId: pid,
      executionState: 'releasing_control',
      bindingStateAtMs: 1_700_000_100_000,
    });
    const releasingOut = enrichSessionsWithRunners([releasing], [liveRunner])[0]!;
    expect(releasingOut.executionState).toBe('releasing_control');
    expect(releasingOut.desktopActive).toBe(false);

    // 2. controlled session must not report desktopActive
    const controlled = makeSession({
      providerSessionId: pid,
      controlConnected: true,
      executionState: 'idle',
      bindingStateAtMs: 1_700_000_100_000,
    });
    const controlledOut = enrichSessionsWithRunners([controlled], [liveRunner])[0]!;
    expect(controlledOut.controlConnected).toBe(true);
    expect(controlledOut.desktopActive).toBe(false);

    // 3. uncontrolled sibling of a controlled session must not report desktopActive
    const sibling = makeSession({
      hubSessionId: 'hub-sibling',
      providerSessionId: pid,
      controlConnected: false,
      executionState: 'idle',
      bindingStateAtMs: 1_700_000_100_000,
    });
    const siblingOut = enrichSessionsWithRunners([controlled, sibling], [liveRunner])[1]!;
    expect(siblingOut.desktopActive).toBe(false);

    // 4. stale hostGeneration clears stale controlConnected, currentTurnId, and desktopActive when new host has no live candidate
    const staleGen = makeSession({
      providerSessionId: pid,
      hostGeneration: 'gen-old',
      controlConnected: true,
      currentTurnId: 'turn-old',
      executionState: 'unknown',
      desktopActive: true,
      bindingStateAtMs: 1_700_000_100_000,
    });
    const staleGenOut = enrichSessionsWithRunners([staleGen], [makeRunner([])])[0]!;
    expect(staleGenOut.executionState).toBe('idle');
    expect(staleGenOut.controlConnected).toBe(false);
    expect(staleGenOut.currentTurnId).toBeNull();
    expect(staleGenOut.desktopActive).toBe(false);

    // 5. genuinely older workstation candidate (same-clock lastActivityAtMs) is rejected
    const newerWorkstationSession = makeSession({
      providerSessionId: pid,
      executionState: 'idle',
      lastActivityAtMs: 1_700_000_200_000,
      bindingStateAtMs: 1_700_000_205_000,
    });
    const olderCandOut = enrichSessionsWithRunners([newerWorkstationSession], [liveRunner])[0]!;
    expect(olderCandOut.executionState).toBe('idle');
    expect(olderCandOut.desktopActive).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import {
  mergeHelloRunners,
  mergeSlimRunnersWithoutFlash,
  sanitizeColdCachedSessions,
  stabilizeSessions,
} from '../src/state/agentHubDiff';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';
import { retainMissingSessions } from '../src/state/agentHubGatewayFeedback';
import { deriveAgentHubSessionStatus } from '../src/lib/agenthubSessionTree';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['/ws/app'],
    workspaceLabels: { '/ws/app': 'App' },
    remoteFsSupported: true,
    hasFullDiscovery: true,
    candidates: [
      {
        provider: 'codex',
        providerSessionId: 'cand-1',
        workspacePath: '/ws/app',
        title: 'Live task',
        executionState: 'running',
        desktopActive: true,
      },
    ],
    pendingApprovals: [
      {
        approvalId: 'apr-1',
        hubSessionId: 'hub-1',
        toolName: 'bash',
      },
    ],
    pendingQuestions: [
      {
        questionId: 'q-1',
        hubSessionId: 'hub-1',
        prompt: 'Proceed?',
      },
    ],
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    providerSessionId: 'prov-1',
    title: 'Active task',
    agent: 'codex',
    workspacePath: '/ws/app',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: 'gen-1',
    online: true,
    ...overrides,
  };
}

describe('online, hostGeneration, and waiting-state convergence guards', () => {
  it('clears hasFullDiscovery, pending interventions, and candidate activity when a same-generation runner goes offline', () => {
    const prev = makeRunner({ online: true, hostGeneration: 'gen-1', hasFullDiscovery: true });
    const offlineSlim = makeRunner({
      online: false,
      hostGeneration: 'gen-1',
      hasFullDiscovery: false,
      candidates: [],
      pendingApprovals: undefined,
      pendingQuestions: undefined,
    });

    const [merged] = mergeSlimRunnersWithoutFlash([prev], [offlineSlim]);
    expect(merged).toBeDefined();
    expect(merged!.online).toBe(false);
    expect(merged!.hasFullDiscovery).toBe(false);
    expect(merged!.pendingApprovals).toBeUndefined();
    expect(merged!.pendingQuestions).toBeUndefined();
    // Candidate title/workspace are retained for sidebar continuity, but live flags are stripped
    expect(merged!.candidates).toHaveLength(1);
    expect(merged!.candidates[0]?.title).toBe('Live task');
    expect(merged!.candidates[0]?.executionState).toBeUndefined();
    expect(merged!.candidates[0]?.desktopActive).toBeUndefined();

    // When the runner reconnects on the same generation, hasFullDiscovery stays false so /hello refreshes
    const reconnectedSlim = makeRunner({
      online: true,
      hostGeneration: 'gen-1',
      hasFullDiscovery: false,
      candidates: [],
      pendingApprovals: undefined,
      pendingQuestions: undefined,
    });
    const [reconnected] = mergeSlimRunnersWithoutFlash([merged!], [reconnectedSlim]);
    expect(reconnected!.hasFullDiscovery).toBe(false);
  });

  it('fences stale gen-1 /hello responses from overwriting a newer gen-2 runner while allowing first-time and same-base upgrades', () => {
    const gen2Runner = makeRunner({
      hostGeneration: 'gen-2',
      hasFullDiscovery: false,
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'cand-new',
          workspacePath: '/ws/app',
          title: 'Gen-2 task',
          executionState: 'idle',
        },
      ],
      pendingApprovals: [],
      pendingQuestions: [],
    });
    const staleGen1Hello = makeRunner({
      hostGeneration: 'gen-1',
      hasFullDiscovery: true,
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'cand-stale',
          workspacePath: '/ws/app',
          title: 'Stale Gen-1 task',
          executionState: 'running',
          desktopActive: true,
        },
      ],
    });

    // Direct call without expectedGenById rejects mismatched generation
    const mergedDirect = mergeHelloRunners([gen2Runner], new Map([[gen2Runner.id, staleGen1Hello]]));
    expect(mergedDirect[0]?.hostGeneration).toBe('gen-2');
    expect(mergedDirect[0]?.candidates.map((c) => c.providerSessionId)).toEqual(['cand-new']);
    expect(mergedDirect[0]?.pendingApprovals).toEqual([]);

    // Call with expectedGenById='gen-1' also rejects because current advanced to 'gen-2'
    const mergedWithExpected = mergeHelloRunners(
      [gen2Runner],
      new Map([[gen2Runner.id, staleGen1Hello]]),
      new Map([[gen2Runner.id, 'gen-1']]),
    );
    expect(mergedWithExpected[0]?.hostGeneration).toBe('gen-2');
    expect(mergedWithExpected[0]?.candidates.map((c) => c.providerSessionId)).toEqual(['cand-new']);

    // First-time /hello when prev.hostGeneration is empty applies normally
    const emptyGenRunner = makeRunner({ hostGeneration: '', hasFullDiscovery: false, candidates: [] });
    const firstHello = mergeHelloRunners(
      [emptyGenRunner],
      new Map([[emptyGenRunner.id, staleGen1Hello]]),
      new Map([[emptyGenRunner.id, '']]),
    );
    expect(firstHello[0]?.hostGeneration).toBe('gen-1');
    expect(firstHello[0]?.hasFullDiscovery).toBe(true);

    // Legitimate upgrade: request started on gen-1, store is still gen-1, /hello returns gen-2
    const gen1Runner = makeRunner({ hostGeneration: 'gen-1', hasFullDiscovery: false });
    const upgraded = mergeHelloRunners(
      [gen1Runner],
      new Map([[gen1Runner.id, { ...gen2Runner, hasFullDiscovery: true }]]),
      new Map([[gen1Runner.id, 'gen-1']]),
    );
    expect(upgraded[0]?.hostGeneration).toBe('gen-2');
    expect(upgraded[0]?.hasFullDiscovery).toBe(true);
  });

  it('fences older snapshots lacking providerSessionId from reverting SSE-populated running sessions back to idle', () => {
    const ssePopulated = makeSession({
      providerSessionId: 'codex-thread-new',
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-42',
      bindingStateAtMs: 1_500,
    });
    const staleSnapshot = makeSession({
      providerSessionId: undefined,
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
    });

    const reconciled = reconcileSessionSnapshot(ssePopulated, staleSnapshot, 1_000);
    expect(reconciled).toBe(ssePopulated);
    expect(reconciled.executionState).toBe('running');
    expect(reconciled.providerSessionId).toBe('codex-thread-new');

    const stabilized = stabilizeSessions([ssePopulated], [staleSnapshot], 1_000);
    expect(stabilized[0]?.executionState).toBe('running');
    expect(stabilized[0]?.providerSessionId).toBe('codex-thread-new');

    // A genuine rebind to a different non-empty providerSessionId still applies
    const rebound = makeSession({
      providerSessionId: 'codex-thread-rebound',
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
    });
    expect(reconcileSessionSnapshot(ssePopulated, rebound, 1_000).providerSessionId).toBe('codex-thread-rebound');
  });

  it('strips waiting states on offline retention, cold cache hydration, and offline badge derivation while preserving pendingCount badges', () => {
    const waitingPermission = makeSession({
      hubSessionId: 'hub-perm',
      providerSessionId: 'prov-perm',
      title: 'Cached Permission Task',
      executionState: 'awaiting_permission',
      currentTurnId: 'turn-p',
      controlConnected: true,
      online: true,
    });
    const waitingInput = makeSession({
      hubSessionId: 'hub-input',
      providerSessionId: 'prov-input',
      title: 'Cached Input Task',
      executionState: 'awaiting_input',
      currentTurnId: 'turn-i',
      controlConnected: true,
      online: true,
    });

    // Offline retention strips waiting states to idle while keeping cached title and workspace
    const retained = retainMissingSessions(
      { cursor: 0, runners: [], sessions: [] },
      { cursor: 12, runners: [], sessions: [waitingPermission, waitingInput] },
      'unavailable',
    );
    expect(retained.sessions).toHaveLength(2);
    expect(retained.sessions[0]).toMatchObject({
      title: 'Cached Permission Task',
      workspacePath: '/ws/app',
      online: false,
      executionState: 'idle',
      currentTurnId: null,
    });
    expect(retained.sessions[1]).toMatchObject({
      title: 'Cached Input Task',
      online: false,
      executionState: 'idle',
      currentTurnId: null,
    });

    // Cold cache (> 60s old) strips waiting states to idle
    const now = 500_000;
    const cold = sanitizeColdCachedSessions(now - 120_000, [waitingPermission, waitingInput], now);
    expect(cold[0]?.executionState).toBe('idle');
    expect(cold[0]?.currentTurnId).toBeNull();
    expect(cold[1]?.executionState).toBe('idle');
    expect(cold[1]?.currentTurnId).toBeNull();

    // Offline session without active pendingCount must not render waiting badges
    expect(deriveAgentHubSessionStatus({
      executionState: 'awaiting_permission',
      online: false,
      pendingCount: 0,
    })).toEqual({ dotClass: 'idle', badgeLabel: '', badgeKind: 'none' });
    expect(deriveAgentHubSessionStatus({
      executionState: 'awaiting_input',
      online: false,
      pendingCount: 0,
    })).toEqual({ dotClass: 'idle', badgeLabel: '', badgeKind: 'none' });

    // Active pendingCount > 0 still renders waiting badge even if online is false
    expect(deriveAgentHubSessionStatus({
      executionState: 'idle',
      online: false,
      pendingCount: 1,
    }).dotClass).toBe('waiting');

    // Online waiting states continue to render waiting badges
    expect(deriveAgentHubSessionStatus({
      executionState: 'awaiting_permission',
      online: true,
      pendingCount: 0,
    }).dotClass).toBe('waiting');
    expect(deriveAgentHubSessionStatus({
      executionState: 'awaiting_input',
      online: true,
      pendingCount: 0,
    }).dotClass).toBe('waiting');
  });
});

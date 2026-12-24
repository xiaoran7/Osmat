/**
 * Regression tests for remote intervention snapshot reconciliation and
 * turn/completed approval fencing.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import { mergeSlimRunnersWithoutFlash } from '../src/state/agentHubDiff';
import {
  applyGlobalStreamFrameToInterventions,
  interventionKey,
  questionKey,
  reconcileSnapshotInterventions,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubInterventions';

const extractApprovals = (runner: RemoteRunnerInfo): Array<[string, GlobalRemoteApproval]> =>
  (runner.pendingApprovals ?? []).map((app) => [
    interventionKey(runner.id, app.hubSessionId, app.approvalId),
    { ...app, runnerId: runner.id },
  ]);

const extractQuestions = (runner: RemoteRunnerInfo): Array<[string, GlobalRemoteQuestion]> =>
  (runner.pendingQuestions ?? []).map((q) => [
    questionKey(runner.id, q),
    { ...q, runnerId: runner.id },
  ]);

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'r1',
    online: true,
    hostGeneration: 'g1',
    workspaces: ['/ws'],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [],
    hasFullDiscovery: true,
    pendingApprovals: [],
    pendingQuestions: [],
    ...overrides,
  };
}

describe('reconcileSnapshotInterventions from incomingRunners', () => {
  it('does not resurrect resolved approvals or questions on subsequent slim polls while preserving unresolved and SSE-only items', () => {
    const resolvedApp = { approvalId: 'app-1', hubSessionId: 'hub-A', hostGeneration: 'g1', turnId: 'turn-1' };
    const unresolvedApp = { approvalId: 'app-2', hubSessionId: 'hub-B', hostGeneration: 'g1', turnId: 'turn-2' };
    const sseOnlyApp: GlobalRemoteApproval = {
      runnerId: 'r1',
      approvalId: 'app-sse',
      hubSessionId: 'hub-C',
      hostGeneration: 'g1',
      turnId: 'turn-3',
    };

    const resolvedQ = {
      questionId: 'q-1',
      hubSessionId: 'hub-A',
      hostGeneration: 'g1',
      turnId: 'turn-1',
      prompt: 'Resolved?',
      options: [],
      multiSelect: false,
    };
    const unresolvedQ = {
      questionId: 'q-2',
      hubSessionId: 'hub-B',
      hostGeneration: 'g1',
      turnId: 'turn-2',
      prompt: 'Still open?',
      options: [],
      multiSelect: false,
    };
    const sseOnlyQ: GlobalRemoteQuestion = {
      runnerId: 'r1',
      questionId: 'q-sse',
      hubSessionId: 'hub-C',
      hostGeneration: 'g1',
      turnId: 'turn-3',
      prompt: 'From SSE?',
      options: [],
      multiSelect: false,
    };

    const prevRunners = [
      makeRunner({
        pendingApprovals: [resolvedApp, unresolvedApp],
        pendingQuestions: [resolvedQ, unresolvedQ],
      }),
    ];
    const incomingSlim = [
      makeRunner({
        hasFullDiscovery: false,
        pendingApprovals: [],
        pendingQuestions: [],
      }),
    ];
    // mergeSlimRunnersWithoutFlash carries forward prev.pendingApprovals/pendingQuestions
    const nextRunners = mergeSlimRunnersWithoutFlash(prevRunners, incomingSlim);
    expect(nextRunners[0]?.pendingApprovals).toHaveLength(2);
    expect(nextRunners[0]?.pendingQuestions).toHaveLength(2);

    // User resolved app-1 and q-1; only unresolved + SSE-only remain in global maps
    const prevApprovals: Record<string, GlobalRemoteApproval> = {
      [interventionKey('r1', 'hub-B', 'app-2')]: { ...unresolvedApp, runnerId: 'r1' },
      [interventionKey('r1', 'hub-C', 'app-sse')]: sseOnlyApp,
    };
    const prevQuestions: Record<string, GlobalRemoteQuestion> = {
      [questionKey('r1', unresolvedQ)]: { ...unresolvedQ, runnerId: 'r1' },
      [questionKey('r1', sseOnlyQ)]: sseOnlyQ,
    };

    const nextApprovals = reconcileSnapshotInterventions(
      prevApprovals,
      prevRunners,
      incomingSlim,
      nextRunners,
      { snapshotStale: false, gatewayPartial: false },
      extractApprovals,
    );
    const nextQuestions = reconcileSnapshotInterventions(
      prevQuestions,
      prevRunners,
      incomingSlim,
      nextRunners,
      { snapshotStale: false, gatewayPartial: false },
      extractQuestions,
    );

    expect(Object.keys(nextApprovals).sort()).toEqual([
      interventionKey('r1', 'hub-B', 'app-2'),
      interventionKey('r1', 'hub-C', 'app-sse'),
    ].sort());
    expect(Object.keys(nextQuestions).sort()).toEqual([
      questionKey('r1', unresolvedQ),
      questionKey('r1', sseOnlyQ),
    ].sort());
  });

  it('replaces runner entries authoritatively on full discovery and clears stale entries on generation change or offline', () => {
    const oldApp: GlobalRemoteApproval = {
      runnerId: 'r1',
      approvalId: 'app-old',
      hubSessionId: 'hub-A',
      hostGeneration: 'g1',
      turnId: 'turn-1',
    };
    const freshApp = { approvalId: 'app-fresh', hubSessionId: 'hub-A', hostGeneration: 'g1', turnId: 'turn-2' };
    const prevApprovals: Record<string, GlobalRemoteApproval> = {
      [interventionKey('r1', 'hub-A', 'app-old')]: oldApp,
    };
    const prevRunners = [makeRunner({ pendingApprovals: [oldApp] })];

    // Full authoritative discovery replaces old entries with incoming raw entries
    const fullIncoming = [makeRunner({ hasFullDiscovery: true, pendingApprovals: [freshApp] })];
    const fullNext = mergeSlimRunnersWithoutFlash(prevRunners, fullIncoming);
    const afterFull = reconcileSnapshotInterventions(
      prevApprovals,
      prevRunners,
      fullIncoming,
      fullNext,
      { snapshotStale: false, gatewayPartial: false },
      extractApprovals,
    );
    expect(Object.keys(afterFull)).toEqual([interventionKey('r1', 'hub-A', 'app-fresh')]);

    // Generation change clears runner interventions and skips extraction on that tick
    const genChangedIncoming = [makeRunner({ hostGeneration: 'g2', hasFullDiscovery: false, pendingApprovals: [freshApp] })];
    const genChangedNext = mergeSlimRunnersWithoutFlash(prevRunners, genChangedIncoming);
    const afterGenChange = reconcileSnapshotInterventions(
      prevApprovals,
      prevRunners,
      genChangedIncoming,
      genChangedNext,
      { snapshotStale: false, gatewayPartial: false },
      extractApprovals,
    );
    expect(Object.keys(afterGenChange)).toEqual([]);

    // Offline runner (non-partial gateway) clears runner interventions
    const offlineIncoming = [makeRunner({ online: false, hasFullDiscovery: true, pendingApprovals: [freshApp] })];
    const offlineNext = mergeSlimRunnersWithoutFlash(prevRunners, offlineIncoming);
    const afterOffline = reconcileSnapshotInterventions(
      prevApprovals,
      prevRunners,
      offlineIncoming,
      offlineNext,
      { snapshotStale: false, gatewayPartial: false },
      extractApprovals,
    );
    expect(Object.keys(afterOffline)).toEqual([]);
  });
});

describe('applyGlobalStreamFrameToInterventions turn/completed approval fencing', () => {
  it('preserves newer-turn and newer-generation approvals while pruning matching turn completions', () => {
    let approvals: Record<string, GlobalRemoteApproval> = {
      [interventionKey('r1', 'hub-A', 'app-t2')]: {
        runnerId: 'r1',
        approvalId: 'app-t2',
        hubSessionId: 'hub-A',
        hostGeneration: 'g2',
        turnId: 'turn-2',
      },
      [interventionKey('r1', 'hub-B', 'app-other-session')]: {
        runnerId: 'r1',
        approvalId: 'app-other-session',
        hubSessionId: 'hub-B',
        hostGeneration: 'g2',
        turnId: 'turn-2',
      },
    };
    let questions: Record<string, GlobalRemoteQuestion> = {};
    const apply = (frame: { runner_id: string; payload: Record<string, unknown> }) =>
      applyGlobalStreamFrameToInterventions(
        frame,
        (updater) => { approvals = updater(approvals); },
        (updater) => { questions = updater(questions); },
        () => {},
      );

    // Delayed turn/completed for older turn-1 on same generation must preserve turn-2 approval
    apply({
      runner_id: 'r1',
      payload: {
        type: 'event',
        event: {
          kind: 'turn/completed',
          binding: { hub_session_id: 'hub-A', runner_id: 'r1', host_generation: 'g2' },
          raw: { params: { turn: { id: 'turn-1' } } },
        },
      },
    });
    expect(Object.keys(approvals)).toContain(interventionKey('r1', 'hub-A', 'app-t2'));

    // Delayed turn/completed for older host_generation g1 (even with matching turn-2) must preserve g2 approval
    apply({
      runner_id: 'r1',
      payload: {
        type: 'event',
        event: {
          kind: 'turn/completed',
          binding: { hub_session_id: 'hub-A', runner_id: 'r1', host_generation: 'g1' },
          turn_id: 'turn-2',
        },
      },
    });
    expect(Object.keys(approvals)).toContain(interventionKey('r1', 'hub-A', 'app-t2'));

    // Matching turn-2 and host_generation g2 prunes hub-A approval without affecting hub-B
    apply({
      runner_id: 'r1',
      payload: {
        type: 'event',
        event: {
          kind: 'turn/completed',
          binding: { hub_session_id: 'hub-A', runner_id: 'r1', host_generation: 'g2' },
          raw: { params: { turn: { id: 'turn-2' } } },
        },
      },
    });
    expect(Object.keys(approvals)).toEqual([interventionKey('r1', 'hub-B', 'app-other-session')]);

    // Legacy turn/completed without turn or host_generation still clears matching session approval
    apply({
      runner_id: 'r1',
      payload: {
        type: 'event',
        event: {
          kind: 'turn/completed',
          binding: { hub_session_id: 'hub-B', runner_id: 'r1' },
        },
      },
    });
    expect(Object.keys(approvals)).toEqual([]);
    expect(questions).toEqual({});
  });
});

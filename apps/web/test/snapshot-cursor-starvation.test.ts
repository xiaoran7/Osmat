/**
 * Regression tests for snapshot cursor starvation and monotonic cursor clamping.
 * Ensures an in-flight SSE cursor tick on Workstation A never drops Workstation B
 * runner updates, /hello hydration, error clearing, or non-stale sessions while
 * keeping stale active session bindings and stale interventions fenced.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import {
  mergeSlimRunnersWithoutFlash,
  stabilizeRunners,
  stabilizeSessions,
} from '../src/state/agentHubDiff';
import { resolveGatewaySnapshotFeedback } from '../src/state/agentHubGatewayFeedback';
import { createRunnerHelloTracker } from '../src/state/agentHubHelloTracker';
import {
  interventionKey,
  reconcileSnapshotInterventions,
  type GlobalRemoteApproval,
} from '../src/state/agentHubInterventions';

const makeRunner = (overrides: Partial<RemoteRunnerInfo> & { id: string }): RemoteRunnerInfo => ({
  deviceName: `Host ${overrides.id}`,
  online: true,
  hostGeneration: `gen-${overrides.id}`,
  workspaces: ['/ws'],
  workspaceLabels: { '/ws': 'ws' },
  remoteFsSupported: true,
  candidates: [],
  hasFullDiscovery: true,
  models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'codex' }],
  ...overrides,
});

const makeSession = (overrides: Partial<RemoteSessionInfo> & { runnerId: string; hubSessionId: string }): RemoteSessionInfo => ({
  providerSessionId: `prov-${overrides.hubSessionId}`,
  title: `Session ${overrides.hubSessionId}`,
  agent: 'codex',
  workspacePath: '/ws',
  executionState: 'idle',
  controlConnected: false,
  hostGeneration: `gen-${overrides.runnerId}`,
  online: true,
  currentTurnId: null,
  ...overrides,
});

describe('Snapshot cursor starvation & monotonic clamping', () => {
  it('reconciles Workstation B runner updates, /hello hydration, and error clearing during Workstation A SSE bursts while fencing stale state', () => {
    const snapshotStartedAt = 10_000;
    const helloTracker = createRunnerHelloTracker();
    helloTracker.beginAttempt('ws-a', snapshotStartedAt, false);
    helloTracker.finishAttempt('ws-a', 1, true, snapshotStartedAt);

    // Initial state before snapshot returns: Workstation A is streaming SSE frames
    // (advancing globalCursor from 100 -> 150 and delivering a fresher SSE approval + active turn).
    const globalCursor = 150;
    const snapshotCursor = 80;
    const prevRunners: RemoteRunnerInfo[] = [
      makeRunner({ id: 'ws-a' }),
    ];
    const prevSessions: RemoteSessionInfo[] = [
      makeSession({
        runnerId: 'ws-a',
        hubSessionId: 'sess-a',
        executionState: 'running',
        controlConnected: true,
        currentTurnId: 'turn-live',
        bindingStateAtMs: snapshotStartedAt + 50,
      }),
    ];
    const sseApprovalKey = interventionKey('ws-a', 'sess-a', 'app-live');
    const prevApprovals: Record<string, GlobalRemoteApproval> = {
      [sseApprovalKey]: {
        approvalId: 'app-live',
        runnerId: 'ws-a',
        hubSessionId: 'sess-a',
        turnId: 'turn-live',
        hostGeneration: 'gen-ws-a',
        toolName: 'exec',
        summary: 'Run build',
      },
    };

    // Lagging HTTP snapshot (cursor = 100 < globalCursor = 150) arrives with:
    // - Workstation A still showing older idle state and no pendingApprovals
    // - Workstation B newly online, needing /hello hydration, with a new session
    const snapCursor = 100;
    const snapRunners: RemoteRunnerInfo[] = [
      makeRunner({ id: 'ws-a', hasFullDiscovery: true, pendingApprovals: [] }),
      makeRunner({ id: 'ws-b', hasFullDiscovery: false, models: undefined }),
    ];
    const snapSessions: RemoteSessionInfo[] = [
      makeSession({
        runnerId: 'ws-a',
        hubSessionId: 'sess-a',
        executionState: 'idle',
        controlConnected: false,
        currentTurnId: null,
      }),
      makeSession({
        runnerId: 'ws-b',
        hubSessionId: 'sess-b',
        executionState: 'running',
        controlConnected: true,
        currentTurnId: 'turn-b1',
      }),
    ];

    const feedback = resolveGatewaySnapshotFeedback({
      gateway: undefined,
      error: undefined,
      currentBackoffAttempt: 3,
      currentGlobalCursor: globalCursor,
      currentSnapshotCursor: snapshotCursor,
      incomingCursor: snapCursor,
    });

    // Cursors clamp monotonically; transient error and backoff clear.
    expect(feedback.nextGlobalCursor).toBe(150);
    expect(feedback.cacheCursor).toBe(150);
    expect(feedback.nextSnapshotCursor).toBe(100);
    expect(feedback.nextError).toBe('');
    expect(feedback.nextBackoffAttempt).toBe(0);

    // Workstation B runner update is applied and scheduled for /hello hydration.
    const mergedRunners = mergeSlimRunnersWithoutFlash(prevRunners, snapRunners);
    const nextRunners = stabilizeRunners(prevRunners, mergedRunners);
    expect(nextRunners.map((r) => r.id)).toEqual(['ws-a', 'ws-b']);
    const needHelloIds = nextRunners
      .filter((r) => r.online && (!r.hasFullDiscovery || !r.models || helloTracker.isStale(r.id, snapshotStartedAt + 100)))
      .map((r) => r.id);
    expect(needHelloIds).toEqual(['ws-b']);

    // Workstation B session arrives while Workstation A's fresher active state stays fenced.
    const nextSessions = stabilizeSessions(prevSessions, snapSessions, snapshotStartedAt);
    const sessA = nextSessions.find((s) => s.hubSessionId === 'sess-a');
    const sessB = nextSessions.find((s) => s.hubSessionId === 'sess-b');
    expect(sessA?.executionState).toBe('running');
    expect(sessA?.currentTurnId).toBe('turn-live');
    expect(sessB?.runnerId).toBe('ws-b');
    expect(sessB?.executionState).toBe('running');

    // Fresher SSE approval on Workstation A is NOT cleared because snapshotStale is true.
    const snapOpts = { snapshotStale: snapCursor < globalCursor, gatewayPartial: false };
    expect(snapOpts.snapshotStale).toBe(true);
    const nextApprovals = reconcileSnapshotInterventions(
      prevApprovals,
      prevRunners,
      snapRunners,
      nextRunners,
      snapOpts,
      (r) => (r.pendingApprovals ?? []).map((app) => [interventionKey(r.id, app.hubSessionId, app.approvalId), { ...app, runnerId: r.id }]),
    );
    expect(nextApprovals[sseApprovalKey]?.approvalId).toBe('app-live');
  });

  it('does not drop lagging snapshots early in useAgentHubStore.ts while keeping downstream fencing', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/state/useAgentHubStore.ts'), 'utf8');
    expect(src).not.toContain('cursorAtStart');
    expect(src).not.toMatch(/globalCursorRef\.current\s*>\s*cursorAtStart/);
    expect(src).toContain('stabilizeSessions(prev, snap.sessions, snapshotStartedAt, snap.cursor, feedback.cursorReset, snap.retainedSessionKeys, snap.localDirectSessionKeys)');
    expect(src).toContain('const snapOpts = { snapshotStale: snap.cursor < globalCursorRef.current, gatewayPartial: Boolean(snap.gateway) };');
  });
});

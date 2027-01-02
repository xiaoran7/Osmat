/**
 * Unfiltered background active-run polling discovers unopened session approvals and clears resolved ones.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveStreamingRun } from '../src/types/product';
import type { ActiveRunDescriptor } from '../src/state/productSseClient';

const h = vi.hoisted(() => ({ cleanup: undefined as void | (() => void) }));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (effect: () => void | (() => void)) => {
    h.cleanup?.();
    h.cleanup = effect();
  },
}));

import {
  listNativeApprovals,
  nativeApprovalKey,
  pollActiveRunsApprovals,
  reconcileActiveRunsApprovals,
  selectPrimaryNativeApproval,
  stampApprovalSnapshotFence,
  toPendingRuntimeApproval,
  upsertNativeApproval,
  useBackgroundApprovalRefresh,
  type ApprovalSnapshotTracker,
  type NativeApprovalMap,
} from '../src/state/nativeApprovalStore';

function makeActiveRun(
  runId: string,
  sessionId: string,
  approvalId?: string,
  opts?: { finished?: boolean; toolCallId?: string },
): ActiveRunDescriptor {
  return {
    runId,
    sessionId,
    startedAt: '2026-12-25T00:00:00Z',
    finished: opts?.finished ?? false,
    lastEventId: 1,
    ...(approvalId || opts?.toolCallId
      ? {
          pendingApproval: {
            ...(approvalId ? { approvalId } : {}),
            toolCallId: opts?.toolCallId ?? `tc_${runId}`,
            toolName: 'exec_shell',
            code: 'HIGH_RISK',
            reason: `Confirm ${runId}`,
            risk: 'high',
          },
        }
      : {}),
  };
}

describe('background approval refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('document', { hidden: false });
  });

  afterEach(() => {
    h.cleanup?.();
    h.cleanup = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('polls unfiltered active runs every 4s when enabled, pauses while hidden, and stops when disabled', () => {
    const refresh = vi.fn(async () => true);
    useBackgroundApprovalRefresh(true, refresh);
    vi.advanceTimersByTime(4_000);
    expect(refresh).toHaveBeenCalledTimes(1);

    vi.stubGlobal('document', { hidden: true });
    vi.advanceTimersByTime(8_000);
    expect(refresh).toHaveBeenCalledTimes(1);

    vi.stubGlobal('document', { hidden: false });
    vi.advanceTimersByTime(4_000);
    expect(refresh).toHaveBeenCalledTimes(2);

    useBackgroundApprovalRefresh(false, refresh);
    vi.advanceTimersByTime(12_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('discovers unopened background approvals, skips deleted sessions, clears finished ones, and preserves streaming session approvals', async () => {
    let map: NativeApprovalMap = {};
    const tracker: ApprovalSnapshotTracker = { issued: 0, settled: new Map() };
    const runEpochRef = { current: 1 };
    const streamingRunRef: { current: ActiveStreamingRun | null } = { current: null };
    const deletedSessionIdsRef = { current: new Set<string>(['sess_deleted']) };
    const setPendingApprovals = (updater: NativeApprovalMap | ((prev: NativeApprovalMap) => NativeApprovalMap)) => {
      map = typeof updater === 'function' ? updater(map) : updater;
    };

    let serverRuns: ActiveRunDescriptor[] = [
      makeActiveRun('run_b', 'sess_b', 'apr_b'),
      makeActiveRun('run_del', 'sess_deleted', 'apr_del'),
      makeActiveRun('run_done', 'sess_done', 'apr_done', { finished: true }),
    ];

    const fetchActiveRuns = vi.fn(async () => serverRuns);
    const ok = await pollActiveRunsApprovals({
      connectionMode: 'server-hub',
      runEpochRef,
      streamingRunRef,
      deletedSessionIdsRef,
      approvalSnapshotRef: { current: tracker },
      setPendingApprovals,
      fetchActiveRuns,
      getHubBaseUrl: () => 'http://127.0.0.1:4390',
    });

    expect(ok).toBe(true);
    expect(listNativeApprovals(map).map((item) => [item.sessionId, item.id])).toEqual([['sess_b', 'apr_b']]);

    // Foreground streaming session approval is preserved even if unfiltered poll does not list it yet
    const streamApproval = toPendingRuntimeApproval('run_a', 'sess_a', {
      approvalId: 'apr_a',
      toolCallId: 'tc_a',
      toolName: 'file_write',
      code: 'HIGH_RISK',
      reason: 'Foreground write',
      risk: 'high',
    });
    map = upsertNativeApproval(map, streamApproval);
    streamingRunRef.current = {
      runId: 'run_a',
      sessionId: 'sess_a',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };

    // sess_b finished; poll removes sess_b but keeps foreground sess_a
    serverRuns = [makeActiveRun('run_b', 'sess_b', undefined, { finished: true })];
    await pollActiveRunsApprovals({
      connectionMode: 'android-standalone',
      runEpochRef,
      streamingRunRef,
      deletedSessionIdsRef,
      approvalSnapshotRef: { current: tracker },
      setPendingApprovals,
      fetchActiveRuns,
      getHubBaseUrl: () => 'http://127.0.0.1:4391',
    });

    expect(listNativeApprovals(map).map((item) => [item.sessionId, item.id])).toEqual([['sess_a', 'apr_a']]);
  });

  it('respects settled sequence numbers and runEpochRef fencing during unfiltered reconciliation', async () => {
    const tracker: ApprovalSnapshotTracker = { issued: 0, settled: new Map() };
    const apprB = toPendingRuntimeApproval('run_b', 'sess_b', {
      approvalId: 'apr_b',
      toolCallId: 'tc_b',
      toolName: 'exec_shell',
      code: 'HIGH_RISK',
      reason: 'Confirm',
      risk: 'high',
    });
    const keyB = nativeApprovalKey(apprB);

    // Local decision settles keyB at seq 2; an older poll at seq 1 must not resurrect it
    tracker.issued = 2;
    tracker.settled.set(keyB, 2);
    const afterStale = reconcileActiveRunsApprovals({}, [makeActiveRun('run_b', 'sess_b', 'apr_b')], {
      snapshotId: 1,
      tracker,
      deletedSessionIds: new Set(),
    });
    expect(listNativeApprovals(afterStale)).toEqual([]);

    // Epoch bump while unfiltered poll is in flight discards late Gateway A response
    let resolveFetch!: (runs: ActiveRunDescriptor[]) => void;
    const runEpochRef = { current: 5 };
    let map: NativeApprovalMap = {};
    const pendingPoll = pollActiveRunsApprovals({
      connectionMode: 'server-hub',
      runEpochRef,
      streamingRunRef: { current: null },
      deletedSessionIdsRef: { current: new Set() },
      approvalSnapshotRef: { current: tracker },
      setPendingApprovals: (updater) => {
        map = typeof updater === 'function' ? updater(map) : updater;
      },
      fetchActiveRuns: () => new Promise<ActiveRunDescriptor[]>((resolve) => { resolveFetch = resolve; }),
      getHubBaseUrl: () => 'http://gateway-a.local:4390',
    });

    runEpochRef.current = 6;
    resolveFetch([makeActiveRun('run_gw_a', 'sess_gw_a', 'apr_gw_a')]);
    const applied = await pendingPoll;
    expect(applied).toBe(false);
    expect(listNativeApprovals(map)).toEqual([]);
  });

  it('prevents an older unfiltered poll from overwriting a newer approval on the shared snapshot sequence', async () => {
    const tracker: ApprovalSnapshotTracker = { issued: 0, settled: new Map() };
    const newer = toPendingRuntimeApproval('run_s1', 'sess_s1', {
      approvalId: 'apr_new',
      toolCallId: 'tc_new',
      toolName: 'edit_file',
      code: 'WRITE',
      reason: 'Latest approval',
      risk: 'medium',
    });
    const newerKey = nativeApprovalKey(newer);

    // Start an unfiltered poll at seq 1
    let resolveStalePoll!: (runs: ActiveRunDescriptor[]) => void;
    let map: NativeApprovalMap = {};
    const stalePoll = pollActiveRunsApprovals({
      connectionMode: 'server-hub',
      runEpochRef: { current: 1 },
      streamingRunRef: { current: null },
      deletedSessionIdsRef: { current: new Set() },
      approvalSnapshotRef: { current: tracker },
      setPendingApprovals: (updater) => {
        map = typeof updater === 'function' ? updater(map) : updater;
      },
      fetchActiveRuns: () => new Promise<ActiveRunDescriptor[]>((resolve) => { resolveStalePoll = resolve; }),
      getHubBaseUrl: () => 'http://127.0.0.1:4390',
    });

    // A newer probe (seq 2) hydrates apr_new and settles sess_s1 + newerKey
    const newerSeq = ++tracker.issued;
    expect(newerSeq).toBe(2);
    tracker.settled.set('sess_s1', newerSeq);
    tracker.settled.set(newerKey, newerSeq);
    map = { [newerKey]: newer };

    // Stale poll (seq 1) resolves with old apr_old: must NOT overwrite or drop apr_new
    resolveStalePoll([makeActiveRun('run_s1', 'sess_s1', 'apr_old')]);
    expect(await stalePoll).toBe(true);
    expect(listNativeApprovals(map).map((item) => item.id)).toEqual(['apr_new']);
  });

  it('prunes stale streaming approvals when /v1/runs/active authoritatively reports the run cleared, superseded, or finished', () => {
    const tracker: ApprovalSnapshotTracker = { issued: 0, settled: new Map() };
    const apr1 = toPendingRuntimeApproval('run_a', 'sess_a', {
      approvalId: 'apr_1',
      toolCallId: 'tc_1',
      toolName: 'exec_shell',
      code: 'HIGH_RISK',
      reason: 'First approval',
      risk: 'high',
    });
    const key1 = nativeApprovalKey(apr1);

    // 1. Cross-device resolution with missed SSE approval_resolved -> authoritative run_a with no pendingApproval clears apr_1
    let map: NativeApprovalMap = upsertNativeApproval({}, apr1);
    stampApprovalSnapshotFence(tracker, { keys: [key1] });
    map = reconcileActiveRunsApprovals(map, [makeActiveRun('run_a', 'sess_a')], {
      snapshotId: ++tracker.issued,
      tracker,
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess_a',
    });
    expect(listNativeApprovals(map)).toEqual([]);

    // 2. Sequential second approval (apr_2) on the same streaming run -> stale apr_1 is pruned and apr_2 becomes primary
    map = upsertNativeApproval({}, apr1);
    stampApprovalSnapshotFence(tracker, { keys: [key1] });
    map = reconcileActiveRunsApprovals(map, [makeActiveRun('run_a', 'sess_a', 'apr_2', { toolCallId: 'tc_2' })], {
      snapshotId: ++tracker.issued,
      tracker,
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess_a',
    });
    const listAfterApr2 = listNativeApprovals(map);
    expect(listAfterApr2.map((item) => item.id)).toEqual(['apr_2']);
    expect(selectPrimaryNativeApproval(listAfterApr2, 'sess_a')?.id).toBe('apr_2');

    // 3. Server finished: true while SSE stays open -> stale approval is pruned
    map = reconcileActiveRunsApprovals(
      map,
      [makeActiveRun('run_a', 'sess_a', 'apr_2', { finished: true, toolCallId: 'tc_2' })],
      {
        snapshotId: ++tracker.issued,
        tracker,
        deletedSessionIds: new Set(),
        streamingSessionId: 'sess_a',
      },
    );
    expect(listNativeApprovals(map)).toEqual([]);

    // 4. Older in-flight poll started before approval_needed returning empty pendingApproval must NOT prune apr_1
    const inFlightPollSeq = ++tracker.issued;
    map = upsertNativeApproval({}, apr1);
    stampApprovalSnapshotFence(tracker, { keys: [key1] });
    map = reconcileActiveRunsApprovals(map, [makeActiveRun('run_a', 'sess_a')], {
      snapshotId: inFlightPollSeq,
      tracker,
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess_a',
    });
    expect(listNativeApprovals(map).map((item) => item.id)).toEqual(['apr_1']);
  });

  it('isolates concurrent same-tool approvals across two sessions without cross-pruning', () => {
    const tracker: ApprovalSnapshotTracker = { issued: 0, settled: new Map() };
    const aprA = toPendingRuntimeApproval('run_a', 'sess_a', {
      approvalId: 'apr_same',
      toolCallId: 'tc_same',
      toolName: 'exec_shell',
      code: 'HIGH_RISK',
      reason: 'Confirm A',
      risk: 'high',
    });
    const aprB = toPendingRuntimeApproval('run_b', 'sess_b', {
      approvalId: 'apr_same',
      toolCallId: 'tc_same',
      toolName: 'exec_shell',
      code: 'HIGH_RISK',
      reason: 'Confirm B',
      risk: 'high',
    });
    let map: NativeApprovalMap = upsertNativeApproval(upsertNativeApproval({}, aprA), aprB);
    stampApprovalSnapshotFence(tracker, { keys: [nativeApprovalKey(aprA), nativeApprovalKey(aprB)] });

    // Resolving sess_a on run_a clears only sess_a while preserving sess_b
    map = reconcileActiveRunsApprovals(
      map,
      [makeActiveRun('run_a', 'sess_a'), makeActiveRun('run_b', 'sess_b', 'apr_same', { toolCallId: 'tc_same' })],
      {
        snapshotId: ++tracker.issued,
        tracker,
        deletedSessionIds: new Set(),
        streamingSessionId: 'sess_a',
      },
    );
    expect(listNativeApprovals(map).map((item) => [item.sessionId, item.runId, item.id])).toEqual([
      ['sess_b', 'run_b', 'apr_same'],
    ]);

    // When run_a is omitted (startup race) and run_b is cleared, sess_a is preserved while sess_b is pruned
    map = upsertNativeApproval(map, aprA);
    stampApprovalSnapshotFence(tracker, { keys: [nativeApprovalKey(aprA)] });
    map = reconcileActiveRunsApprovals(map, [makeActiveRun('run_b', 'sess_b')], {
      snapshotId: ++tracker.issued,
      tracker,
      deletedSessionIds: new Set(),
      streamingSessionId: 'sess_a',
    });
    expect(listNativeApprovals(map).map((item) => [item.sessionId, item.runId, item.id])).toEqual([
      ['sess_a', 'run_a', 'apr_same'],
    ]);
  });
});

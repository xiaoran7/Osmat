/**
 * Regression tests for composite approval attempt fencing and value-based retry guard.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { dispatchRemoteCommandMock, triggerTactileFeedbackMock } = vi.hoisted(() => ({
  dispatchRemoteCommandMock: vi.fn(),
  triggerTactileFeedbackMock: vi.fn(),
}));

interface EffectSlot {
  deps?: unknown[];
  cleanup?: (() => void) | void;
  pending?: () => (() => void) | void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectSlot[];
  cursor: number;
}

let activeHarness: HookHarness | null = null;

function createHookHarness(): HookHarness {
  return { states: [], refs: [], effects: [], cursor: 0 };
}

function flushEffects(harness: HookHarness): void {
  for (const slot of harness.effects) {
    if (!slot || !slot.pending) continue;
    if (typeof slot.cleanup === 'function') slot.cleanup();
    const run = slot.pending;
    slot.pending = undefined;
    slot.cleanup = run();
  }
}

function unmountHarness(harness: HookHarness): void {
  for (const slot of harness.effects) {
    if (slot && typeof slot.cleanup === 'function') slot.cleanup();
  }
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!activeHarness) return actual.useState(initial);
      const harness = activeHarness;
      const idx = harness.cursor++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        harness.states[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(harness.states[idx] as T)
          : next;
      };
      return [harness.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      if (!activeHarness) return actual.useRef(initial);
      const harness = activeHarness;
      const idx = harness.cursor++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: initial };
      return harness.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!activeHarness) return actual.useMemo(factory, deps ?? []);
      const harness = activeHarness;
      const idx = harness.cursor++;
      const prev = harness.states[idx] as { deps?: unknown[]; value: T } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        harness.states[idx] = { deps, value };
        return value;
      }
      return prev.value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useEffect(effect: () => (() => void) | void, deps?: unknown[]) {
      if (!activeHarness) return actual.useEffect(effect, deps);
      const harness = activeHarness;
      const idx = harness.cursor++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.effects[idx] = { deps, cleanup: prev?.cleanup, pending: effect };
      }
    },
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/agenthubRemoteClient')>('../src/lib/agenthubRemoteClient');
  return { ...actual, dispatchRemoteCommand: dispatchRemoteCommandMock };
});

vi.mock('../src/utils/interactionPhysics', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/interactionPhysics')>('../src/utils/interactionPhysics');
  return { ...actual, triggerTactileFeedback: triggerTactileFeedbackMock };
});

import type { RemoteCommandRecord, RemotePendingApproval, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  applyGlobalStreamFrameToInterventions,
  approvalAttemptKey,
  clearApprovalCommandAttempts,
  interventionKey,
  mergeGlobalPendingApprovals,
  rememberApprovalCommandAttempt,
  type GlobalRemoteApproval,
} from '../src/state/agentHubFsm';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import { approvalKey } from '../src/state/useVisibleApprovals';
import { createTimerBag } from '../src/state/ephemeralStores';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';
import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

function findElements(node: unknown, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      cur.forEach(visit);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children);
    }
  };
  visit(node);
  return out;
}

function makeApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    runnerId: 'r1',
    hubSessionId: 'hub-1',
    approvalId: 'ap-1',
    hostGeneration: 'g1',
    turnId: 't1',
    canApprove: true,
    canDecline: true,
    toolName: 'Bash',
    commandPreview: 'npm test',
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'r1',
    hubSessionId: 'hub-1',
    title: 'Session 1',
    agent: 'codex',
    workspacePath: '/work',
    executionState: 'awaiting_permission',
    controlConnected: true,
    hostGeneration: 'g1',
    currentTurnId: 't1',
    online: true,
    ...overrides,
  };
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'r1',
    online: true,
    hostGeneration: 'g1',
    workspaces: ['/work'],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [],
    ...overrides,
  };
}

function makeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    browserOnline: true,
    cmdBusy: false,
    resolvingIds: new Set<string>(),
    resolveApproval: vi.fn(async () => 'pending' as const),
    sendSessionCommand: vi.fn(async () => true),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

afterEach(() => {
  activeHarness = null;
  clearApprovalCommandAttempts();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('composite approval attempt fencing and value-based retry guard', () => {
  it('prevents a stale turn-1 or gen-1 resolve_approval command from deleting a live turn-2/gen-2 approval', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const turn2 = makeApproval({ hostGeneration: 'g2', turnId: 't2' });
    const mapKey = interventionKey('r1', 'hub-1', 'ap-1');

    const staleTurnCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g2',
        client_cmd_id: 'cmd-t1',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'accepted', result: { turn: { id: 't1' } } },
    };
    const staleGenCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-g1',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'accepted', result: { turn: { id: 't2' } } },
    };

    const afterStale = mergeGlobalPendingApprovals({ [mapKey]: turn2 }, target, [turn2], new Map(), [staleTurnCmd, staleGenCmd]);
    expect(afterStale).toHaveLength(1);
    expect(afterStale[0]?.turnId).toBe('t2');
    expect(afterStale[0]?.hostGeneration).toBe('g2');
    expect(afterStale[0]?.decision).toBeUndefined();

    // Matching turn-2 + gen-2 accepted command clears the live approval.
    const liveCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g2',
        client_cmd_id: 'cmd-t2',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'accepted', result: { turn: { id: 't2' } } },
    };
    expect(mergeGlobalPendingApprovals({ [mapKey]: turn2 }, target, [turn2], new Map(), [liveCmd])).toHaveLength(0);
  });

  it('does not delete a live turn-2 approval with a real Runner accepted receipt that omits turn_id (same gen/session), and honors local attempt fencing', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const turn2 = makeApproval({ hostGeneration: 'g1', turnId: 't2' });
    const mapKey = interventionKey('r1', 'hub-1', 'ap-1');

    // Exact Runner `session_host_exec.rs` wire shape: no `turn_id` on command or receipt.
    const realTurn1AcceptedCmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-t1-real',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'accepted', result: { approval_id: 'ap-1', response_sent: true } },
    } as unknown as RemoteCommandRecord;

    // 1. Without any local attempt record (e.g. reload or other client), both merge and SSE receipt fail closed and defer to snapshot.
    const withoutLocal = mergeGlobalPendingApprovals({ [mapKey]: turn2 }, target, [turn2], new Map(), [realTurn1AcceptedCmd]);
    expect(withoutLocal).toHaveLength(1);
    expect(withoutLocal[0]?.turnId).toBe('t2');
    expect(withoutLocal[0]?.decision).toBeUndefined();

    let sseWithoutLocal: Record<string, GlobalRemoteApproval> = { [mapKey]: turn2 };
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          receipt: {
            client_cmd_id: 'cmd-t1-other-client',
            status: 'accepted',
            hub_session_id: 'hub-1',
            host_generation: 'g1',
            result: { approval_id: 'ap-1', response_sent: true },
          },
        },
      },
      (u) => { sseWithoutLocal = u(sseWithoutLocal); }, () => {}, () => {},
    );
    expect(Object.keys(sseWithoutLocal)).toHaveLength(1);
    expect(sseWithoutLocal[mapKey]?.turnId).toBe('t2');

    // 2. With local attempt metadata recorded for turn 1, both merge and SSE receipt frames fence turn 2.
    rememberApprovalCommandAttempt('cmd-t1-real', {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      approvalId: 'ap-1',
      hostGeneration: 'g1',
      turnId: 't1',
    });
    const staleTurn1RejectedCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-t1-real',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'rejected', code: 'command_rejected' },
    };
    const withLocalStale = mergeGlobalPendingApprovals(
      { [mapKey]: turn2 }, target, [turn2], new Map(), [realTurn1AcceptedCmd, staleTurn1RejectedCmd],
    );
    expect(withLocalStale).toHaveLength(1);
    expect(withLocalStale[0]?.decision).toBeUndefined();

    let approvals: Record<string, GlobalRemoteApproval> = { [mapKey]: turn2 };
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          receipt: {
            client_cmd_id: 'cmd-t1-real',
            status: 'accepted',
            hub_session_id: 'hub-1',
            result: { approval_id: 'ap-1', response_sent: true },
          },
        },
      },
      (u) => { approvals = u(approvals); }, () => {}, () => {},
    );
    expect(approvals[mapKey]?.turnId).toBe('t2');

    // 3. When this client records a turn-2 attempt, the real turn-less Runner receipt confirms and clears turn 2.
    rememberApprovalCommandAttempt('cmd-t2-real', {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      approvalId: 'ap-1',
      hostGeneration: 'g1',
      turnId: 't2',
    });
    const realTurn2AcceptedCmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-t2-real',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'accepted', result: { approval_id: 'ap-1', response_sent: true } },
    } as unknown as RemoteCommandRecord;
    expect(mergeGlobalPendingApprovals({ [mapKey]: turn2 }, target, [turn2], new Map(), [realTurn2AcceptedCmd])).toHaveLength(0);

    let sseWithLocalTurn2: Record<string, GlobalRemoteApproval> = { [mapKey]: turn2 };
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          receipt: {
            client_cmd_id: 'cmd-t2-real',
            status: 'accepted',
            hub_session_id: 'hub-1',
            result: { approval_id: 'ap-1', response_sent: true },
          },
        },
      },
      (u) => { sseWithLocalTurn2 = u(sseWithLocalTurn2); }, () => {}, () => {},
    );
    expect(Object.keys(sseWithLocalTurn2)).toHaveLength(0);
  });

  it('prevents stale gen-1 or turn-1 approval_resolved events and receipts from deleting a live gen-2/turn-2 approval', () => {
    const mapKey = interventionKey('r1', 'hub-1', 'ap-1');
    let approvals: Record<string, GlobalRemoteApproval> = {
      [mapKey]: makeApproval({ hostGeneration: 'g2', turnId: 't2' }),
    };
    const setApprovals = (updater: (prev: Record<string, GlobalRemoteApproval>) => Record<string, GlobalRemoteApproval>) => {
      approvals = updater(approvals);
    };

    // Stale turn-1 approval_resolved event
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: { event: { kind: 'approval_resolved', approval_id: 'ap-1', binding: { hub_session_id: 'hub-1', host_generation: 'g2', current_turn_id: 't1' } } },
      },
      setApprovals, () => {}, () => {},
    );
    expect(approvals[mapKey]?.turnId).toBe('t2');

    // Stale gen-1 approval_resolved event
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: { event: { kind: 'approval_resolved', approval_id: 'ap-1', binding: { hub_session_id: 'hub-1', host_generation: 'g1', current_turn_id: 't2' } } },
      },
      setApprovals, () => {}, () => {},
    );
    expect(approvals[mapKey]?.hostGeneration).toBe('g2');

    // Stale turn-1 receipt
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: { receipt: { status: 'accepted', hub_session_id: 'hub-1', result: { approval_id: 'ap-1', host_generation: 'g2', turn_id: 't1' } } },
      },
      setApprovals, () => {}, () => {},
    );
    expect(approvals[mapKey]?.turnId).toBe('t2');

    // Matching gen-2 + turn-2 approval_resolved clears the live approval.
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: { event: { kind: 'approval_resolved', approval_id: 'ap-1', binding: { hub_session_id: 'hub-1', host_generation: 'g2', current_turn_id: 't2' } } },
      },
      setApprovals, () => {}, () => {},
    );
    expect(approvals[mapKey]).toBeUndefined();
  });

  it('keeps retry-after-failure pending across repeated mergeGlobalPendingApprovals refreshes until a new failed command arrives', async () => {
    vi.useFakeTimers();
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const baseApproval = makeApproval();
    const mapKey = interventionKey('r1', 'hub-1', 'ap-1');
    const failedCmd1: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-fail-1',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'rejected', code: 'command_rejected' },
    };
    rememberApprovalCommandAttempt('cmd-fail-1', {
      runnerId: 'r1', hubSessionId: 'hub-1', approvalId: 'ap-1', hostGeneration: 'g1', turnId: 't1',
    });

    const snap1 = mergeGlobalPendingApprovals({ [mapKey]: baseApproval }, target, [baseApproval], new Map(), [failedCmd1]);
    expect(snap1[0]?.decision).toEqual({ approved: true, status: 'failed', clientCmdId: 'cmd-fail-1' });

    const harness = createHookHarness();
    const resolveApproval = vi.fn(async () => 'pending' as const);
    let props = {
      approval: snap1[0]!,
      session: makeSession(),
      agentHub: makeAgentHub({ resolveApproval }),
      isEn: true,
    };
    const renderCard = () => {
      activeHarness = harness;
      harness.cursor = 0;
      const tree = AgentHubApprovalCard(props);
      flushEffects(harness);
      activeHarness = null;
      return tree;
    };

    const initialTree = renderCard();
    expect(findElements(initialTree, (el) => el.props.role === 'alert')).toHaveLength(1);

    // Click Allow once to retry -> enters pending.
    const allowBtn = findElements(initialTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    (allowBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    expect(findElements(renderCard(), (el) => el.props.role === 'status')).toHaveLength(1);

    // Repeated snapshot refreshes recomputing the exact same failed command must NOT reset pending back to failed.
    for (let i = 0; i < 3; i += 1) {
      const recomputed = mergeGlobalPendingApprovals({ [mapKey]: baseApproval }, target, [baseApproval], new Map(), [failedCmd1]);
      expect(recomputed[0]?.decision).not.toBe(props.approval.decision);
      props = { ...props, approval: recomputed[0]! };
      const refreshedTree = renderCard();
      expect(findElements(refreshedTree, (el) => el.props.role === 'status')).toHaveLength(1);
      expect(findElements(refreshedTree, (el) => el.props.role === 'alert')).toHaveLength(0);
    }

    // A genuinely new failed retry command ID transitions back to failed immediately.
    const failedCmd2: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-fail-2',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'rejected', code: 'command_rejected' },
    };
    rememberApprovalCommandAttempt('cmd-fail-2', {
      runnerId: 'r1', hubSessionId: 'hub-1', approvalId: 'ap-1', hostGeneration: 'g1', turnId: 't1',
    });
    const afterNewFailure = mergeGlobalPendingApprovals({ [mapKey]: baseApproval }, target, [baseApproval], new Map(), [failedCmd1, failedCmd2]);
    props = { ...props, approval: afterNewFailure[0]! };
    const failedAgainTree = renderCard();
    expect(findElements(failedAgainTree, (el) => el.props.role === 'alert')).toHaveLength(1);
    expect(findElements(failedAgainTree, (el) => el.props.role === 'status')).toHaveLength(0);
    unmountHarness(harness);
  });

  it('allocates a fresh clientCmdId, distinct approvalKey, and fenced removal when approvalId is reused in a new turn', async () => {
    const turn1 = makeApproval({ turnId: 't1' });
    const turn2 = makeApproval({ turnId: 't2' });
    expect(approvalAttemptKey('r1', turn1)).not.toBe(approvalAttemptKey('r1', turn2));
    expect(approvalKey(turn1)).not.toBe(approvalKey(turn2));

    const mapKey = interventionKey('r1', 'hub-1', 'ap-1');
    let globalApprovals: Record<string, GlobalRemoteApproval> = { [mapKey]: turn1 };
    const runner = makeRunner();
    const sessionsRef = { current: [makeSession()] };
    const timers = createTimerBag();
    const harness = createHookHarness();
    const getActions = () => {
      activeHarness = harness;
      harness.cursor = 0;
      const result = useAgentHubActions({
        runners: [runner],
        sessionsRef,
        navigationEpochRef: { current: 0 },
        activeSession: makeSession(),
        activeRunner: runner,
        canonicalItems: [],
        optimisticPrompts: [],
        setOptimisticPrompts: vi.fn(),
        setSessions: vi.fn(),
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals: (u) => { globalApprovals = typeof u === 'function' ? u(globalApprovals) : u; },
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: createIdempotencyGuard(1200) },
        timersRef: { current: timers },
        onToastRef: { current: vi.fn() },
      });
      activeHarness = null;
      return result;
    };

    let finishTurn1!: (res: unknown) => void;
    dispatchRemoteCommandMock
      .mockImplementationOnce(() => new Promise((resolve) => { finishTurn1 = resolve; }))
      .mockResolvedValueOnce({ ok: false, errorCode: 'indeterminate', data: { receipt: { status: 'indeterminate' } } });

    const actions = getActions();
    const turn1Promise = actions.resolveApproval(turn1 as RemotePendingApproval, true, 'r1');

    // Turn 2 arrives reusing approvalId 'ap-1' while turn 1 resolve is still in flight.
    sessionsRef.current = [makeSession({ currentTurnId: 't2' })];
    globalApprovals = { [mapKey]: turn2 };
    const turn2Outcome = await actions.resolveApproval(turn2 as RemotePendingApproval, true, 'r1');
    expect(turn2Outcome).toBe('pending');
    const cmdId1 = dispatchRemoteCommandMock.mock.calls[0]?.[4];
    const cmdId2 = dispatchRemoteCommandMock.mock.calls[1]?.[4];
    expect(cmdId1).toBeTruthy();
    expect(cmdId2).toBeTruthy();
    expect(cmdId2).not.toBe(cmdId1);

    // Late turn-1 confirmation settles: must NOT delete live turn-2 approval.
    finishTurn1({ ok: true, data: { receipt: { status: 'accepted', result: { approval_id: 'ap-1' } } } });
    expect(await turn1Promise).toBe('confirmed');
    expect(globalApprovals[mapKey]?.turnId).toBe('t2');
    timers.clearAll();
  });

  it('keeps legacy frames omitting turn_id or host_generation compatible and requires unambiguous match when hub_session_id is absent', () => {
    const keyA = interventionKey('r1', 'hub-A', 'ap-legacy');
    const keyB = interventionKey('r1', 'hub-B', 'ap-legacy');
    let approvals: Record<string, GlobalRemoteApproval> = {
      [keyA]: makeApproval({ hubSessionId: 'hub-A', approvalId: 'ap-legacy', hostGeneration: 'g1', turnId: 't1' }),
      [keyB]: makeApproval({ hubSessionId: 'hub-B', approvalId: 'ap-legacy', hostGeneration: undefined, turnId: undefined }),
    };
    const setApprovals = (updater: (prev: Record<string, GlobalRemoteApproval>) => Record<string, GlobalRemoteApproval>) => {
      approvals = updater(approvals);
    };

    // Ambiguous frame without hub_session_id across two sessions must NOT delete either.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { event: { kind: 'approval_resolved', approval_id: 'ap-legacy' } } },
      setApprovals, () => {}, () => {},
    );
    expect(Object.keys(approvals)).toHaveLength(2);

    // Receipt omitting host_generation/turn_id must NOT delete hub-A because hub-A has known generation/turn.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { receipt: { status: 'accepted', hub_session_id: 'hub-A', result: { approval_id: 'ap-legacy' } } } },
      setApprovals, () => {}, () => {},
    );
    expect(approvals[keyA]?.turnId).toBe('t1');

    // Legacy approval_resolved event with hub_session_id resolves hub-A cleanly.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { event: { kind: 'approval_resolved', hub_session_id: 'hub-A', approval_id: 'ap-legacy' } } },
      setApprovals, () => {}, () => {},
    );
    expect(Object.keys(approvals)).toEqual([keyB]);

    // Now hub-B (legacy approval without hostGeneration/turnId) is the sole unambiguous match -> legacy receipt resolves it.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { receipt: { status: 'accepted', result: { approval_id: 'ap-legacy' } } } },
      setApprovals, () => {}, () => {},
    );
    expect(Object.keys(approvals)).toHaveLength(0);
  });
});

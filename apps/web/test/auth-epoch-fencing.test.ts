/**
 * Unit tests for web connection-epoch fencing & action lock reset:
 * - `createIdempotencyGuard().clear()` clears in-flight and cooldown locks
 * - `resetActionState()` clears `cmdBusy`, `cmdBusyCountRef`, and `resolvingIds`
 * - Late `resolveApproval` and `answerQuestion` promises from a prior connection epoch
 *   skip state mutations, timers, toasts, haptics, and do not corrupt the new epoch's locks
 * Author: Tanner
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDispatchRemoteCommand, mockTriggerTactileFeedback, stateSlots, refSlots, resetHookHarness } = vi.hoisted(() => {
  const stateSlots: Array<{ value: unknown; setter: (next: unknown) => void }> = [];
  const refSlots: Array<{ current: unknown }> = [];
  let stateIdx = 0;
  let refIdx = 0;

  return {
    mockDispatchRemoteCommand: vi.fn(),
    mockTriggerTactileFeedback: vi.fn(),
    stateSlots,
    refSlots,
    resetHookHarness: () => {
      stateSlots.length = 0;
      refSlots.length = 0;
      stateIdx = 0;
      refIdx = 0;
    },
    _nextState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const idx = stateIdx++;
      if (!stateSlots[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        stateSlots[idx] = slot;
      }
      return [stateSlots[idx]!.value as T, stateSlots[idx]!.setter as (next: T | ((prev: T) => T)) => void];
    },
    _nextRef: <T>(initial: T): { current: T } => {
      const idx = refIdx++;
      if (!refSlots[idx]) refSlots[idx] = { current: initial };
      return refSlots[idx] as { current: T };
    },
    _rewindIndices: () => {
      stateIdx = 0;
      refIdx = 0;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  let sIdx = 0;
  let rIdx = 0;
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = sIdx++;
      if (!stateSlots[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        stateSlots[idx] = slot;
      }
      return [stateSlots[idx]!.value as T, stateSlots[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = rIdx++;
      if (!refSlots[idx]) refSlots[idx] = { current: initial };
      return refSlots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    __resetCursor: () => {
      sIdx = 0;
      rIdx = 0;
    },
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/agenthubRemoteClient')>('../src/lib/agenthubRemoteClient');
  return {
    ...actual,
    dispatchRemoteCommand: (...args: unknown[]) => mockDispatchRemoteCommand(...args),
  };
});

vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: (...args: unknown[]) => mockTriggerTactileFeedback(...args),
}));

import * as ReactMod from 'react';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import { createTimerBag } from '../src/state/ephemeralStores';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('Web connection-epoch fencing & lock clearing', () => {
  beforeEach(() => {
    resetHookHarness();
    (ReactMod as unknown as { __resetCursor: () => void }).__resetCursor();
    mockDispatchRemoteCommand.mockReset();
    mockTriggerTactileFeedback.mockReset();
  });

  it('clears in-flight and cooldown locks in createIdempotencyGuard.clear()', () => {
    const guard = createIdempotencyGuard(1200);
    expect(guard.tryAcquire('approval:r1:h1:ap1', 100)).toBe(true);
    expect(guard.isBusy('approval:r1:h1:ap1')).toBe(true);
    guard.release('approval:r1:h1:ap1', true, 150);
    expect(guard.tryAcquire('approval:r1:h1:ap1', 200)).toBe(false);

    guard.clear();
    expect(guard.isBusy('approval:r1:h1:ap1')).toBe(false);
    expect(guard.tryAcquire('approval:r1:h1:ap1', 200)).toBe(true);
  });

  it('fences late resolveApproval and answerQuestion responses after connection epoch reset', async () => {
    const connectionEpochRef = { current: 1 };
    const navigationEpochRef = { current: 1 };
    const idempotencyRef = { current: createIdempotencyGuard(1200) };
    const timersRef = { current: createTimerBag() };
    const toastSpy = vi.fn();
    const setGlobalApprovals = vi.fn();
    const setGlobalQuestions = vi.fn();
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});

    const runner = {
      id: 'runner-1',
      name: 'PC-1',
      online: true,
      hostGeneration: 'gen-1',
      workspaces: [],
      candidates: [],
      availableAgents: [],
    };
    const renderActions = () => {
      (ReactMod as unknown as { __resetCursor: () => void }).__resetCursor();
      return useAgentHubActions({
        runners: [runner] as never,
        sessionsRef: { current: [] },
        navigationEpochRef,
        connectionEpochRef,
        activeSession: { runnerId: 'runner-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', controlConnected: true } as never,
        activeRunner: runner as never,
        canonicalItems: [],
        optimisticPrompts: [],
        setOptimisticPrompts: vi.fn(),
        setSessions: vi.fn(),
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals,
        setGlobalQuestions,
        refreshSnapshot,
        refreshActiveHistory,
        idempotencyRef,
        timersRef,
        onToastRef: { current: toastSpy },
      });
    };

    const approvalDeferred = deferred<{ ok: boolean; data?: { receipt?: { status: string } } }>();
    const questionDeferred = deferred<{ ok: boolean; errorMessage?: string }>();
    mockDispatchRemoteCommand
      .mockReturnValueOnce(approvalDeferred.promise)
      .mockReturnValueOnce(questionDeferred.promise);

    const actions = renderActions();
    const approvalPromise = actions.resolveApproval(
      { approvalId: 'ap-1', hubSessionId: 'hub-1', turnId: 't-1', hostGeneration: 'gen-1', kind: 'exec', commandPreview: 'ls' } as never,
      true,
      'runner-1',
    );
    const questionPromise = actions.answerQuestion(
      { questionId: 'q-1', hubSessionId: 'hub-1', hostGeneration: 'gen-1', prompt: 'Continue?' } as never,
      'yes',
      'runner-1',
    );

    // While in flight under Account A: locks are held
    let snap = renderActions();
    expect(snap.cmdBusy).toBe(true);
    expect(snap.resolvingIds.has('ap-1')).toBe(true);
    expect(snap.resolvingIds.has('q-1')).toBe(true);
    expect(idempotencyRef.current.isBusy('approval:runner-1:hub-1:ap-1')).toBe(true);
    expect(idempotencyRef.current.isBusy('question:q-1')).toBe(true);

    // Simulate resetConnection() on account switch to Account B
    connectionEpochRef.current += 1;
    idempotencyRef.current.clear();
    snap.resetActionState();

    snap = renderActions();
    expect(snap.cmdBusy).toBe(false);
    expect(snap.resolvingIds.size).toBe(0);
    expect(idempotencyRef.current.isBusy('approval:runner-1:hub-1:ap-1')).toBe(false);
    expect(idempotencyRef.current.isBusy('question:q-1')).toBe(false);

    // Account B starts a new approval with its own busy lock
    const acctBDeferred = deferred<{ ok: boolean; data?: { receipt?: { status: string } } }>();
    mockDispatchRemoteCommand.mockReturnValueOnce(acctBDeferred.promise);
    const acctBPromise = snap.resolveApproval(
      { approvalId: 'ap-b', hubSessionId: 'hub-b', turnId: 't-b', hostGeneration: 'gen-1', kind: 'exec', commandPreview: 'pwd' } as never,
      true,
      'runner-1',
    );
    snap = renderActions();
    expect(snap.cmdBusy).toBe(true);
    expect(snap.resolvingIds.has('ap-b')).toBe(true);

    // Now Account A's late promises resolve -> must be completely ignored!
    approvalDeferred.resolve({ ok: true, data: { receipt: { status: 'accepted' } } });
    questionDeferred.resolve({ ok: true });
    expect(await approvalPromise).toBe(false);
    expect(await questionPromise).toBe(false);

    expect(setGlobalApprovals).not.toHaveBeenCalled();
    expect(setGlobalQuestions).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
    expect(mockTriggerTactileFeedback).not.toHaveBeenCalled();

    // Account B's active busy lock and resolvingId remain intact
    snap = renderActions();
    expect(snap.cmdBusy).toBe(true);
    expect(snap.resolvingIds.has('ap-b')).toBe(true);

    // Complete Account B normally
    acctBDeferred.resolve({ ok: true, data: { receipt: { status: 'accepted' } } });
    expect(await acctBPromise).toBe('confirmed');
    expect(setGlobalApprovals).toHaveBeenCalledTimes(1);
    expect(mockTriggerTactileFeedback).toHaveBeenCalledWith('confirm');
    snap = renderActions();
    expect(snap.cmdBusy).toBe(false);
    expect(snap.resolvingIds.size).toBe(0);
  });
});

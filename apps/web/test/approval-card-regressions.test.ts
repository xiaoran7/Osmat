/**
 * Osmat — Remote Approval & Question Card Guard, Retry Polling, Cross-Device Race & Stable Key Regressions.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  onStateChange?: () => void;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]) {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushEffects(harness: HookHarness) {
  const queue = harness.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = harness.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = item.create();
      harness.effects[item.index] = { deps: item.deps, cleanup };
    }
  }
}

function unmountHarness(harness: HookHarness) {
  for (const effect of harness.effects) {
    if (typeof effect?.cleanup === 'function') effect.cleanup();
  }
  harness.effects = [];
  harness.pendingEffects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      return activeHarness ? 'q-card-id' : actual.useId();
    },
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
        h.onStateChange?.();
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

const dispatchRemoteCommandMock = vi.fn();
vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    dispatchRemoteCommand: (...args: unknown[]) => dispatchRemoteCommandMock(...args),
  };
});

const triggerTactileFeedbackMock = vi.fn();
vi.mock('../src/utils/interactionPhysics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/interactionPhysics')>();
  return {
    ...actual,
    triggerTactileFeedback: (...args: unknown[]) => triggerTactileFeedbackMock(...args),
  };
});

import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import { AgentHubQuestionCard } from '../src/components/AgentHubQuestionCard';
import type { RemoteDiscoveryCandidate, RemotePendingApproval, RemotePendingQuestion, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { classifyRemoteCommandResult } from '../src/lib/remoteCommandRetry';
import { interventionKey, type GlobalRemoteApproval } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { approvalKey, useVisibleApprovals } from '../src/state/useVisibleApprovals';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

function findElements(node: unknown, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) results.push(el);
      walk(el.props?.children);
    }
  };
  walk(node);
  return results;
}

function makeRunner(): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    deviceName: 'pc',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: [],
    workspaceLabels: {},
    remoteFsSupported: false,
    candidates: [],
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    title: 'Test Session',
    agent: 'codex',
    workspacePath: '/ws/demo',
    executionState: 'waiting_approval',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: 'turn-1',
    ...overrides,
  };
}

function makeApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-1',
    turnId: 'turn-1',
    approvalId: 'appr-1',
    toolName: 'Bash',
    commandPreview: 'npm test',
    ...overrides,
  };
}

function makeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    browserOnline: true,
    cmdBusy: false,
    resolvingIds: new Set<string>(),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    sendSessionCommand: vi.fn(async () => true),
    resolveApproval: vi.fn(async () => 'confirmed' as const),
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

describe('Remote approval & question card submit guard, retry polling, cross-device race, and stable key', () => {
  beforeEach(() => {
    dispatchRemoteCommandMock.mockReset();
    triggerTactileFeedbackMock.mockReset();
  });

  afterEach(() => {
    activeHarness = null;
    vi.useRealTimers();
  });

  it('suppresses synchronous rapid double-clicks without calling resolveApproval twice or showing a false error', async () => {
    let finishResolve!: (value: 'confirmed' | 'pending' | 'already_resolved' | false) => void;
    const resolveApproval = vi.fn(
      () => new Promise<'confirmed' | 'pending' | 'already_resolved' | false>((resolve) => { finishResolve = resolve; }),
    );
    const harness = createHookHarness();
    const props = {
      approval: makeApproval(),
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

    const tree1 = renderCard();
    const allowBtn = findElements(tree1, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    expect(allowBtn).toBeDefined();

    // Two synchronous clicks in the same tick before React re-renders.
    const onClick = allowBtn.props.onClick as () => void;
    onClick();
    onClick();

    expect(resolveApproval).toHaveBeenCalledTimes(1);

    const treeSubmitting = renderCard();
    expect(findElements(treeSubmitting, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(findElements(treeSubmitting, (el) => el.type === 'section')[0]?.props['aria-busy']).toBe(true);

    finishResolve('confirmed');
    await Promise.resolve();
    await Promise.resolve();

    const treeConfirmed = renderCard();
    expect(treeConfirmed).toBeNull();
    unmountHarness(harness);
  });

  it('enters pending state and runs 3s reconciliation polling when retrying after a prior failed decision', async () => {
    vi.useFakeTimers();
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});
    const resolveApproval = vi.fn(async () => 'pending' as const);
    const harness = createHookHarness();

    const props = {
      approval: makeApproval({ decision: { approved: true, status: 'failed' } }),
      session: makeSession(),
      agentHub: makeAgentHub({ resolveApproval, refreshSnapshot, refreshActiveHistory }),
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

    // Initial render shows failed alert and does not poll.
    const initialTree = renderCard();
    expect(findElements(initialTree, (el) => el.props.role === 'alert')).toHaveLength(1);
    vi.advanceTimersByTime(6000);
    expect(refreshSnapshot).not.toHaveBeenCalled();

    // Retry click returns 'pending' while approval.decision.status is still stale 'failed'.
    const allowBtn = findElements(initialTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    (allowBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    const pendingTree = renderCard();
    expect(findElements(pendingTree, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(findElements(pendingTree, (el) => el.props.role === 'status')).toHaveLength(1);

    // 3-second polling effect activates and runs repeatedly.
    vi.advanceTimersByTime(3000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
    expect(refreshActiveHistory).toHaveBeenCalledTimes(1);
    expect(refreshActiveHistory).toHaveBeenCalledWith(false, { background: true });

    vi.advanceTimersByTime(3000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(2);
    expect(refreshActiveHistory).toHaveBeenCalledTimes(2);

    // 15-second deadline transitions back to failed so the user can retry again.
    vi.advanceTimersByTime(9000);
    const timedOutTree = renderCard();
    expect(findElements(timedOutTree, (el) => el.props.role === 'alert')).toHaveLength(1);
    unmountHarness(harness);
  });

  it('returns already_resolved on approval_not_pending with light tactile feedback, composite-key removal, and neutral notice', async () => {
    dispatchRemoteCommandMock.mockResolvedValue({
      ok: false,
      errorCode: 'approval_not_pending',
      errorMessage: 'Approval already resolved',
    });

    const approval = makeApproval();
    const otherApproval = makeApproval({ hubSessionId: 'hub-2' });
    const key1 = interventionKey(approval.runnerId, approval.hubSessionId, approval.approvalId);
    const key2 = interventionKey(otherApproval.runnerId, otherApproval.hubSessionId, otherApproval.approvalId);
    let globalApprovals: Record<string, GlobalRemoteApproval> = { [key1]: approval, [key2]: otherApproval };
    const toasts: string[] = [];
    const timers = createTimerBag();
    const harness = createHookHarness();
    const runner = makeRunner();

    activeHarness = harness;
    harness.cursor = 0;
    const actions = useAgentHubActions({
      runners: [runner],
      sessionsRef: { current: [makeSession()] },
      navigationEpochRef: { current: 0 },
      activeSession: makeSession(),
      activeRunner: runner,
      canonicalItems: [],
      optimisticPrompts: [],
      setOptimisticPrompts: vi.fn(),
      setSessions: vi.fn(),
      setActiveTarget: vi.fn(),
      setControlPhase: vi.fn(),
      setGlobalApprovals: (updater) => {
        globalApprovals = typeof updater === 'function' ? updater(globalApprovals) : updater;
      },
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: timers },
      onToastRef: { current: (msg) => { toasts.push(msg); } },
    });
    activeHarness = null;

    const outcome = await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1');
    expect(outcome).toBe('already_resolved');
    expect(triggerTactileFeedbackMock).toHaveBeenCalledWith('light');
    expect(triggerTactileFeedbackMock).not.toHaveBeenCalledWith('confirm');
    expect(globalApprovals[key1]).toBeUndefined();
    expect(globalApprovals[key2]).toEqual(otherApproval);
    expect(toasts).toEqual(['该审批已在其他端处理或已失效']);
    timers.clearAll();

    // Card also clears immediately when resolveApproval returns 'already_resolved'.
    const cardHarness = createHookHarness();
    const cardProps = {
      approval,
      session: makeSession(),
      agentHub: makeAgentHub({ resolveApproval: vi.fn(async () => 'already_resolved' as const) }),
      isEn: true,
    };
    const renderCard = () => {
      activeHarness = cardHarness;
      cardHarness.cursor = 0;
      const tree = AgentHubApprovalCard(cardProps);
      flushEffects(cardHarness);
      activeHarness = null;
      return tree;
    };
    const beforeClick = renderCard();
    const allowBtn = findElements(beforeClick, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    (allowBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(renderCard()).toBeNull();
    unmountHarness(cardHarness);
  });

  it('fences approval key and visibility by composite attempt identity while keeping non-identity metadata updates stable', () => {
    vi.useFakeTimers();
    const initial = makeApproval({ turnId: 'turn-1', hostGeneration: 'gen-1', description: 'Run npm test' });
    const withUpdatedDesc = makeApproval({ turnId: 'turn-1', hostGeneration: 'gen-1', description: 'Run npm test --watch=false' });
    const nextTurn = makeApproval({ turnId: 'turn-2', hostGeneration: 'gen-1' });
    const nextGen = makeApproval({ turnId: 'turn-1', hostGeneration: 'gen-2' });
    const differentApproval = makeApproval({ approvalId: 'appr-2' });

    // Composite identity is (runnerId, hubSessionId, approvalId, hostGeneration, turnId).
    expect(approvalKey(initial)).toBe(approvalKey(withUpdatedDesc));
    expect(approvalKey(initial)).not.toBe(approvalKey(nextTurn));
    expect(approvalKey(initial)).not.toBe(approvalKey(nextGen));
    expect(approvalKey(initial)).not.toBe(approvalKey(differentApproval));

    const harness = createHookHarness();
    let visible: GlobalRemoteApproval[] = [];
    const renderVisible = (requests: GlobalRemoteApproval[]) => {
      activeHarness = harness;
      harness.cursor = 0;
      visible = useVisibleApprovals(requests);
      flushEffects(harness);
      activeHarness = null;
      return visible;
    };

    // Settle for 450ms until card becomes visible.
    expect(renderVisible([initial])).toHaveLength(0);
    vi.advanceTimersByTime(450);
    expect(renderVisible([initial])).toHaveLength(1);

    // Non-identity metadata update on the same attempt must NOT hide the card for 450ms.
    expect(renderVisible([withUpdatedDesc])).toHaveLength(1);
    expect(renderVisible([withUpdatedDesc])[0]?.description).toBe('Run npm test --watch=false');
    unmountHarness(harness);

    // Genuinely stale turnId or hostGeneration still hides immediately in AgentHubApprovalCard.
    const staleTurnHarness = createHookHarness();
    activeHarness = staleTurnHarness;
    staleTurnHarness.cursor = 0;
    const staleTurnTree = AgentHubApprovalCard({
      approval: makeApproval({ turnId: 'old-turn', hostGeneration: 'gen-1' }),
      session: makeSession({ currentTurnId: 'new-turn', hostGeneration: 'gen-1' }),
      agentHub: makeAgentHub(),
      isEn: true,
    });
    activeHarness = null;
    expect(staleTurnTree).toBeNull();

    const staleGenHarness = createHookHarness();
    activeHarness = staleGenHarness;
    staleGenHarness.cursor = 0;
    const staleGenTree = AgentHubApprovalCard({
      approval: makeApproval({ turnId: 'turn-1', hostGeneration: 'old-gen' }),
      session: makeSession({ currentTurnId: 'turn-1', hostGeneration: 'new-gen' }),
      agentHub: makeAgentHub(),
      isEn: true,
    });
    activeHarness = null;
    expect(staleGenTree).toBeNull();
  });

  it('guards AgentHubQuestionCard against rapid double-submit and preserves custom text when picking a radio option', async () => {
    let finishAnswer!: (ok: boolean) => void;
    const onAnswer = vi.fn(() => new Promise<boolean>((resolve) => { finishAnswer = resolve; }));
    const question: RemotePendingQuestion = {
      questionId: 'q-1',
      hubSessionId: 'hub-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-1',
      prompt: 'Choose environment?',
      options: [{ label: 'Default', description: 'Primary' }, { label: 'Default', description: 'Secondary' }],
      multiSelect: false,
    };
    const harness = createHookHarness();
    const renderQuestion = () => {
      activeHarness = harness;
      harness.cursor = 0;
      const tree = AgentHubQuestionCard({ question, busy: false, isEn: true, onAnswer });
      flushEffects(harness);
      activeHarness = null;
      return tree;
    };

    const tree1 = renderQuestion();
    const labels = findElements(tree1, (el) => el.type === 'label');
    expect(labels.map(el => el.key)).toEqual(['0:Default', '1:Default']);

    // Type custom text, then select radio option -> custom text stays intact while radio choice takes precedence.
    const input = findElements(tree1, (el) => el.type === 'input' && el.props.type === 'text')[0]!;
    (input.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: 'custom note' } });
    const tree2 = renderQuestion();
    const radio = findElements(tree2, (el) => el.type === 'input' && el.props.type === 'radio')[0]!;
    (radio.props.onChange as (ev: { target: { checked: boolean } }) => void)({ target: { checked: true } });

    const tree3 = renderQuestion();
    const inputAfterRadio = findElements(tree3, (el) => el.type === 'input' && el.props.type === 'text')[0]!;
    expect(inputAfterRadio.props.value).toBe('custom note');

    // Synchronous double submit fires onAnswer only once and marks aria-busy.
    const form = findElements(tree3, (el) => el.type === 'form')[0]!;
    const onSubmit = form.props.onSubmit as (ev: { preventDefault: () => void }) => void;
    onSubmit({ preventDefault: () => {} });
    onSubmit({ preventDefault: () => {} });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith('Default');

    const treeBusy = renderQuestion();
    expect(findElements(treeBusy, (el) => el.type === 'form')[0]?.props['aria-busy']).toBe(true);

    finishAnswer(true);
    await Promise.resolve();
    await Promise.resolve();
    const treeDone = renderQuestion();
    expect(findElements(treeDone, (el) => el.type === 'form')[0]?.props['aria-busy']).toBe(false);
    unmountHarness(harness);
  });

  it('routes indeterminate and command_outcome_unknown approval receipts into pending polling and reuses stable client_cmd_id on same-decision retries', async () => {
    vi.useFakeTimers();
    const approval = makeApproval();
    const key = interventionKey(approval.runnerId, approval.hubSessionId, approval.approvalId);
    let globalApprovals: Record<string, GlobalRemoteApproval> = { [key]: approval };
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});
    const timers = createTimerBag();
    const runner = makeRunner();
    const actionsHarness = createHookHarness();

    const getActions = () => {
      activeHarness = actionsHarness;
      actionsHarness.cursor = 0;
      const result = useAgentHubActions({
        runners: [runner],
        sessionsRef: { current: [makeSession()] },
        navigationEpochRef: { current: 0 },
        activeSession: makeSession(),
        activeRunner: runner,
        canonicalItems: [],
        optimisticPrompts: [],
        setOptimisticPrompts: vi.fn(),
        setSessions: vi.fn(),
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals: (updater) => {
          globalApprovals = typeof updater === 'function' ? updater(globalApprovals) : updater;
        },
        setGlobalQuestions: vi.fn(),
        refreshSnapshot,
        refreshActiveHistory,
        idempotencyRef: { current: createIdempotencyGuard(1200) },
        timersRef: { current: timers },
        onToastRef: { current: vi.fn() },
      });
      activeHarness = null;
      return result;
    };

    dispatchRemoteCommandMock
      .mockResolvedValueOnce({ ok: false, errorCode: 'indeterminate', data: { receipt: { status: 'indeterminate' } } })
      .mockResolvedValueOnce({ ok: false, errorCode: 'command_outcome_unknown', data: null })
      .mockResolvedValueOnce({ ok: true, data: { receipt: { status: 'accepted', result: { approval_id: approval.approvalId } } } })
      .mockResolvedValueOnce({ ok: false, errorCode: 'command_rejected', data: { receipt: { status: 'rejected', code: 'command_rejected' } } })
      .mockResolvedValueOnce({ ok: false, errorCode: 'indeterminate', data: { receipt: { status: 'indeterminate' } } })
      .mockResolvedValueOnce({ ok: false, errorCode: 'indeterminate', data: { receipt: { status: 'indeterminate' } } });

    const actions = getActions();
    const cardHarness = createHookHarness();
    const cardProps = {
      approval,
      session: makeSession(),
      agentHub: makeAgentHub({ resolveApproval: actions.resolveApproval, refreshSnapshot, refreshActiveHistory }),
      isEn: true,
    };
    const renderCard = () => {
      activeHarness = cardHarness;
      cardHarness.cursor = 0;
      const tree = AgentHubApprovalCard(cardProps);
      flushEffects(cardHarness);
      activeHarness = null;
      return tree;
    };

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    // 1. Indeterminate receipt transitions card to 'pending' (not 'failed'), triggers 'tick', and preserves cooldown.
    const initialTree = renderCard();
    const allowBtn = findElements(initialTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    (allowBtn.props.onClick as () => void)();
    await flushMicrotasks();

    expect(triggerTactileFeedbackMock).toHaveBeenCalledWith('tick');
    const firstCmdId = dispatchRemoteCommandMock.mock.calls[0]?.[4] as string;
    expect(typeof firstCmdId).toBe('string');
    expect(firstCmdId.length).toBeGreaterThan(0);

    // Immediate duplicate call within 1200ms cooldown is suppressed by idempotency guard.
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe(false);
    expect(dispatchRemoteCommandMock).toHaveBeenCalledTimes(1);

    const pendingTree = renderCard();
    expect(findElements(pendingTree, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(findElements(pendingTree, (el) => el.props.role === 'status')).toHaveLength(1);

    // Polling ticks every 3s and times out after 15s, re-enabling buttons.
    vi.advanceTimersByTime(3000);
    expect(refreshSnapshot).toHaveBeenCalled();
    vi.advanceTimersByTime(12000);
    const timedOutTree = renderCard();
    expect(findElements(timedOutTree, (el) => el.props.role === 'alert')).toHaveLength(1);

    // 2. Manual retry of same decision after 15s reuses the exact same client_cmd_id and stays pending on command_outcome_unknown.
    const retryAllowBtn = findElements(timedOutTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    (retryAllowBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(dispatchRemoteCommandMock).toHaveBeenCalledTimes(2);
    expect(dispatchRemoteCommandMock.mock.calls[1]?.[4]).toBe(firstCmdId);
    expect(findElements(renderCard(), (el) => el.props.role === 'status')).toHaveLength(1);

    // 3. Switching to Decline uses a distinct client_cmd_id; confirmation clears stored IDs and removes approval.
    vi.advanceTimersByTime(15000);
    const retryDeclineBtn = findElements(renderCard(), (el) => el.type === 'button' && String(el.props.className).includes('btn-subtle'))[0]!;
    (retryDeclineBtn.props.onClick as () => void)();
    await flushMicrotasks();
    const declineCmdId = dispatchRemoteCommandMock.mock.calls[2]?.[4] as string;
    expect(declineCmdId).not.toBe(firstCmdId);
    expect(globalApprovals[key]).toBeUndefined();
    expect(renderCard()).toBeNull();

    // 4. Terminal rejection clears stored ID so subsequent retry gets a fresh client_cmd_id.
    vi.advanceTimersByTime(2000);
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe(false);
    const rejectedCmdId = dispatchRemoteCommandMock.mock.calls[3]?.[4] as string;
    expect(rejectedCmdId).not.toBe(firstCmdId);

    // 5. resetActionState clears pending stored IDs.
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe('pending');
    const pendingBeforeResetId = dispatchRemoteCommandMock.mock.calls[4]?.[4] as string;
    expect(pendingBeforeResetId).not.toBe(rejectedCmdId);
    actions.resetActionState();
    vi.advanceTimersByTime(2000);
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe('pending');
    const afterResetId = dispatchRemoteCommandMock.mock.calls[5]?.[4] as string;
    expect(afterResetId).not.toBe(pendingBeforeResetId);

    unmountHarness(cardHarness);
    timers.clearAll();
  });

  it('validates resolve_approval ownership in classifyRemoteCommandResult and isolates approval vs candidate idempotent IDs across incomplete acceptance, timeout retries, and account switch', async () => {
    vi.useFakeTimers();
    const cmd = { action: 'resolve_approval', approval_id: 'ap-1', approved: true };
    const noQuestion = () => undefined;

    // 1. Receipt ID mismatch in unified classifyRemoteCommandResult:
    // - client_cmd_id mismatch -> indeterminate + command_outcome_unknown + data: null
    expect(classifyRemoteCommandResult({
      result: { ok: true, status: 200, data: { hub_session_id: 'hub-1', receipt: { status: 'accepted', client_cmd_id: 'cmd-other', result: { approval_id: 'ap-1' } } } },
      command: cmd,
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-1',
      deliveredQuestionId: noQuestion,
    })).toMatchObject({ ok: false, data: null, errorCode: 'command_outcome_unknown', outcome: 'indeterminate', clientCmdId: 'cmd-1' });

    // - hub_session_id or accepted approval_id mismatch -> approval_unconfirmed + data: null
    expect(classifyRemoteCommandResult({
      result: { ok: true, status: 200, data: { hub_session_id: 'hub-other', receipt: { status: 'accepted', client_cmd_id: 'cmd-1', result: { approval_id: 'ap-1' } } } },
      command: cmd,
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-1',
      deliveredQuestionId: noQuestion,
    })).toMatchObject({ ok: false, data: null, errorCode: 'approval_unconfirmed', outcome: 'failed', clientCmdId: 'cmd-1' });
    expect(classifyRemoteCommandResult({
      result: { ok: true, status: 200, data: { hub_session_id: 'hub-1', receipt: { status: 'accepted', client_cmd_id: 'cmd-1', result: { approval_id: 'ap-other' } } } },
      command: cmd,
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-1',
      deliveredQuestionId: noQuestion,
    })).toMatchObject({ ok: false, data: null, errorCode: 'approval_unconfirmed', outcome: 'failed', clientCmdId: 'cmd-1' });

    // 2. Incomplete acceptance (HTTP 202 queued / running receipt) -> ok: true so resolveApproval enters 'pending' and keeps clientCmdId.
    const queued202 = classifyRemoteCommandResult({
      result: { ok: true, status: 202, data: { hub_session_id: 'hub-1', status: 'queued' } },
      command: cmd,
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-1',
      deliveredQuestionId: noQuestion,
    });
    expect(queued202).toMatchObject({ ok: true, status: 202, outcome: 'executed', clientCmdId: 'cmd-1' });
    const running200 = classifyRemoteCommandResult({
      result: { ok: true, status: 200, data: { hub_session_id: 'hub-1', receipt: { status: 'running', client_cmd_id: 'cmd-1' } } },
      command: cmd,
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-1',
      deliveredQuestionId: noQuestion,
    });
    expect(running200).toMatchObject({ ok: true, status: 200, outcome: 'executed', clientCmdId: 'cmd-1' });

    // 3. Independent approvalCmdIdsRef vs candidateCmdIdsRef across incomplete acceptance, timeout retries, and account switch.
    vi.stubGlobal('navigator', { onLine: false });
    const runner = makeRunner();
    const approval = makeApproval();
    const candidate: RemoteDiscoveryCandidate = {
      providerSessionId: '01950000-0000-7000-8000-000000000001',
      provider: 'codex',
      workspacePath: '/work',
      title: 'Candidate Session',
      executionState: 'idle',
    };
    const idempotency = createIdempotencyGuard(1200);
    const connectionEpochRef = { current: 1 };
    const timers = createTimerBag();
    const actionsHarness = createHookHarness();
    const getActions = () => {
      activeHarness = actionsHarness;
      actionsHarness.cursor = 0;
      const res = useAgentHubActions({
        runners: [runner],
        sessionsRef: { current: [makeSession()] },
        navigationEpochRef: { current: 0 },
        connectionEpochRef,
        activeSession: makeSession(),
        activeRunner: runner,
        canonicalItems: [],
        optimisticPrompts: [],
        setOptimisticPrompts: vi.fn(),
        setSessions: vi.fn(),
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: idempotency },
        timersRef: { current: timers },
        onToastRef: { current: vi.fn() },
      });
      activeHarness = null;
      return res;
    };

    const actions = getActions();
    dispatchRemoteCommandMock
      .mockResolvedValueOnce(queued202)
      .mockResolvedValueOnce(running200)
      .mockResolvedValueOnce({ ok: false, status: 0, data: null, errorCode: 'command_outcome_unknown', outcome: 'indeterminate' })
      .mockResolvedValueOnce({ ok: false, status: 0, data: null, errorCode: 'command_outcome_unknown', outcome: 'indeterminate' })
      .mockResolvedValueOnce({ ok: false, status: 0, data: null, errorCode: 'command_outcome_unknown', outcome: 'indeterminate' })
      .mockResolvedValueOnce({ ok: false, status: 0, data: null, errorCode: 'command_outcome_unknown', outcome: 'indeterminate' })
      .mockResolvedValueOnce({ ok: false, status: 0, data: null, errorCode: 'command_outcome_unknown', outcome: 'indeterminate' });

    // Approval: HTTP 202 queued -> running -> timeout retry all reuse the exact same approval client_cmd_id.
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe('pending');
    const approvalCmdId = dispatchRemoteCommandMock.mock.calls[0]?.[4] as string;
    vi.advanceTimersByTime(1500);
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe('pending');
    expect(dispatchRemoteCommandMock.mock.calls[1]?.[4]).toBe(approvalCmdId);
    vi.advanceTimersByTime(1500);
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe('pending');
    expect(dispatchRemoteCommandMock.mock.calls[2]?.[4]).toBe(approvalCmdId);

    // Candidate connect: timeout retry reuses its own candidate client_cmd_id, distinct from approvalCmdId.
    expect(await actions.resumeCandidate(runner, candidate)).toBeNull();
    const candCmdId = dispatchRemoteCommandMock.mock.calls[3]?.[4] as string;
    expect(candCmdId).not.toBe(approvalCmdId);
    vi.advanceTimersByTime(1500);
    expect(await actions.resumeCandidate(runner, candidate)).toBeNull();
    expect(dispatchRemoteCommandMock.mock.calls[4]?.[4]).toBe(candCmdId);

    // 4. Account switch cleanup: resetActionState clears BOTH approvalCmdIdsRef and candidateCmdIdsRef.
    connectionEpochRef.current += 1;
    idempotency.clear();
    actions.resetActionState();
    expect(await actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe('pending');
    expect(await actions.resumeCandidate(runner, candidate)).toBeNull();
    expect(dispatchRemoteCommandMock.mock.calls[5]?.[4]).not.toBe(approvalCmdId);
    expect(dispatchRemoteCommandMock.mock.calls[6]?.[4]).not.toBe(candCmdId);

    vi.unstubAllGlobals();
    timers.clearAll();
  });
});

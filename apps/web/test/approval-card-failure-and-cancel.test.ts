/**
 * Osmat — AgentHubApprovalCard shadowed failure recovery, retry-after-failure preservation,
 * and read-only Cancel turn gating regressions.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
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
  return { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [] };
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
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { GlobalRemoteApproval } from '../src/state/agentHubFsm';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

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

function collectText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(collectText).join('');
  const el = node as ReactElement<Record<string, unknown>>;
  return collectText(el.props?.children);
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
    resolveApproval: vi.fn(async () => 'pending' as const),
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

describe('AgentHubApprovalCard failure-state reconciliation and read-only cancel gating', () => {
  afterEach(() => {
    activeHarness = null;
    vi.useRealTimers();
  });

  it('immediately surfaces server-confirmed decision.status=failed during pending and stops 3s polling', async () => {
    vi.useFakeTimers();
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});
    const resolveApproval = vi.fn(async () => 'pending' as const);
    const harness = createHookHarness();

    let props = {
      approval: makeApproval(),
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

    const initialTree = renderCard();
    const allowBtn = findElements(initialTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    (allowBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    const pendingTree = renderCard();
    expect(findElements(pendingTree, (el) => el.props.role === 'status')).toHaveLength(1);
    expect(findElements(pendingTree, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(findElements(pendingTree, (el) => el.type === 'button')).toHaveLength(0);

    // One 3s poll ticks while still pending.
    vi.advanceTimersByTime(3000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshActiveHistory).toHaveBeenCalledTimes(1);

    // Server polling returns decision.status === 'failed' -> immediate alert + active retry buttons in 1 render.
    props = {
      ...props,
      approval: makeApproval({ decision: { approved: true, status: 'failed' } }),
    };
    const failedTree = renderCard();
    const alerts = findElements(failedTree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(collectText(alerts[0])).toContain('Allow once was not confirmed');
    const retryButtons = findElements(failedTree, (el) => el.type === 'button');
    expect(retryButtons).toHaveLength(2);
    expect(retryButtons.every((btn) => !btn.props.disabled)).toBe(true);

    // Polling timer is stopped immediately and does not fire again.
    vi.advanceTimersByTime(15000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshActiveHistory).toHaveBeenCalledTimes(1);

    // Local superseded pending feedback was cleared so a later snapshot without decision does not resurrect spinner.
    props = { ...props, approval: makeApproval({ decision: undefined }) };
    const cleanTree = renderCard();
    expect(findElements(cleanTree, (el) => el.props.role === 'status')).toHaveLength(0);
    expect(findElements(cleanTree, (el) => el.type === 'button')).toHaveLength(2);

    unmountHarness(harness);
  });

  it('preserves retry-after-failure pending polling for the same decision reference, yet breaks immediately on a new failed decision', async () => {
    vi.useFakeTimers();
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});
    const resolveApproval = vi.fn(async () => 'pending' as const);
    const harness = createHookHarness();
    const priorFailedDecision = { approved: false, status: 'failed' as const };

    let props = {
      approval: makeApproval({ decision: priorFailedDecision }),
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

    const initialTree = renderCard();
    expect(findElements(initialTree, (el) => el.props.role === 'alert')).toHaveLength(1);

    // Clicking Decline retries with the same priorFailedDecision still on props.
    const declineBtn = findElements(initialTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-subtle'))[0]!;
    (declineBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    const retryingTree = renderCard();
    expect(findElements(retryingTree, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(findElements(retryingTree, (el) => el.props.role === 'status')).toHaveLength(1);

    vi.advanceTimersByTime(3000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshActiveHistory).toHaveBeenCalledTimes(1);

    // A brand-new failed decision object from the server clears pending immediately.
    props = {
      ...props,
      approval: makeApproval({ decision: { approved: false, status: 'failed' } }),
    };
    const failedAgainTree = renderCard();
    expect(findElements(failedAgainTree, (el) => el.props.role === 'alert')).toHaveLength(1);
    expect(collectText(findElements(failedAgainTree, (el) => el.props.role === 'alert')[0])).toContain('Decline was not confirmed');

    vi.advanceTimersByTime(9000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);

    unmountHarness(harness);
  });

  it('disables Cancel turn with localized notice in read-only and releasing_control sessions and never calls sendSessionCommand', () => {
    const cases: Array<{
      label: string;
      sessionOverrides: Partial<RemoteSessionInfo>;
      isEn: boolean;
      expectedNotice: string;
    }> = [
      {
        label: 'read-only preview (EN)',
        sessionOverrides: { controlConnected: false },
        isEn: true,
        expectedNotice: 'Control required to cancel this turn',
      },
      {
        label: 'read-only preview (ZH)',
        sessionOverrides: { controlConnected: false },
        isEn: false,
        expectedNotice: '需接管会话后才能取消本轮',
      },
      {
        label: 'releasing_control (EN)',
        sessionOverrides: { controlConnected: true, executionState: 'releasing_control' },
        isEn: true,
        expectedNotice: 'Control required to cancel this turn',
      },
    ];

    for (const testCase of cases) {
      const sendSessionCommand = vi.fn(async () => true);
      const harness = createHookHarness();
      activeHarness = harness;
      harness.cursor = 0;
      const tree = AgentHubApprovalCard({
        approval: makeApproval({ canDecline: false }),
        session: makeSession(testCase.sessionOverrides),
        agentHub: makeAgentHub({ sendSessionCommand }),
        isEn: testCase.isEn,
      });
      flushEffects(harness);
      activeHarness = null;

      const cancelBtn = findElements(tree, (el) => el.type === 'button' && String(el.props.className).includes('btn-subtle'))[0]!;
      expect(cancelBtn.props.disabled, testCase.label).toBe(true);
      const statusNotes = findElements(tree, (el) => el.props.role === 'status');
      expect(statusNotes, testCase.label).toHaveLength(1);
      expect(collectText(statusNotes[0]), testCase.label).toContain(testCase.expectedNotice);

      // Even if onClick is invoked programmatically, sendSessionCommand must never be called.
      (cancelBtn.props.onClick as () => void)();
      expect(sendSessionCommand, testCase.label).not.toHaveBeenCalled();

      // Allow once remains enabled when not externally busy.
      const allowBtn = findElements(tree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
      expect(allowBtn.props.disabled, testCase.label).toBe(false);

      unmountHarness(harness);
    }
  });

  it('enables Cancel turn on controlled sessions and shows honest failure alert if sendSessionCommand returns false mid-click', async () => {
    vi.useFakeTimers();
    const sendSessionCommand = vi.fn(async () => true);
    const harness = createHookHarness();
    let props = {
      approval: makeApproval({ canDecline: false }),
      session: makeSession({ controlConnected: true, executionState: 'waiting_approval' }),
      agentHub: makeAgentHub({ sendSessionCommand }),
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

    const controlledTree = renderCard();
    const cancelBtn = findElements(controlledTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-subtle'))[0]!;
    expect(cancelBtn.props.disabled).toBe(false);
    expect(findElements(controlledTree, (el) => el.props.role === 'status')).toHaveLength(0);

    (cancelBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(sendSessionCommand).toHaveBeenCalledWith({ action: 'interrupt' }, '取消当前轮次');

    unmountHarness(harness);

    // Mid-click control drop: sendSessionCommand resolves to false -> renders failure alert without spinner or polling.
    const dropHarness = createHookHarness();
    const refreshSnapshot = vi.fn(async () => {});
    const failedSend = vi.fn(async () => false);
    props = {
      approval: makeApproval({ canDecline: false }),
      session: makeSession({ controlConnected: true, executionState: 'waiting_approval' }),
      agentHub: makeAgentHub({ sendSessionCommand: failedSend, refreshSnapshot }),
      isEn: true,
    };
    const renderDropCard = () => {
      activeHarness = dropHarness;
      dropHarness.cursor = 0;
      const tree = AgentHubApprovalCard(props);
      flushEffects(dropHarness);
      activeHarness = null;
      return tree;
    };

    const beforeClick = renderDropCard();
    const dropCancelBtn = findElements(beforeClick, (el) => el.type === 'button' && String(el.props.className).includes('btn-subtle'))[0]!;
    (dropCancelBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    const afterFail = renderDropCard();
    const alerts = findElements(afterFail, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(collectText(alerts[0])).toContain('Cancel turn was not confirmed');
    expect(findElements(afterFail, (el) => el.props.role === 'status')).toHaveLength(0);

    vi.advanceTimersByTime(6000);
    expect(refreshSnapshot).not.toHaveBeenCalled();

    unmountHarness(dropHarness);
  });
});

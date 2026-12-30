/**
 * Behavioral regression tests for remote question OS notification deduplication
 * (`questionAttemptKey`) and pending-answer alert suppression in `useAppNotifications`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
  useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
  useRef: (init: unknown) => {
    if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
    return harness.refs[harness.refIdx++];
  },
  useMemo: (fn: () => unknown) => fn(),
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = harness.effIdx++;
    const prev = harness.effects[idx];
    const changed =
      !prev ||
      !deps ||
      !prev.deps ||
      deps.length !== prev.deps.length ||
      deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      prev?.cleanup?.();
      const cleanup = fn();
      harness.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  },
}));

vi.mock('../src/state/useDesktopActivityReporter', () => ({
  useDesktopActivityReporter: () => undefined,
}));

vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: () => undefined,
}));

import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { useAppNotifications } from '../src/state/useAppNotifications';
import type { GlobalRemoteQuestion } from '../src/state/agentHubInterventions';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function resetHookHarness(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects = [];
  harness.refs = [];
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function renderHookPass(fn: () => void): void {
  harness.refIdx = 0;
  harness.effIdx = 0;
  fn();
}

function createFakeStore(): OsmatProductStore {
  return {
    connectionMode: 'browser-local',
    pendingApproval: null,
    pendingApprovals: [],
    streamingRun: null,
    lastRunAborted: false,
    sessions: [],
  } as unknown as OsmatProductStore;
}

function createFakeAgentHub(allPendingQuestions: GlobalRemoteQuestion[]): AgentHubGlobalStore {
  return {
    configured: true,
    fromCache: false,
    sessions: [],
    activeSession: null,
    activeItems: [],
    activePlanSteps: [],
    runners: [],
    activeRetry: null,
    allPendingApprovals: [],
    allPendingQuestions,
  } as unknown as AgentHubGlobalStore;
}

function installNotificationSpy(): Array<{ title: string; body: string }> {
  const created: Array<{ title: string; body: string }> = [];
  class FakeNotification {
    static permission = 'granted';
    close = vi.fn();
    constructor(public title: string, opts?: { body?: string }) {
      created.push({ title, body: opts?.body ?? '' });
    }
  }
  vi.stubGlobal('window', {
    Notification: FakeNotification,
    focus: vi.fn(),
    setTimeout: vi.fn(() => 1),
    clearTimeout: vi.fn(),
  });
  vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
  vi.stubGlobal('Notification', FakeNotification);
  return created;
}

const NOTIF_PREFS = {
  ...DEFAULT_UI_PREFS.notifications,
  enabled: true,
  notifyApprovals: true,
  fcmEnabled: false,
  ntfyEnabled: false,
};

function makeQuestion(overrides: Partial<GlobalRemoteQuestion> = {}): GlobalRemoteQuestion {
  return {
    questionId: 'q-1',
    hubSessionId: 'hub-7',
    runnerId: 'runner-a',
    hostGeneration: 'gen-1',
    turnId: 'turn-1',
    header: 'Deploy target',
    prompt: 'Choose staging or production?',
    options: [],
    multiSelect: false,
    sessionTitle: 'Release pipeline',
    ...overrides,
  };
}

describe('useAppNotifications remote question dedup and pending guard', () => {
  afterEach(() => {
    resetHookHarness();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fires a second OS notification when the same questionId appears on a new hostGeneration and turnId', () => {
    const created = installNotificationSpy();
    const store = createFakeStore();
    const onOpenRemoteSession = vi.fn();

    const firstAttempt = makeQuestion({
      runnerId: 'runner-a',
      hubSessionId: 'hub-7',
      questionId: 'q-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-1',
    });

    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([firstAttempt]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(1);

    // Re-rendering the same attempt stays deduplicated.
    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([{ ...firstAttempt }]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(1);

    // Replacing with a recycled questionId on a new hostGeneration + turnId must fire a second alert.
    const recycledAttempt = makeQuestion({
      runnerId: 'runner-a',
      hubSessionId: 'hub-7',
      questionId: 'q-1',
      hostGeneration: 'gen-2',
      turnId: 'turn-2',
      prompt: 'Confirm rollback?',
    });
    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([recycledAttempt]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(2);
    expect(created[1]?.body).toBe('Confirm rollback?');
  });

  it('skips pending remote questions and fires one retry alert when transitioning to failed or rejected', () => {
    const created = installNotificationSpy();
    const store = createFakeStore();
    const onOpenRemoteSession = vi.fn();

    const pendingQuestion = makeQuestion({
      answerState: { status: 'pending', clientCmdId: 'cmd-1' },
    });

    // Pending answer must not trigger an OS alert or mark the question as seen.
    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([pendingQuestion]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(0);

    // Transitioning from pending -> failed must trigger exactly one retry alert.
    const failedQuestion = makeQuestion({
      answerState: { status: 'failed', clientCmdId: 'cmd-1', error: 'timeout' },
    });
    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([failedQuestion]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(1);

    // Staying in failed state does not re-alert.
    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([{ ...failedQuestion }]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(1);

    // A separate pending question transitioning to rejected fires one retry alert,
    // while a pending question that resolves cleanly fires zero alerts.
    const pendingResolving = makeQuestion({
      questionId: 'q-2',
      turnId: 'turn-2',
      answerState: { status: 'pending', clientCmdId: 'cmd-2' },
    });
    const pendingRejected = makeQuestion({
      questionId: 'q-3',
      turnId: 'turn-3',
      answerState: { status: 'pending', clientCmdId: 'cmd-3' },
    });
    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([failedQuestion, pendingResolving, pendingRejected]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(1);

    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([
          failedQuestion,
          { ...pendingRejected, answerState: { status: 'rejected', clientCmdId: 'cmd-3' } },
        ]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(2);
  });

  it('preserves deduplication when hostGeneration and turnId are omitted', () => {
    const created = installNotificationSpy();
    const store = createFakeStore();
    const onOpenRemoteSession = vi.fn();

    const minimalQuestion = makeQuestion({
      hostGeneration: undefined,
      turnId: undefined,
    });

    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([minimalQuestion]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    renderHookPass(() => {
      useAppNotifications({
        store,
        agentHub: createFakeAgentHub([{ ...minimalQuestion }]),
        locale: 'en',
        notifications: NOTIF_PREFS,
        showToolActivity: true,
        onOpenRemoteSession,
      });
    });
    expect(created).toHaveLength(1);
  });
});

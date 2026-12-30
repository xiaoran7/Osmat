/**
 * Behavioral unit tests for Windows desktop taskbar status bridge (`syncDesktopTaskbarStatus`)
 * and dual-track aggregation hook (`useDesktopTaskbarStatus`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  effIdx: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef: <T,>(init: T) => {
      const idx = harness.refIdx++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: init };
      return harness.refs[idx] as { current: T };
    },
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
        harness.effects[idx] = {
          deps,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        };
      }
    },
  };
});

import {
  useDesktopTaskbarStatus,
  type DesktopTaskbarAgentHubStore,
  type DesktopTaskbarLocalStore,
} from '../src/state/useDesktopTaskbarStatus';
import {
  syncDesktopTaskbarStatus,
  type DesktopTaskbarStatusPayload,
} from '../src/utils/tauriNotificationBridge';

function resetHookHarness() {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects = [];
  harness.refs = [];
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function renderPass(store: DesktopTaskbarLocalStore, agentHub: DesktopTaskbarAgentHubStore) {
  harness.refIdx = 0;
  harness.effIdx = 0;
  useDesktopTaskbarStatus({ store, agentHub });
}

function makeLocalStore(
  overrides: Partial<DesktopTaskbarLocalStore> = {},
): DesktopTaskbarLocalStore {
  return {
    streamingRun: null,
    lastRunAborted: false,
    lastRunOutcome: undefined,
    sessions: [],
    pendingApprovals: [],
    ...overrides,
  };
}

function makeAgentHubStore(
  overrides: Partial<DesktopTaskbarAgentHubStore> = {},
): DesktopTaskbarAgentHubStore {
  return {
    configured: true,
    fromCache: false,
    sessions: [],
    allPendingApprovals: [],
    allPendingQuestions: [],
    ...overrides,
  };
}

function installDesktopEnv(opts: { focused?: boolean; tauri?: boolean } = {}) {
  let focused = opts.focused ?? false;
  const invoke = vi.fn(async () => true);
  const windowListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();

  const fakeWindow: Record<string, unknown> = {
    addEventListener: (type: string, fn: () => void) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      windowListeners.get(type)?.delete(fn);
    },
  };
  if (opts.tauri !== false) {
    fakeWindow.__TAURI_INTERNALS__ = { invoke };
  }

  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', {
    get hidden() {
      return false;
    },
    hasFocus: () => focused,
    addEventListener: (type: string, fn: () => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      docListeners.get(type)?.delete(fn);
    },
  });

  return {
    invoke,
    setFocused: (next: boolean) => {
      focused = next;
      if (next) {
        for (const fn of windowListeners.get('focus') ?? []) fn();
      }
    },
    sentStatuses: (): DesktopTaskbarStatusPayload[] =>
      invoke.mock.calls
        .filter((call) => call[0] === 'osmat_set_taskbar_status')
        .map((call) => (call[1] as { status: DesktopTaskbarStatusPayload }).status),
  };
}

afterEach(() => {
  resetHookHarness();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('syncDesktopTaskbarStatus bridge', () => {
  it('returns false without invoking when not on a Tauri desktop host', async () => {
    const env = installDesktopEnv({ tauri: false });
    const ok = await syncDesktopTaskbarStatus({
      busy: true,
      waitingCount: 1,
      unreadErrorCount: 0,
      attentionSeq: 1,
    });
    expect(ok).toBe(false);
    expect(env.invoke).not.toHaveBeenCalled();
  });

  it('normalizes counts and degrades gracefully on IPC failure', async () => {
    const env = installDesktopEnv({ tauri: true });
    const ok = await syncDesktopTaskbarStatus({
      busy: true,
      waitingCount: 2.8,
      unreadErrorCount: -3,
      attentionSeq: Number.NaN,
    });
    expect(ok).toBe(true);
    expect(env.sentStatuses()).toEqual([
      { busy: true, waitingCount: 2, unreadErrorCount: 0, attentionSeq: 0 },
    ]);

    env.invoke.mockRejectedValueOnce(new Error('ipc unavailable'));
    await expect(
      syncDesktopTaskbarStatus({
        busy: false,
        waitingCount: 0,
        unreadErrorCount: 0,
        attentionSeq: 0,
      }),
    ).resolves.toBe(false);
  });
});

describe('useDesktopTaskbarStatus dual-track aggregation', () => {
  it('skips IPC completely when running outside Tauri desktop', () => {
    const env = installDesktopEnv({ tauri: false });
    renderPass(
      makeLocalStore({
        streamingRun: { runId: 'r1', sessionId: 's1' } as DesktopTaskbarLocalStore['streamingRun'],
      }),
      makeAgentHubStore(),
    );
    expect(env.invoke).not.toHaveBeenCalled();
  });

  it('mirrors local and AgentHub busy states and deduplicates identical payloads', () => {
    const env = installDesktopEnv({ focused: false });
    const idleLocal = makeLocalStore();
    const idleRemote = makeAgentHubStore();

    renderPass(idleLocal, idleRemote);
    renderPass(idleLocal, idleRemote);
    expect(env.sentStatuses()).toEqual([
      { busy: false, waitingCount: 0, unreadErrorCount: 0, attentionSeq: 0 },
    ]);

    // Local run starts -> busy: true.
    renderPass(
      makeLocalStore({
        streamingRun: { runId: 'r1', sessionId: 's1' } as DesktopTaskbarLocalStore['streamingRun'],
      }),
      idleRemote,
    );
    // Re-render with same busy state -> deduplicated.
    renderPass(
      makeLocalStore({
        streamingRun: { runId: 'r1', sessionId: 's1' } as DesktopTaskbarLocalStore['streamingRun'],
      }),
      idleRemote,
    );
    expect(env.sentStatuses()).toHaveLength(2);
    expect(env.sentStatuses().at(-1)).toEqual({
      busy: true,
      waitingCount: 0,
      unreadErrorCount: 0,
      attentionSeq: 0,
    });

    // Cached AgentHub session does not trigger busy when local run stops.
    renderPass(
      idleLocal,
      makeAgentHubStore({
        fromCache: true,
        sessions: [
          {
            runnerId: 'runner-1',
            hubSessionId: 'hub-1',
            title: 'Cached',
            online: true,
            executionState: 'running',
            controlConnected: true,
            desktopActive: false,
            hostGeneration: 'g1',
            currentTurnId: 't1',
          } as unknown as DesktopTaskbarAgentHubStore['sessions'][number],
        ],
      }),
    );
    expect(env.sentStatuses().at(-1)?.busy).toBe(false);

    // Live AgentHub running session sets busy: true.
    renderPass(
      idleLocal,
      makeAgentHubStore({
        fromCache: false,
        sessions: [
          {
            runnerId: 'runner-1',
            hubSessionId: 'hub-1',
            title: 'Live',
            online: true,
            executionState: 'running',
            controlConnected: true,
            desktopActive: false,
            hostGeneration: 'g1',
            currentTurnId: 't1',
          } as unknown as DesktopTaskbarAgentHubStore['sessions'][number],
        ],
      }),
    );
    expect(env.sentStatuses().at(-1)?.busy).toBe(true);
  });

  it('aggregates local approvals, remote approvals, and remote questions and bumps attentionSeq on new arrivals', () => {
    const env = installDesktopEnv({ focused: false });

    // Initial mount with one pre-existing approval (e.g. reopened from tray): syncs count without bumping attentionSeq.
    const existingLocalApproval = {
      id: 'a1',
      approvalId: 'a1',
      sessionId: 's1',
      toolName: 'bash',
      title: 'Run cmd',
      detail: 'ls',
      submitting: false,
    } as unknown as DesktopTaskbarLocalStore['pendingApprovals'][number];

    renderPass(makeLocalStore({ pendingApprovals: [existingLocalApproval] }), makeAgentHubStore());
    expect(env.sentStatuses().at(-1)).toEqual({
      busy: false,
      waitingCount: 1,
      unreadErrorCount: 0,
      attentionSeq: 0,
    });

    // Submitting local approval and pending-decision remote approval are excluded; new actionable remote approval + question increment count & attentionSeq.
    const submittingLocal = {
      ...existingLocalApproval,
      id: 'a2',
      approvalId: 'a2',
      submitting: true,
    } as unknown as DesktopTaskbarLocalStore['pendingApprovals'][number];
    const remoteApproval = {
      runnerId: 'r1',
      hubSessionId: 'h1',
      approvalId: 'ra1',
      toolName: 'edit',
    } as unknown as DesktopTaskbarAgentHubStore['allPendingApprovals'][number];
    const pendingDecisionRemote = {
      runnerId: 'r1',
      hubSessionId: 'h1',
      approvalId: 'ra2',
      toolName: 'edit',
      decision: { status: 'pending' },
    } as unknown as DesktopTaskbarAgentHubStore['allPendingApprovals'][number];
    const remoteQuestion = {
      runnerId: 'r1',
      hubSessionId: 'h1',
      questionId: 'q1',
      prompt: 'Proceed?',
    } as unknown as DesktopTaskbarAgentHubStore['allPendingQuestions'][number];

    renderPass(
      makeLocalStore({ pendingApprovals: [existingLocalApproval, submittingLocal] }),
      makeAgentHubStore({
        allPendingApprovals: [remoteApproval, pendingDecisionRemote],
        allPendingQuestions: [remoteQuestion],
      }),
    );

    expect(env.sentStatuses().at(-1)).toEqual({
      busy: false,
      waitingCount: 3,
      unreadErrorCount: 0,
      attentionSeq: 1,
    });
  });

  it('tracks unfocused local and AgentHub run failures and clears unread errors on window focus', () => {
    const env = installDesktopEnv({ focused: false });

    // Start local run + remote running session.
    renderPass(
      makeLocalStore({
        streamingRun: { runId: 'run-err', sessionId: 's1' } as DesktopTaskbarLocalStore['streamingRun'],
      }),
      makeAgentHubStore({
        sessions: [
          {
            runnerId: 'r1',
            hubSessionId: 'h1',
            title: 'Remote job',
            online: true,
            executionState: 'running',
            controlConnected: true,
            desktopActive: false,
          } as unknown as DesktopTaskbarAgentHubStore['sessions'][number],
        ],
      }),
    );

    // Local run ends with error entry while unfocused.
    renderPass(
      makeLocalStore({
        streamingRun: null,
        sessions: [
          {
            sessionId: 's1',
            title: 'Local job',
            entries: [{ id: 'run-err_assistant', kind: 'assistant', isError: true }],
          } as unknown as DesktopTaskbarLocalStore['sessions'][number],
        ],
      }),
      makeAgentHubStore({
        sessions: [
          {
            runnerId: 'r1',
            hubSessionId: 'h1',
            title: 'Remote job',
            online: true,
            executionState: 'running',
            controlConnected: true,
            desktopActive: false,
          } as unknown as DesktopTaskbarAgentHubStore['sessions'][number],
        ],
      }),
    );
    expect(env.sentStatuses().at(-1)).toEqual({
      busy: true,
      waitingCount: 0,
      unreadErrorCount: 1,
      attentionSeq: 1,
    });

    // Remote session also transitions to failed while unfocused + one waiting approval arrives.
    const approval = {
      id: 'a1',
      approvalId: 'a1',
      sessionId: 's2',
      toolName: 'bash',
      title: 'Confirm',
      detail: 'rm',
      submitting: false,
    } as unknown as DesktopTaskbarLocalStore['pendingApprovals'][number];

    renderPass(
      makeLocalStore({
        streamingRun: null,
        pendingApprovals: [approval],
      }),
      makeAgentHubStore({
        sessions: [
          {
            runnerId: 'r1',
            hubSessionId: 'h1',
            title: 'Remote job',
            online: true,
            executionState: 'failed',
            controlConnected: true,
            desktopActive: false,
          } as unknown as DesktopTaskbarAgentHubStore['sessions'][number],
        ],
      }),
    );
    expect(env.sentStatuses().at(-1)).toEqual({
      busy: false,
      waitingCount: 1,
      unreadErrorCount: 2,
      attentionSeq: 2,
    });

    // Focusing window immediately clears unreadErrorCount to 0 while keeping waitingCount = 1.
    env.setFocused(true);
    expect(env.sentStatuses().at(-1)).toEqual({
      busy: false,
      waitingCount: 1,
      unreadErrorCount: 0,
      attentionSeq: 2,
    });
  });

  it('does not count aborted local runs as unread errors', () => {
    const env = installDesktopEnv({ focused: false });
    renderPass(
      makeLocalStore({
        streamingRun: { runId: 'run-abort', sessionId: 's1' } as DesktopTaskbarLocalStore['streamingRun'],
      }),
      makeAgentHubStore(),
    );
    renderPass(
      makeLocalStore({
        streamingRun: null,
        lastRunAborted: true,
        lastRunOutcome: 'aborted',
        sessions: [
          {
            sessionId: 's1',
            title: 'Aborted',
            entries: [{ id: 'run-abort_assistant', kind: 'assistant', isError: true }],
          } as unknown as DesktopTaskbarLocalStore['sessions'][number],
        ],
      }),
      makeAgentHubStore(),
    );
    expect(env.sentStatuses().at(-1)).toEqual({
      busy: false,
      waitingCount: 0,
      unreadErrorCount: 0,
      attentionSeq: 0,
    });
  });
});

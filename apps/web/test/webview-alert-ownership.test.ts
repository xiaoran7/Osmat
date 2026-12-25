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
  useId: () => 'test-id',
  useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
  useRef: (init: unknown) => {
    if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
    return harness.refs[harness.refIdx++];
  },
  useMemo: (fn: () => unknown) => fn(),
  useLayoutEffect: (fn: () => void) => fn(),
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
import {
  resolveWebViewAlertOwnership,
  useAppNotifications,
} from '../src/state/useAppNotifications';

function resetHookState(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.refs.length = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function makeBaseParams(overrides: {
  connectionMode?: 'server-hub' | 'android-standalone' | 'browser-local' | 'platform-gateway';
  notifications?: Partial<typeof DEFAULT_UI_PREFS.notifications>;
  pendingApprovals?: Array<Record<string, unknown>>;
  streamingRun?: { runId: string; sessionId: string } | null;
  sessions?: Array<{ sessionId: string; title: string }>;
  allPendingApprovals?: Array<Record<string, unknown>>;
  allPendingQuestions?: Array<Record<string, unknown>>;
}) {
  return {
    store: {
      connectionMode: overrides.connectionMode ?? 'server-hub',
      pendingApprovals: overrides.pendingApprovals ?? [],
      streamingRun: overrides.streamingRun ?? null,
      lastRunAborted: false,
      sessions: overrides.sessions ?? [{ sessionId: 'sess_1', title: 'Server Hub Chat' }],
    } as never,
    agentHub: {
      configured: true,
      fromCache: false,
      sessions: [],
      activeSession: null,
      activeItems: [],
      activePlanSteps: [],
      activeRetry: null,
      runners: [],
      allPendingApprovals: overrides.allPendingApprovals ?? [],
      allPendingQuestions: overrides.allPendingQuestions ?? [],
    } as never,
    locale: 'zh' as const,
    notifications: {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyReplies: true,
      notifyApprovals: true,
      ntfyEnabled: false,
      ...overrides.notifications,
    },
    showToolActivity: true,
    onOpenRemoteSession: vi.fn(),
    onOpenLocalSession: vi.fn(),
  };
}

function renderNotificationsHook(params: Parameters<typeof useAppNotifications>[0]): void {
  harness.refIdx = 0;
  harness.effIdx = 0;
  useAppNotifications(params);
}

afterEach(() => {
  resetHookState();
  vi.unstubAllGlobals();
});

describe('resolveWebViewAlertOwnership', () => {
  it('suppresses local alerts in server-hub mode on Android when fcmEnabled is true or omitted', () => {
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: true, agentHubRemoteAlreadyHandled: false });

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });

  it('preserves android-standalone native alert ownership regardless of fcmEnabled', () => {
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: true, agentHubRemoteAlreadyHandled: false });

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: false,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });

  it('suppresses AgentHub remote alerts on Android whenever agentHubFcmEnabled is true across all modes', () => {
    for (const connectionMode of ['server-hub', 'android-standalone', 'browser-local', 'platform-gateway'] as const) {
      expect(
        resolveWebViewAlertOwnership({
          connectionMode,
          notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
          hasAndroidBridge: true,
          hasNativeTaskAlerts: false,
        }).agentHubRemoteAlreadyHandled,
      ).toBe(true);
    }

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        hasAndroidBridge: false,
        hasNativeTaskAlerts: false,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });
});

describe('useAppNotifications WebView alert gating', () => {
  function stubAndroidBridge(withSetTaskAlerts = true) {
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    const setTaskAlerts = vi.fn();
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
        playAlertSound,
        ...(withSetTaskAlerts ? { setTaskAlerts } : {}),
      },
    });
    return { postAlertNotification, playAlertSound, setTaskAlerts };
  }

  it('makes zero postAlertNotification calls in server-hub mode when fcmEnabled=true and agentHubFcmEnabled=true', () => {
    const { postAlertNotification } = stubAndroidBridge();

    // Start a run, then finish it + raise local approval + remote approval + remote question
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        streamingRun: { runId: 'run_1', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_1', approvalId: 'ap_loc_1', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'npm test', title: 'Run test' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-1', approvalId: 'ap_rem_1', toolName: 'bash', description: 'Run build' },
        ],
        allPendingQuestions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-1', questionId: 'q_rem_1', header: 'Deploy', prompt: 'Proceed?' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('posts local Android bridge alerts in server-hub mode when fcmEnabled=false and agentHubFcmEnabled=false', () => {
    const { postAlertNotification } = stubAndroidBridge();

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_2', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_2', approvalId: 'ap_loc_2', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'ls', title: 'List files' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-2', approvalId: 'ap_rem_2', toolName: 'bash', description: 'Run test' },
        ],
        allPendingQuestions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-2', questionId: 'q_rem_2', header: 'Confirm', prompt: 'Continue?' },
        ],
      }),
    );

    expect(postAlertNotification).toHaveBeenCalledTimes(4);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('exec_shell'), 'ls', 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Server Hub Chat'), expect.any(String), 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('bash'), 'Run test', 'ah:pc-1::hub-2');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Confirm'), 'Continue?', 'ah:pc-1::hub-2');
  });

  it('preserves android-standalone native local suppression even when fcmEnabled=false', () => {
    const { postAlertNotification } = stubAndroidBridge(true);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
        streamingRun: { runId: 'run_3', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_3', approvalId: 'ap_loc_3', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'pwd', title: 'Pwd' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-3', approvalId: 'ap_rem_3', toolName: 'bash', description: 'Build' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });
});

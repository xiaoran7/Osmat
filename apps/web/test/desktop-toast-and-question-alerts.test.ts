/**
 * Behavioral tests for desktop Tauri toast deep-link target handoff,
 * remote question OS alerts, and Web Notification click navigation.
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

import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { useAppNotifications } from '../src/state/useAppNotifications';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import {
  OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT,
  subscribeDesktopNotificationClick,
  takePendingDesktopNotificationTarget,
  type DesktopNotificationTarget,
} from '../src/utils/tauriNotificationBridge';

function resetHookHarness() {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects = [];
  harness.refs = [];
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function renderHookPass(fn: () => void) {
  harness.refIdx = 0;
  harness.effIdx = 0;
  fn();
}

function createFakeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'browser-local',
    pendingApproval: null,
    pendingApprovals: [],
    streamingRun: null,
    lastRunAborted: false,
    sessions: [
      {
        sessionId: 'local-1',
        title: 'Local Build Session',
        createdAt: '2026-12-24T00:00:00Z',
        updatedAt: '2026-12-24T00:00:00Z',
        pinned: false,
        workspacePath: '/workspace/demo',
        messageCount: 2,
      },
    ],
    ...overrides,
  } as unknown as OsmatProductStore;
}

function createFakeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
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
    allPendingQuestions: [],
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

describe('Desktop toast deep-link bridge', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('forwards structured session targets to osmat_notify_desktop and omits empty targets', async () => {
    const invoke = vi.fn(async () => true);
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      focus: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });

    const prefs = { ...DEFAULT_UI_PREFS.notifications, enabled: true, fcmEnabled: false, ntfyEnabled: false };

    const resWithTarget = await dispatchOsmatNotification(
      '等待回答 · 部署确认',
      '是否继续发布到预发环境？',
      prefs,
      false,
      undefined,
      false,
      {
        type: 'approval',
        sessionId: 'ah:r-win::hub-9',
        runnerId: 'r-win',
        hubSessionId: 'hub-9',
        questionId: 'q-42',
      },
    );
    expect(resWithTarget.localShown).toBe(true);
    expect(invoke).toHaveBeenCalledWith('osmat_notify_desktop', {
      title: '等待回答 · 部署确认',
      body: '是否继续发布到预发环境？',
      target: {
        sessionId: 'ah:r-win::hub-9',
        runnerId: 'r-win',
        hubSessionId: 'hub-9',
        questionId: 'q-42',
      },
    });

    invoke.mockClear();
    const resWithoutTarget = await dispatchOsmatNotification('纯通知', '无会话目标', prefs, false);
    expect(resWithoutTarget.localShown).toBe(true);
    expect(invoke).toHaveBeenCalledWith('osmat_notify_desktop', {
      title: '纯通知',
      body: '无会话目标',
    });
  });

  it('consumes pending tray-recreated targets and drains the pending slot on live click events', async () => {
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'osmat_take_pending_notification_target') {
        return { runnerId: ' r-1 ', hubSessionId: ' hub-2 ', questionId: ' q-7 ' };
      }
      return null;
    });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });

    const pending = await takePendingDesktopNotificationTarget();
    expect(pending).toEqual({ runnerId: 'r-1', hubSessionId: 'hub-2', questionId: 'q-7' });
    expect(invoke).toHaveBeenCalledWith('osmat_take_pending_notification_target', {});

    invoke.mockClear();
    const received: DesktopNotificationTarget[] = [];
    const unsubscribe = subscribeDesktopNotificationClick((target) => {
      received.push(target);
    });
    const event = { detail: { sessionId: ' local-42 ' } } as unknown as Event;
    for (const fn of listeners.get(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT) ?? []) {
      fn(event);
    }
    expect(received).toEqual([{ sessionId: 'local-42' }]);
    expect(invoke).toHaveBeenCalledWith('osmat_take_pending_notification_target', {});

    unsubscribe();
    expect(listeners.get(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT)?.size ?? 0).toBe(0);
  });
});

describe('useAppNotifications remote question alerts and Web click navigation', () => {
  afterEach(() => {
    resetHookHarness();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('alerts on pending remote questions, deduplicates by questionKey, respects notifyApprovals, and navigates on click', async () => {
    const focusSpy = vi.fn();
    const createdNotifs: Array<{ title: string; body: string; onclick?: () => void; close: ReturnType<typeof vi.fn> }> = [];
    class FakeNotification {
      static permission = 'granted';
      onclick?: () => void;
      onclose?: () => void;
      close = vi.fn();
      constructor(public title: string, opts?: { body?: string }) {
        createdNotifs.push({
          title,
          body: opts?.body ?? '',
          close: this.close,
          get onclick() {
            return self.onclick;
          },
        });
        const self = this;
        createdNotifs[createdNotifs.length - 1] = self as unknown as typeof createdNotifs[number];
      }
    }
    vi.stubGlobal('window', {
      Notification: FakeNotification,
      focus: focusSpy,
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('Notification', FakeNotification);

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    const prefs = { ...DEFAULT_UI_PREFS.notifications, enabled: true, notifyApprovals: true, fcmEnabled: false, ntfyEnabled: false };
    const question = {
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
    };

    // Pass 1: notifyApprovals disabled -> no alert
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({ allPendingQuestions: [question] }),
        locale: 'en',
        notifications: { ...prefs, notifyApprovals: false },
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });
    });
    expect(createdNotifs).toHaveLength(0);

    // Pass 2: notifyApprovals enabled -> dispatches one alert
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({ allPendingQuestions: [question] }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });
    });
    expect(createdNotifs).toHaveLength(1);
    expect(createdNotifs[0]!.title).toBe('Question · Deploy target');
    createdNotifs[0]!.onclick?.();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('runner-a', 'hub-7');

    // Pass 3: same question still active -> deduplicated
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({ allPendingQuestions: [{ ...question }] }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });
    });
    expect(createdNotifs).toHaveLength(1);

    // Pass 4: resolved then re-asked -> alerts again
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({ allPendingQuestions: [] }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });
    });
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({ allPendingQuestions: [question] }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });
    });
    expect(createdNotifs).toHaveLength(2);
  });

  it('alerts once per local approval across sessions and stays quiet when the primary approval flips', () => {
    const titles: string[] = [];
    class FakeNotification {
      static permission = 'granted';
      close = vi.fn();
      constructor(title: string) { titles.push(title); }
    }
    vi.stubGlobal('window', {
      Notification: FakeNotification,
      focus: vi.fn(),
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('Notification', FakeNotification);

    const approval = (sessionId: string) => ({
      id: `ap-${sessionId}`, approvalId: `ap-${sessionId}`, sessionId, toolName: `tool-${sessionId}`, title: 'Run', detail: 'npm test',
    }) as unknown as OsmatProductStore['pendingApprovals'][number];
    const [a, b] = [approval('a'), approval('b')];
    const render = (pendingApprovals: OsmatProductStore['pendingApprovals'], pendingApproval: OsmatProductStore['pendingApproval']) =>
      renderHookPass(() => {
        useAppNotifications({
          store: createFakeStore({ pendingApprovals, pendingApproval }),
          agentHub: createFakeAgentHub(),
          locale: 'en',
          notifications: {
            ...DEFAULT_UI_PREFS.notifications, enabled: true, notifyApprovals: true, fcmEnabled: false, ntfyEnabled: false,
          },
          showToolActivity: true,
          onOpenRemoteSession: vi.fn(),
          onOpenLocalSession: vi.fn(),
        });
      });

    render([a], a);
    render([a, b], a);
    render([a, b], b);
    render([a, b], a);
    expect(titles).toEqual(['Approval Needed: tool-a', 'Approval Needed: tool-b']);
  });

  it('wires Web Notification click handlers for local approvals and local replies', () => {
    const focusSpy = vi.fn();
    const createdNotifs: Array<{ title: string; onclick?: () => void; close: ReturnType<typeof vi.fn> }> = [];
    class FakeNotification {
      static permission = 'granted';
      onclick?: () => void;
      onclose?: () => void;
      close = vi.fn();
      constructor(public title: string) {
        createdNotifs.push(this);
      }
    }
    vi.stubGlobal('window', {
      Notification: FakeNotification,
      focus: focusSpy,
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('Notification', FakeNotification);

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    const prefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyApprovals: true,
      notifyReplies: true,
      fcmEnabled: false,
      ntfyEnabled: false,
    };

    // Local pending approval + active streaming run
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          pendingApprovals: [{
            id: 'ap-1',
            approvalId: 'ap-1',
            sessionId: 'local-1',
            toolName: 'exec_shell',
            title: 'Run tests',
            detail: 'npm test',
          }] as unknown as OsmatProductStore['pendingApprovals'],
          streamingRun: { runId: 'run-1', sessionId: 'local-1' } as unknown as OsmatProductStore['streamingRun'],
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });
    });

    expect(createdNotifs).toHaveLength(1);
    expect(createdNotifs[0]!.title).toContain('Approval Needed');
    createdNotifs[0]!.onclick?.();
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-1');

    // Run completes -> reply notification with click handler
    onOpenLocalSession.mockClear();
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          pendingApproval: null,
          streamingRun: null,
          lastRunAborted: false,
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });
    });

    expect(createdNotifs).toHaveLength(2);
    expect(createdNotifs[1]!.title).toContain('Local Build Session');
    createdNotifs[1]!.onclick?.();
    expect(focusSpy).toHaveBeenCalledTimes(2);
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-1');
  });

  it('syncs non-selected question-only sessions via syncRemoteWork and suppresses untagged Android WebView alerts by default', () => {
    const syncPayloads: Array<Record<string, unknown>> = [];
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    const setTaskAlerts = vi.fn();
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        syncRemoteWork: (payload: string) => syncPayloads.push(JSON.parse(payload)),
        postAlertNotification,
        playAlertSound,
        setTaskAlerts,
        isWorkOverlayEnabled: () => false,
        isAppInForeground: () => false,
      },
      focus: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });

    const selectedSession = {
      runnerId: 'pc-1',
      hubSessionId: 'hub-selected',
      title: 'Selected Chat',
      agent: 'codex',
      workspacePath: '.',
      online: true,
      controlConnected: true,
      executionState: 'idle',
      currentTurnId: 'turn-0',
      hostGeneration: 'gen-1',
    };
    const bgQuestionSession = {
      runnerId: 'pc-1',
      hubSessionId: 'hub-bg-q',
      title: 'Background Question Task',
      agent: 'codex',
      workspacePath: '.',
      online: true,
      controlConnected: true,
      executionState: 'awaiting_input',
      currentTurnId: 'turn-q1',
      hostGeneration: 'gen-1',
    };
    const bgApprovalSession = {
      runnerId: 'pc-1',
      hubSessionId: 'hub-bg-a',
      title: 'Background Approval Task',
      agent: 'codex',
      workspacePath: '.',
      online: true,
      controlConnected: true,
      executionState: 'awaiting_permission',
      currentTurnId: 'turn-a1',
      hostGeneration: 'gen-1',
    };
    const pendingQuestion = {
      questionId: 'q-bg-1',
      hubSessionId: 'hub-bg-q',
      runnerId: 'pc-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-q1',
      header: 'Confirm deploy',
      prompt: 'Deploy to staging?',
      options: [],
      multiSelect: false,
      sessionTitle: 'Background Question Task',
    };
    const pendingApproval = {
      approvalId: 'ap-bg-1',
      hubSessionId: 'hub-bg-a',
      runnerId: 'pc-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-a1',
      toolName: 'bash',
      description: 'Run release script',
      commandPreview: 'npm run release',
    };

    const defaultPrefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyApprovals: true,
      fcmEnabled: false,
      ntfyEnabled: false,
    };
    expect(defaultPrefs.agentHubFcmEnabled).toBe(false);

    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({ connectionMode: 'android-standalone' }),
        agentHub: createFakeAgentHub({
          sessions: [selectedSession, bgQuestionSession, bgApprovalSession] as never,
          activeSession: selectedSession as never,
          runners: [{ id: 'pc-1', deviceName: 'Workstation', online: true }] as never,
          allPendingQuestions: [pendingQuestion] as never,
          allPendingApprovals: [pendingApproval] as never,
        }),
        locale: 'en',
        notifications: defaultPrefs,
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession: vi.fn(),
      });
    });

    // Non-selected question-only session must sync to RemoteWorkMonitor with questionId and notifyOnFinish
    const qSync = syncPayloads.find((p) => p.hubSessionId === 'hub-bg-q');
    expect(qSync).toMatchObject({
      runnerId: 'pc-1',
      hubSessionId: 'hub-bg-q',
      state: 'waiting_input',
      questionId: 'q-bg-1',
      notifyOnFinish: true,
      start: true,
    });
    const aSync = syncPayloads.find((p) => p.hubSessionId === 'hub-bg-a');
    expect(aSync).toMatchObject({
      runnerId: 'pc-1',
      hubSessionId: 'hub-bg-a',
      state: 'waiting',
      notifyOnFinish: true,
      approval: { id: 'ap-bg-1', tool: 'bash' },
    });

    // Default Android WebView must NOT post untagged 100_xxx duplicate alerts or extra foreground sound
    expect(postAlertNotification).not.toHaveBeenCalled();
    expect(playAlertSound).not.toHaveBeenCalled();
  });

  it('does not suppress Android WebView question fallback on multi-question turns when AgentHub FCM is disabled', () => {
    const syncPayloads: Array<Record<string, unknown>> = [];
    const postAlertNotification = vi.fn(() => true);
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        syncRemoteWork: (payload: string) => syncPayloads.push(JSON.parse(payload)),
        postAlertNotification,
        playAlertSound: vi.fn(() => true),
        setTaskAlerts: vi.fn(),
        isWorkOverlayEnabled: () => false,
        isAppInForeground: () => false,
      },
      focus: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });

    const multiSession = {
      runnerId: 'pc-1',
      hubSessionId: 'hub-multi',
      title: 'Multi Question Task',
      agent: 'codex',
      workspacePath: '.',
      online: true,
      controlConnected: true,
      executionState: 'awaiting_input',
      currentTurnId: 'turn-m1',
      hostGeneration: 'gen-1',
    };
    const q1 = {
      questionId: 'q-m1',
      hubSessionId: 'hub-multi',
      runnerId: 'pc-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-m1',
      header: 'First question',
      prompt: 'Pick target?',
      options: [],
      multiSelect: false,
      sessionTitle: 'Multi Question Task',
    };
    const q2 = {
      ...q1,
      questionId: 'q-m2',
      header: 'Second question',
      prompt: 'Pick region?',
    };
    const prefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyApprovals: true,
      fcmEnabled: false,
      agentHubFcmEnabled: false,
      ntfyEnabled: false,
    };

    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({ connectionMode: 'android-standalone' }),
        agentHub: createFakeAgentHub({
          sessions: [multiSession] as never,
          activeSession: multiSession as never,
          runners: [{ id: 'pc-1', deviceName: 'Workstation', online: true }] as never,
          allPendingQuestions: [q1, q2] as never,
        }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession: vi.fn(),
      });
    });

    // syncRemoteWork omits questionId when multiple questions share a turn
    const multiSync = syncPayloads.find((p) => p.hubSessionId === 'hub-multi');
    expect(multiSync?.state).toBe('waiting_input');
    expect(multiSync?.questionId).toBeUndefined();
    // Without FCM, WebView fallback must still fire so multi-question turns are not silently dropped
    expect(postAlertNotification).toHaveBeenCalledTimes(2);

    // When AgentHub FCM is enabled, multi-question turns remain suppressed on WebView
    resetHookHarness();
    postAlertNotification.mockClear();
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({ connectionMode: 'android-standalone' }),
        agentHub: createFakeAgentHub({
          sessions: [multiSession] as never,
          activeSession: multiSession as never,
          runners: [{ id: 'pc-1', deviceName: 'Workstation', online: true }] as never,
          allPendingQuestions: [q1, q2] as never,
        }),
        locale: 'en',
        notifications: { ...prefs, agentHubFcmEnabled: true },
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession: vi.fn(),
      });
    });
    expect(postAlertNotification).not.toHaveBeenCalled();
  });
});

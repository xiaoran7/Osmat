/**
 * Regression tests for desktop Tauri notification deep-link session validation,
 * workspaceOwnerId reset, and exact intervention card focusing
 * (`desktop-notification-deeplink-validation.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  stateIdx: 0,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  effIdx: 0,
  contextOverrides: new Map<unknown, unknown>(),
  rerender: () => {},
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    createContext: (def: unknown) => ({ _def: def }),
    useContext: (ctx: { _def?: unknown }) =>
      harness.contextOverrides.has(ctx) ? harness.contextOverrides.get(ctx) : ctx._def,
    useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
    useState: (init: unknown) => {
      const idx = harness.stateIdx++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setState = (next: unknown) => {
        const prev = harness.states[idx];
        const val = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
        if (!Object.is(prev, val)) {
          harness.states[idx] = val;
          harness.rerender();
        }
      };
      return [harness.states[idx], setState];
    },
    useRef: (init: unknown) => {
      const idx = harness.refIdx++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: init };
      return harness.refs[idx];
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
        harness.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    },
  };
});

import { PlatformGatewayContext } from '../src/lib/platformGateway';
import { approvalAttemptKey, questionAttemptKey, type GlobalRemoteApproval, type GlobalRemoteQuestion } from '../src/state/agentHubInterventions';
import { nativeApprovalKey, setReviewedNativeApprovalKey, useReviewedNativeApprovalKey } from '../src/state/nativeApprovalStore';
import {
  useDesktopNotificationDeepLink,
  type UseDesktopNotificationDeepLinkParams,
} from '../src/state/useDesktopNotificationDeepLink';
import type { PendingRuntimeApproval } from '../src/types/product';
import { INTERVENTION_ATTR, INTERVENTION_KEY_ATTR } from '../src/utils/interventionFocus';
import {
  OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT,
  clearPendingDesktopNotificationTargetCache,
  type DesktopNotificationTarget,
} from '../src/utils/tauriNotificationBridge';

function resetHarness() {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects.length = 0;
  harness.states.length = 0;
  harness.refs.length = 0;
  harness.contextOverrides.clear();
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
  harness.rerender = () => {};
}

async function flushMicrotasks(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function createFakeTauriWindow(
  invoke: ReturnType<typeof vi.fn>,
): {
  emitClick: (detail: DesktopNotificationTarget | null | undefined) => void;
} {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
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
  return {
    emitClick: (detail) => {
      const ev = { detail } as unknown as Event;
      for (const fn of listeners.get(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT) ?? []) {
        fn(ev);
      }
    },
  };
}

function mountHook(initialParams: UseDesktopNotificationDeepLinkParams) {
  let params = { ...initialParams };
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    harness.effIdx = 0;
    useDesktopNotificationDeepLink(params);
  };
  harness.rerender = render;
  render();
  return {
    rerender: (patch?: Partial<UseDesktopNotificationDeepLinkParams>) => {
      if (patch) params = { ...params, ...patch };
      render();
    },
  };
}

describe('desktop notification deep-link validation & intervention focus', () => {
  afterEach(() => {
    resetHarness();
    clearPendingDesktopNotificationTargetCache();
    setReviewedNativeApprovalKey(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('drops stale cross-account remote targets instead of opening phantom sessions, and refreshes once for newly created sessions', async () => {
    const invoke = vi.fn(async () => null);
    const fakeWin = createFakeTauriWindow(invoke);
    const onOpenRemoteSession = vi.fn();

    let resolveRefresh!: () => void;
    const onRefreshAgentHubSnapshot = vi.fn(
      () => new Promise<void>((resolve) => { resolveRefresh = resolve; }),
    );

    const mounted = mountHook({
      enabled: true,
      bootstrapped: true,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_000,
      agentHubSessions: [{ runnerId: 'win-1', hubSessionId: 'hub-existing' }],
      onRefreshAgentHubSnapshot,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // 1. Stale toast from deleted runner / other account -> refreshes once, still missing, dropped cleanly
    fakeWin.emitClick({ runnerId: 'win-stale', hubSessionId: 'hub-gone', approvalId: 'ap-stale' });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onRefreshAgentHubSnapshot).toHaveBeenCalledTimes(1);

    resolveRefresh();
    await flushMicrotasks();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onRefreshAgentHubSnapshot).toHaveBeenCalledTimes(1);

    // 2. Newly created session -> refreshes once, appears in hydrated sessions, then opens
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-brand-new' });
    expect(onRefreshAgentHubSnapshot).toHaveBeenCalledTimes(2);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    mounted.rerender({
      agentHubSessions: [
        { runnerId: 'win-1', hubSessionId: 'hub-existing' },
        { runnerId: 'win-1', hubSessionId: 'hub-brand-new' },
      ],
    });
    resolveRefresh();
    await flushMicrotasks();
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-1', 'hub-brand-new');
  });

  it('clears pending desktop deep-link on workspaceOwnerId switch', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-a', hubSessionId: 'hub-a', approvalId: 'ap-a' }
        : null,
    );
    createFakeTauriWindow(invoke);
    harness.contextOverrides.set(PlatformGatewayContext, {
      account: { workspace: { workspace_owner_id: 'owner-A' } },
    });

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: true,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1_000,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // Switch account workspace before live hydration finishes
    harness.contextOverrides.set(PlatformGatewayContext, {
      account: { workspace: { workspace_owner_id: 'owner-B' } },
    });
    mounted.rerender({
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2_000,
      agentHubSessions: [{ runnerId: 'win-a', hubSessionId: 'hub-a' }],
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('focuses exact remote approval/question cards and reviews local native approvals without auto-approving', async () => {
    const invoke = vi.fn(async () => null);
    const fakeWin = createFakeTauriWindow(invoke);
    const queriedSelectors: string[] = [];
    let exactCardMounted = true;
    const focusMock = vi.fn();
    const scrollIntoViewMock = vi.fn();
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal('window', {
      ...(globalThis.window as unknown as Record<string, unknown>),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });
    vi.stubGlobal('document', {
      querySelector: (selector: string) => {
        queriedSelectors.push(selector);
        if (!exactCardMounted && selector.includes(INTERVENTION_KEY_ATTR)) return null;
        return { focus: focusMock, scrollIntoView: scrollIntoViewMock };
      },
    });

    const remoteApproval = {
      runnerId: 'win-1',
      hubSessionId: 'hub-1',
      approvalId: 'ap-42',
      hostGeneration: 'gen-1',
      turnId: 'turn-1',
      toolName: 'run_shell',
      description: 'npm test',
    } as GlobalRemoteApproval;
    const remoteQuestion = {
      runnerId: 'win-1',
      hubSessionId: 'hub-1',
      questionId: 'q-99',
      hostGeneration: 'gen-1',
      turnId: 'turn-2',
      header: 'Deploy?',
      prompt: 'Choose env',
      options: [],
      multiSelect: false,
    } as GlobalRemoteQuestion;
    const localApproval: PendingRuntimeApproval = {
      id: 'local-ap-7',
      approvalId: 'local-ap-7',
      runId: 'run-7',
      sessionId: 'local-7',
      toolName: 'write_file',
      title: 'write_file 需要你的确认',
      detail: 'Modify config.json',
      risk: 'medium',
    };

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    mountHook({
      enabled: true,
      bootstrapped: true,
      localNavigationSeq: 0,
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_000,
      agentHubSessions: [{ runnerId: 'win-1', hubSessionId: 'hub-1' }],
      agentHubPendingApprovals: [remoteApproval],
      agentHubPendingQuestions: [remoteQuestion],
      localPendingApprovals: [localApproval],
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();

    const drainRaf = () => {
      while (rafQueue.length > 0) rafQueue.shift()!(16);
    };

    // 1. Remote approval click -> opens session and focuses exact approval card
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', approvalId: 'ap-42' });
    drainRaf();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-1', 'hub-1');
    expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="approval"`);
    expect(queriedSelectors.at(-1)).toContain(INTERVENTION_KEY_ATTR);
    expect(queriedSelectors.at(-1)).toContain(approvalAttemptKey('win-1', remoteApproval).replace(/["\\]/g, '\\$&'));

    // 2. Remote question click -> opens session and focuses exact question card
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', questionId: 'q-99' });
    drainRaf();
    expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="question"`);
    expect(queriedSelectors.at(-1)).toContain(questionAttemptKey('win-1', remoteQuestion).replace(/["\\]/g, '\\$&'));

    // 3. Local native approval click -> opens local session, marks reviewed key, focuses native-approval card
    fakeWin.emitClick({ sessionId: 'local-7', approvalId: 'local-ap-7' });
    drainRaf();
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-7');
    const expectedNativeKey = nativeApprovalKey(localApproval);
    expect(useReviewedNativeApprovalKey()).toBe(expectedNativeKey);
    expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="native-approval"`);
    expect(focusMock).toHaveBeenCalledTimes(3);
    exactCardMounted = false;
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', approvalId: 'expired' });
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', questionId: 'expired' });
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', approvalId: 'ap-42' });
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', questionId: 'q-99' });
    drainRaf();
    expect(focusMock).toHaveBeenCalledTimes(3);
  });
});

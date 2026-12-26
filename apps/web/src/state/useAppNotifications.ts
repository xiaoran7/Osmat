/**
 * Osmat v2.6.3 — App-Level Notification & Desktop Alert Side-Effect Hook (`useAppNotifications.ts`).
 * Dispatches approval & reply completion alerts for local sessions and AgentHub workstations.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef } from 'react';
import type { OsmatLocale } from '../i18n/messages';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteFold';
import { getAgentBrandMeta, isLiveWaitingExecutionState, isRemoteSessionRunning, isTerminalExecutionState } from '../lib/agenthubSessionTree';
import { collectCurrentTurnTools, extractLivePlanSteps, overlayToolLabel, resolveAnchoredRemoteTurnStart } from '../lib/liveTurnProgress';
import { androidWorkBridge } from './notificationsBridge';
import { questionKey } from './agentHubInterventions';
import { peekRemoteSession } from './agentHubPreload';
import { approvalKey } from './useVisibleApprovals';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import type { OsmatNotificationPrefs } from './uiPreferences';
import { dispatchOsmatNotification } from './uiPreferences';
import type { AgentHubGlobalStore } from './useAgentHubStore';
import { useDesktopActivityReporter } from './useDesktopActivityReporter';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../types/product';

export function resolveLocalNotificationPrefs(
  connectionMode: ConnectionRuntimeMode,
  notifications: OsmatNotificationPrefs,
): OsmatNotificationPrefs {
  return connectionMode === 'server-hub'
    ? { ...notifications, fcmEnabled: false }
    : notifications;
}

export interface WebViewAlertOwnership {
  localAlreadyHandled: boolean;
  agentHubRemoteAlreadyHandled: boolean;
}

export function resolveWebViewAlertOwnership(params: {
  connectionMode: ConnectionRuntimeMode;
  notifications: Pick<OsmatNotificationPrefs, 'fcmEnabled' | 'agentHubFcmEnabled'>;
  hasAndroidBridge: boolean;
  hasNativeTaskAlerts?: boolean;
  hasSyncRemoteWork?: boolean;
}): WebViewAlertOwnership {
  const {
    connectionMode,
    notifications,
    hasAndroidBridge,
    hasNativeTaskAlerts = hasAndroidBridge,
    hasSyncRemoteWork = false,
  } = params;
  const standaloneNative = connectionMode === 'android-standalone' && hasNativeTaskAlerts;
  const serverHubFcm = connectionMode === 'server-hub' && hasAndroidBridge && notifications.fcmEnabled !== false;
  return {
    localAlreadyHandled: standaloneNative || serverHubFcm,
    agentHubRemoteAlreadyHandled: hasSyncRemoteWork || (hasAndroidBridge && Boolean(notifications.agentHubFcmEnabled)),
  };
}

export function remoteWorkState(session: RemoteSessionInfo): string {
  if (!session.online) return 'workstation_offline';
  if (isRemoteSessionRunning(session)) return 'running';
  const state = session.executionState.trim().toLowerCase();
  if (isLiveWaitingExecutionState(state)) return state.endsWith('_input') ? 'waiting_input' : 'waiting';
  return state === 'idle' || isTerminalExecutionState(state) ? state : 'unknown';
}

type WorkStore = Pick<AgentHubGlobalStore, 'configured' | 'fromCache' | 'sessions' | 'activeSession' | 'activeItems' |
  'activePlanSteps' | 'runners' | 'activeRetry'> & Partial<Pick<AgentHubGlobalStore, 'allPendingApprovals' | 'allPendingQuestions'>>;

const VISIBLE_STEPS = 4;

function currentProgress(store: WorkStore, turnId: string, showTools: boolean, isEn: boolean) {
  const { activeItems } = store;
  const lastUser = activeItems.findLastIndex(item => item.kind === 'user');
  const turn = activeItems.slice(lastUser + 1).filter(item => !turnId || !item.turnId || item.turnId === turnId);
  const last = turn.at(-1);
  const replying = last?.kind === 'assistant' && last.phase !== 'commentary' && last.text.trim();
  const step = replying ? (isEn ? 'Replying' : '正在回复') : '';
  const userTurn = activeItems[lastUser]?.turnId;
  if (turnId && userTurn && turnId !== userTurn && !turn.some(item => item.turnId === turnId)) return {};
  const plan = extractLivePlanSteps(showTools ? turn : [], store.activePlanSteps, true);
  if (plan.length) {
    const active = plan.findIndex(entry => entry.status === 'in_progress');
    const focus = active >= 0 ? active : plan.findIndex(entry => entry.status === 'pending');
    const from = Math.max(0, Math.min(focus < 0 ? plan.length : focus - 1, plan.length - VISIBLE_STEPS));
    return {
      step: plan[active]?.step ?? step,
      completedSteps: plan.filter(entry => entry.status === 'completed').length,
      totalSteps: plan.length,
      steps: plan.slice(from, from + VISIBLE_STEPS).map((entry, index) => ({
        id: String(from + index), label: entry.step, status: entry.status === 'in_progress' ? 'running' : entry.status,
      })),
    };
  }
  if (!showTools) return { step };
  const tools = collectCurrentTurnTools(turn);
  const current = tools.findLast(item => item.status === 'running' && !item.background);
  return {
    step: current ? overlayToolLabel(current.title, isEn) : step,
    steps: tools.slice(-VISIBLE_STEPS).map((item, index) => ({
      id: String(index), label: overlayToolLabel(item.title, isEn).replace(/^正在/, ''), status: item.status ?? 'unknown',
    })),
  };
}

interface TrackedWork {
  notifyOnFinish: boolean;
  runnerId: string;
  hubSessionId: string;
  desktopSessionId: string;
  turnId: string;
  startedAtMs: number;
  state: string;
  title: string;
  deviceName: string;
  agent: string;
  activityAtMs: number;
  questionId?: string;
  progress: ReturnType<typeof currentProgress>;
}

export function syncAndroidWork(
  agentHub: WorkStore,
  tracked: Map<string, TrackedWork>,
  send: (update: string) => void,
  showTools = true,
  isEn = false,
  showAll = false,
): void {
  if (!agentHub.configured) {
    if (tracked.size) send(JSON.stringify({ reset: true }));
    tracked.clear();
    return;
  }
  if (agentHub.fromCache) return;
  const active = agentHub.activeSession;
  const missing = new Set(tracked.keys());
  for (const session of agentHub.sessions) {
    const { runnerId, hubSessionId, title } = session;
    const selected = runnerId === active?.runnerId && hubSessionId === active.hubSessionId;
    const key = `ah:${runnerId}::${hubSessionId}`;
    missing.delete(key);
    const previous = tracked.get(key);
    const matchingApprovals = agentHub.allPendingApprovals?.filter(item => item.runnerId === runnerId && item.hubSessionId === hubSessionId &&
      item.hostGeneration && item.hostGeneration === session.hostGeneration && item.turnId && item.turnId === session.currentTurnId) ?? [];
    const hasPendingApproval = matchingApprovals.length > 0;
    const actionableApproval = matchingApprovals.find(item => item.decision?.status !== 'pending');
    const matchingQuestions = agentHub.allPendingQuestions?.filter(item => item.runnerId === runnerId && item.hubSessionId === hubSessionId &&
      item.hostGeneration && item.hostGeneration === session.hostGeneration && item.turnId && item.turnId === session.currentTurnId) ?? [];
    const hasPendingQuestion = matchingQuestions.length > 0;
    if (!selected && !previous && !hasPendingApproval && !hasPendingQuestion && !showAll) continue;
    const approval = actionableApproval ? {
      id: actionableApproval.approvalId, turnId: actionableApproval.turnId, generation: actionableApproval.hostGeneration,
      tool: actionableApproval.toolName, reason: actionableApproval.description, target: actionableApproval.commandPreview || actionableApproval.path,
      risk: actionableApproval.riskLevel, canApprove: actionableApproval.canApprove !== false, canDecline: actionableApproval.canDecline !== false,
    } : undefined;
    const state = hasPendingApproval && session.online
      ? 'waiting'
      : hasPendingQuestion && session.online
        ? 'waiting_input'
        : remoteWorkState(session);
    const questionId = state === 'waiting_input' && matchingQuestions.length === 1 ? (matchingQuestions[0]?.questionId ?? '') : '';
    const live = state === 'running' || state === 'waiting' || state === 'waiting_input';
    const desktopSessionId = (live ? session.desktopSessionId : previous?.desktopSessionId) ?? '';
    const turnId = desktopSessionId ? '' : session.currentTurnId || previous?.turnId || '';
    if (!live && (state === 'idle' || isTerminalExecutionState(state))) {
      resolveAnchoredRemoteTurnStart(key, turnId, false, session.lastActivityAtMs);
      if (previous) send(JSON.stringify({ runnerId, hubSessionId, turnId, state }));
      tracked.delete(key);
      continue;
    }
    if (!previous && !live) continue;
    const start = !previous || Boolean(live && ((turnId && previous.turnId && turnId !== previous.turnId) ||
      (desktopSessionId && previous.turnId)));
    const startedAtMs = start
      ? resolveAnchoredRemoteTurnStart(key, turnId, true, session.lastActivityAtMs)!
      : previous.startedAtMs;
    const deviceName = agentHub.runners.find(runner => runner.id === runnerId)?.deviceName ?? previous?.deviceName ?? '';
    const agent = session.agent && session.agent !== 'unknown' && session.agent !== 'agent' ? getAgentBrandMeta(session.agent).label : '';
    const activityAtMs = session.lastActivityAtMs ?? 0;
    const keepProgress = previous && !start && showTools && activityAtMs <= previous.activityAtMs;
    const progress = selected && live ? currentProgress(agentHub, turnId, showTools, isEn)
      : keepProgress ? previous.progress : {};
    const notifyOnFinish = selected || hasPendingApproval || hasPendingQuestion || (!start && previous?.notifyOnFinish === true);
    const retry = selected ? agentHub.activeRetry : peekRemoteSession(session)?.retries?.get(turnId);
    const sessionInfo = { runnerId, hubSessionId, desktopSessionId, turnId, startedAtMs, state, title, deviceName, agent,
      activityAtMs, approval, ...(questionId ? { questionId } : {}), notifyOnFinish, reconnecting: retry?.sinceMs !== undefined, pausedMs: retry?.pausedMs ?? 0 };
    const update = { ...sessionInfo, progress };
    if (previous && JSON.stringify(previous) === JSON.stringify(update)) continue;
    tracked.set(key, update);
    send(JSON.stringify({ ...sessionInfo, ...progress, start }));
  }
  for (const key of missing) {
    const { runnerId, hubSessionId, turnId } = tracked.get(key)!;
    resolveAnchoredRemoteTurnStart(key, turnId, false, null);
    send(JSON.stringify({ runnerId, hubSessionId, turnId, state: 'stopped' }));
    tracked.delete(key);
  }
}

export function useAppNotifications(params: {
  store: OsmatProductStore;
  agentHub: AgentHubGlobalStore;
  locale: OsmatLocale;
  notifications: OsmatNotificationPrefs;
  showToolActivity: boolean;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onOpenLocalSession?: (sessionId: string) => void;
}): void {
  const { store, agentHub, locale, notifications, showToolActivity, onOpenRemoteSession, onOpenLocalSession } = params;
  const bridge = androidWorkBridge();
  const hasAndroidBridge = Boolean(bridge?.postAlertNotification || bridge?.setTaskAlerts);
  const hasNativeTaskAlerts = Boolean(bridge?.setTaskAlerts);
  const hasSyncRemoteWork = Boolean(bridge?.syncRemoteWork);
  const { localAlreadyHandled, agentHubRemoteAlreadyHandled } = useMemo(
    () =>
      resolveWebViewAlertOwnership({
        connectionMode: store.connectionMode,
        notifications,
        hasAndroidBridge,
        hasNativeTaskAlerts,
        hasSyncRemoteWork,
      }),
    [store.connectionMode, notifications.fcmEnabled, notifications.agentHubFcmEnabled, hasAndroidBridge, hasNativeTaskAlerts, hasSyncRemoteWork],
  );
  const localNotifPrefs = useMemo(
    () => resolveLocalNotificationPrefs(store.connectionMode, notifications),
    [store.connectionMode, notifications],
  );
  useDesktopActivityReporter(store.connectionMode);
  const trackedWork = useRef(new Map<string, TrackedWork>());
  useEffect(() => {
    androidWorkBridge()?.setTaskAlerts?.(notifications.enabled !== false, notifications.notifyReplies, notifications.notifyApprovals);
  }, [notifications.enabled, notifications.notifyReplies, notifications.notifyApprovals]);

  useEffect(() => {
    androidWorkBridge()?.setOverlayToolActivity?.(showToolActivity);
  }, [showToolActivity]);

  useEffect(() => {
    const bridge = androidWorkBridge();
    if (bridge?.syncRemoteWork) syncAndroidWork(agentHub, trackedWork.current, update => bridge.syncRemoteWork!(update),
      showToolActivity, locale === 'en', bridge.isWorkOverlayEnabled?.() === true);
  }, [agentHub.configured, agentHub.fromCache, agentHub.sessions, agentHub.activeSession, agentHub.activeItems,
    agentHub.activePlanSteps, agentHub.activeRetry, agentHub.runners, agentHub.allPendingApprovals, agentHub.allPendingQuestions, showToolActivity, locale]);

  // Local Pending Approval Notification
  const seenLocalApprovalsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const previouslySeen = seenLocalApprovalsRef.current;
    seenLocalApprovalsRef.current = new Set(store.pendingApprovals.map(approvalKey));
    if (!notifications.notifyApprovals) return;
    for (const approval of store.pendingApprovals) {
      if (previouslySeen.has(approvalKey(approval)) || approval.submitting) continue;
      void dispatchOsmatNotification(
        locale === 'en' ? `Approval Needed: ${approval.toolName}` : `等待确认：${approval.toolName}`,
        approval.detail || approval.title,
        localNotifPrefs,
        false,
        approval.sessionId && onOpenLocalSession ? () => onOpenLocalSession(approval.sessionId) : undefined,
        localAlreadyHandled,
        { type: 'approval', sessionId: approval.sessionId, approvalId: approval.approvalId || approval.id },
      );
    }
  }, [store.pendingApprovals, locale, notifications.notifyApprovals, localNotifPrefs, localAlreadyHandled, onOpenLocalSession]);

  // Global AgentHub Remote Approval OS Notifications
  const seenRemoteApprovalsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const activeIds = new Set(agentHub.allPendingApprovals.map(approvalKey));
    for (const id of Array.from(seenRemoteApprovalsRef.current)) {
      if (!activeIds.has(id)) seenRemoteApprovalsRef.current.delete(id);
    }
    if (!notifications.notifyApprovals) return;
    for (const app of agentHub.allPendingApprovals) {
      const key = approvalKey(app);
      if (seenRemoteApprovalsRef.current.has(key) || app.decision?.status === 'pending') continue;
      seenRemoteApprovalsRef.current.add(key);
      triggerTactileFeedback('warning');
      void dispatchOsmatNotification(
        locale === 'en'
          ? `Approval needed · ${app.toolName || 'Workstation'}`
          : `需要确认 · ${app.toolName || '工作站操作'}`,
        app.description || app.commandPreview || app.sessionTitle || (locale === 'en' ? 'Open conversation' : '打开对话查看详情'),
        notifications.agentHubFcmEnabled ? { ...notifications, fcmEnabled: false } : notifications,
        false,
        () => onOpenRemoteSession(app.runnerId, app.hubSessionId),
        agentHubRemoteAlreadyHandled,
        {
          type: 'approval',
          sessionId: `ah:${app.runnerId}::${app.hubSessionId}`,
          approvalId: app.approvalId,
          runnerId: app.runnerId,
          hubSessionId: app.hubSessionId,
        },
      );
    }
  }, [agentHub.allPendingApprovals, onOpenRemoteSession, locale, notifications, agentHubRemoteAlreadyHandled]);

  // Global AgentHub Remote Question OS Notifications
  const seenRemoteQuestionsRef = useRef<Set<string>>(new Set());
  const agentHubFcmHandled = hasAndroidBridge && Boolean(notifications.agentHubFcmEnabled);
  useEffect(() => {
    const activeIds = new Set(agentHub.allPendingQuestions.map((q) => questionKey(q.runnerId, q)));
    for (const id of Array.from(seenRemoteQuestionsRef.current)) {
      if (!activeIds.has(id)) seenRemoteQuestionsRef.current.delete(id);
    }
    if (!notifications.notifyApprovals) return;
    const scopeCounts = new Map<string, number>();
    const questionScope = (q: AgentHubGlobalStore['allPendingQuestions'][number]) =>
      `${q.runnerId}::${q.hubSessionId}::${q.hostGeneration ?? ''}::${q.turnId ?? ''}`;
    for (const q of agentHub.allPendingQuestions) {
      const scope = questionScope(q);
      scopeCounts.set(scope, (scopeCounts.get(scope) ?? 0) + 1);
    }
    for (const q of agentHub.allPendingQuestions) {
      const key = questionKey(q.runnerId, q);
      if (seenRemoteQuestionsRef.current.has(key)) continue;
      seenRemoteQuestionsRef.current.add(key);
      triggerTactileFeedback('warning');
      const multiQuestionTurn = (scopeCounts.get(questionScope(q)) ?? 0) > 1;
      const questionAlreadyHandled =
        agentHubFcmHandled || (agentHubRemoteAlreadyHandled && !multiQuestionTurn && Boolean(q.questionId?.trim()));
      void dispatchOsmatNotification(
        locale === 'en'
          ? `Question · ${q.header || q.sessionTitle || 'Workstation'}`
          : `等待回答 · ${q.header || q.sessionTitle || '工作站'}`,
        q.prompt || q.sessionTitle || (locale === 'en' ? 'Open conversation to answer' : '打开对话回复提问'),
        notifications.agentHubFcmEnabled ? { ...notifications, fcmEnabled: false } : notifications,
        false,
        () => onOpenRemoteSession(q.runnerId, q.hubSessionId),
        questionAlreadyHandled,
        {
          type: 'approval',
          sessionId: `ah:${q.runnerId}::${q.hubSessionId}`,
          runnerId: q.runnerId,
          hubSessionId: q.hubSessionId,
          questionId: q.questionId,
        },
      );
    }
  }, [agentHub.allPendingQuestions, onOpenRemoteSession, locale, notifications, agentHubFcmHandled, agentHubRemoteAlreadyHandled]);

  // Reply Completion Notification
  const prevRunRef = useRef<{ runId: string; sessionId: string } | null>(null);
  useEffect(() => {
    const curRun = store.streamingRun;
    const prevRun = prevRunRef.current;
    if (prevRun && curRun === null) {
      if (!store.lastRunAborted && notifications.notifyReplies) {
        const finishedSession = store.sessions.find((s) => s.sessionId === prevRun.sessionId);
        if (finishedSession) {
          const title = finishedSession.title || (locale === 'en' ? 'Reply Ready' : '回复已完成');
          const targetSessionId = prevRun.sessionId;
          void dispatchOsmatNotification(
            `Osmat · ${title}`,
            locale === 'en' ? 'Your task reply has finished.' : '智能体已完成本轮任务回复。',
            localNotifPrefs,
            false,
            onOpenLocalSession ? () => onOpenLocalSession(targetSessionId) : undefined,
            localAlreadyHandled,
            { type: 'reply', sessionId: targetSessionId },
          );
        }
      }
      prevRunRef.current = null;
      return;
    }
    if (curRun) {
      prevRunRef.current = { runId: curRun.runId, sessionId: curRun.sessionId };
    }
  }, [store.streamingRun, store.lastRunAborted, store.sessions, localAlreadyHandled, locale, notifications.notifyReplies, localNotifPrefs, onOpenLocalSession]);
}

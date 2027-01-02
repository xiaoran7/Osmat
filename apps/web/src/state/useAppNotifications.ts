/**
 * Osmat v2.6.3 — App-Level Notification & Desktop Alert Side-Effect Hook (`useAppNotifications.ts`).
 * Dispatches approval & reply completion alerts for local sessions and AgentHub workstations.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { OsmatLocale } from '../i18n/messages';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteFold';
import { getAgentBrandMeta, isLiveWaitingExecutionState, isRemoteSessionRunning, isTerminalExecutionState } from '../lib/agenthubSessionTree';
import { collectCurrentTurnTools, extractLivePlanSteps, overlayToolLabel, resolveAnchoredRemoteTurnStart } from '../lib/liveTurnProgress';
import { ensureDesktopAudioGestureUnlock } from './desktopAlertSound';
import { androidWorkBridge, hasAndroidNotificationBridge } from './notificationsBridge';
import { questionAttemptKey } from './agentHubInterventions';
import { peekRemoteSession } from './agentHubPreload';
import {
  buildServerHubFcmSyncKey,
  getServerHubFcmReadyKey,
  subscribeServerHubFcmReadiness,
} from './androidPushSync';
import { getActiveConnectionInfo } from './productApiClient';
import { readAndroidFcmBridgeStatus, sendFcmPushNotification } from './productConfigActions';
import { approvalKey } from './useVisibleApprovals';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { jumpToUrgentIntervention } from '../utils/interventionFocus';
import type { OsmatNotificationPrefs } from './uiPreferences';
import { dispatchOsmatNotification } from './uiPreferences';
import type { AgentHubGlobalStore } from './useAgentHubStore';
import { useDesktopActivityReporter } from './useDesktopActivityReporter';
import { useDesktopTaskbarStatus } from './useDesktopTaskbarStatus';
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
  nativeRemoteSessionCovered?: boolean;
  serverHubFcmReady?: boolean;
}): WebViewAlertOwnership {
  const {
    connectionMode,
    notifications,
    hasAndroidBridge,
    hasNativeTaskAlerts = hasAndroidBridge,
    hasSyncRemoteWork = false,
    nativeRemoteSessionCovered = false,
    serverHubFcmReady = false,
  } = params;
  const standaloneNative = connectionMode === 'android-standalone' && hasNativeTaskAlerts;
  const serverHubFcm = connectionMode === 'server-hub' && hasAndroidBridge && serverHubFcmReady === true;
  const nativeRemoteHandled = hasSyncRemoteWork && nativeRemoteSessionCovered;
  return {
    localAlreadyHandled: standaloneNative || serverHubFcm,
    agentHubRemoteAlreadyHandled:
      nativeRemoteHandled || (hasAndroidBridge && Boolean(notifications.agentHubFcmEnabled)),
  };
}

function isRemoteFinishNotificationState(state: string): boolean {
  return state === 'failed' || state === 'error' || state === 'idle' || state === 'completed' || state === 'done';
}

function evaluateServerHubFcmReady(params: {
  connectionMode: ConnectionRuntimeMode;
  serverFcmEnabled?: boolean;
  localFcmEnabled?: boolean;
  confirmedReadyKey: string;
}): boolean {
  if (params.connectionMode !== 'server-hub') return false;
  if (params.serverFcmEnabled === false || params.localFcmEnabled === false) return false;
  const androidFcm = readAndroidFcmBridgeStatus();
  if (!androidFcm?.configured || !androidFcm.hasToken || !androidFcm.token) return false;
  const conn = getActiveConnectionInfo();
  if (conn.mode !== 'server-hub') return false;
  return params.confirmedReadyKey === buildServerHubFcmSyncKey(conn.hubOrigin, androidFcm.token);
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
  finishedWithNativeNotify?: Set<string>,
): void {
  if (!agentHub.configured) {
    if (tracked.size) send(JSON.stringify({ reset: true }));
    tracked.clear();
    finishedWithNativeNotify?.clear();
    return;
  }
  if (agentHub.fromCache) return;
  finishedWithNativeNotify?.clear();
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
      if (previous) {
        if (previous.notifyOnFinish && isRemoteFinishNotificationState(state)) {
          finishedWithNativeNotify?.add(key);
        }
        send(JSON.stringify({ runnerId, hubSessionId, turnId, state }));
      }
      tracked.delete(key);
      continue;
    }
    if (previous && session.online && session.controlConnected === false && session.desktopActive !== true &&
      !session.currentTurnId && state === 'unknown' && session.executionState.trim().toLowerCase() !== 'releasing_control') {
      resolveAnchoredRemoteTurnStart(key, turnId, false, session.lastActivityAtMs);
      send(JSON.stringify({ runnerId, hubSessionId, turnId, state: 'stopped' }));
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
  const confirmedHubFcmReadyKey = useSyncExternalStore(
    subscribeServerHubFcmReadiness,
    getServerHubFcmReadyKey,
    getServerHubFcmReadyKey,
  );
  const serverHubFcmReady = evaluateServerHubFcmReady({
    connectionMode: store.connectionMode,
    serverFcmEnabled: store.settings?.fcmEnabled,
    localFcmEnabled: notifications.fcmEnabled,
    confirmedReadyKey: confirmedHubFcmReadyKey,
  });
  const { localAlreadyHandled } = useMemo(
    () =>
      resolveWebViewAlertOwnership({
        connectionMode: store.connectionMode,
        notifications,
        hasAndroidBridge,
        hasNativeTaskAlerts,
        hasSyncRemoteWork,
        serverHubFcmReady,
      }),
    [store.connectionMode, notifications.agentHubFcmEnabled, hasAndroidBridge, hasNativeTaskAlerts, hasSyncRemoteWork, serverHubFcmReady],
  );
  const isRemoteSessionAlreadyHandled = (nativeRemoteSessionCovered: boolean): boolean =>
    resolveWebViewAlertOwnership({
      connectionMode: store.connectionMode,
      notifications,
      hasAndroidBridge,
      hasNativeTaskAlerts,
      hasSyncRemoteWork,
      nativeRemoteSessionCovered,
      serverHubFcmReady,
    }).agentHubRemoteAlreadyHandled;
  const localNotifPrefs = useMemo(
    () => resolveLocalNotificationPrefs(store.connectionMode, notifications),
    [store.connectionMode, notifications],
  );
  useDesktopActivityReporter(store.connectionMode);
  useDesktopTaskbarStatus({ store, agentHub });
  useEffect(() => {
    if (!hasAndroidNotificationBridge()) {
      ensureDesktopAudioGestureUnlock();
    }
  }, []);
  const trackedWork = useRef(new Map<string, TrackedWork>());
  const finishedWithNativeNotifyRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const bridge = androidWorkBridge();
    bridge?.setTaskAlerts?.(notifications.enabled !== false, notifications.notifyReplies, notifications.notifyApprovals);
    bridge?.setTaskErrorAlerts?.(notifications.notifyErrors !== false);
  }, [notifications.enabled, notifications.notifyReplies, notifications.notifyApprovals, notifications.notifyErrors]);

  useEffect(() => {
    androidWorkBridge()?.setOverlayToolActivity?.(showToolActivity);
  }, [showToolActivity]);

  useEffect(() => {
    const bridge = androidWorkBridge();
    if (bridge?.syncRemoteWork) {
      syncAndroidWork(
        agentHub,
        trackedWork.current,
        update => bridge.syncRemoteWork!(update),
        showToolActivity,
        locale === 'en',
        bridge.isWorkOverlayEnabled?.() === true,
        finishedWithNativeNotifyRef.current,
      );
    }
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
        approval.sessionId && onOpenLocalSession
          ? () =>
              jumpToUrgentIntervention(
                { kind: 'native-approval', item: approval },
                { openLocalSession: (sid) => { if (sid) onOpenLocalSession(sid); } },
              )
          : undefined,
        localAlreadyHandled,
        { type: 'approval', sessionId: approval.sessionId, approvalId: approval.approvalId || approval.id },
      );
    }
  }, [store.pendingApprovals, locale, notifications.notifyApprovals, localNotifPrefs, localAlreadyHandled, onOpenLocalSession]);

  // Global AgentHub Remote Approval OS Notifications
  const seenRemoteApprovalsRef = useRef<Set<string>>(new Set());
  const relayedServerHubApprovalsRef = useRef<Map<string, { sessionId: string; approvalId: string; turnId?: string }>>(new Map());
  useEffect(() => {
    const activeIds = new Set(agentHub.allPendingApprovals.map(approvalKey));
    for (const id of Array.from(seenRemoteApprovalsRef.current)) {
      if (!activeIds.has(id)) seenRemoteApprovalsRef.current.delete(id);
    }
    const canRelayServerHubApprovalFcm =
      store.connectionMode === 'server-hub' &&
      notifications.fcmEnabled !== false &&
      !notifications.agentHubFcmEnabled &&
      !hasAndroidBridge;
    for (const [id, relayed] of Array.from(relayedServerHubApprovalsRef.current.entries())) {
      if (!activeIds.has(id)) {
        relayedServerHubApprovalsRef.current.delete(id);
        if (canRelayServerHubApprovalFcm) {
          void sendFcmPushNotification({
            type: 'cancel_approval',
            sessionId: relayed.sessionId,
            approvalId: relayed.approvalId,
            ...(relayed.turnId ? { turnId: relayed.turnId } : {}),
            suppressWhenPcActive: false,
          });
        }
      }
    }
    if (!notifications.notifyApprovals) return;
    for (const app of agentHub.allPendingApprovals) {
      const key = approvalKey(app);
      if (seenRemoteApprovalsRef.current.has(key) || app.decision?.status === 'pending') continue;
      seenRemoteApprovalsRef.current.add(key);
      triggerTactileFeedback('warning');
      const sessionKey = `ah:${app.runnerId}::${app.hubSessionId}`;
      const cleanApprovalId = app.approvalId?.trim() || '';
      const cleanTurnId = app.turnId?.trim() || '';
      const approvalAlreadyHandled = isRemoteSessionAlreadyHandled(
        trackedWork.current.get(sessionKey)?.notifyOnFinish === true,
      );
      if (canRelayServerHubApprovalFcm && notifications.enabled !== false && cleanApprovalId) {
        relayedServerHubApprovalsRef.current.set(key, {
          sessionId: sessionKey,
          approvalId: cleanApprovalId,
          ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
        });
      }
      void dispatchOsmatNotification(
        locale === 'en'
          ? `Approval needed · ${app.toolName || 'Workstation'}`
          : `需要确认 · ${app.toolName || '工作站操作'}`,
        app.description || app.commandPreview || app.sessionTitle || (locale === 'en' ? 'Open conversation' : '打开对话查看详情'),
        notifications.agentHubFcmEnabled ? { ...notifications, fcmEnabled: false } : notifications,
        false,
        () => jumpToUrgentIntervention({ kind: 'approval', item: app }, { openRemoteSession: onOpenRemoteSession }),
        approvalAlreadyHandled,
        {
          type: 'approval',
          sessionId: sessionKey,
          approvalId: app.approvalId,
          runnerId: app.runnerId,
          hubSessionId: app.hubSessionId,
          ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
        },
      );
    }
  }, [agentHub.allPendingApprovals, onOpenRemoteSession, locale, notifications, store.connectionMode, hasAndroidBridge, hasNativeTaskAlerts, hasSyncRemoteWork, serverHubFcmReady]);

  // Global AgentHub Remote Question OS Notifications
  const seenRemoteQuestionsRef = useRef<Set<string>>(new Set());
  const relayedServerHubQuestionsRef = useRef<Map<string, { sessionId: string; questionId: string; turnId?: string }>>(new Map());
  useEffect(() => {
    const activeIds = new Set(agentHub.allPendingQuestions.map((q) => questionAttemptKey(q.runnerId, q)));
    for (const id of Array.from(seenRemoteQuestionsRef.current)) {
      if (!activeIds.has(id)) seenRemoteQuestionsRef.current.delete(id);
    }
    const canRelayServerHubQuestionFcm =
      store.connectionMode === 'server-hub' &&
      notifications.fcmEnabled !== false &&
      !notifications.agentHubFcmEnabled &&
      !hasAndroidBridge;
    for (const [id, relayed] of Array.from(relayedServerHubQuestionsRef.current.entries())) {
      if (!activeIds.has(id)) {
        relayedServerHubQuestionsRef.current.delete(id);
        if (canRelayServerHubQuestionFcm) {
          void sendFcmPushNotification({
            type: 'cancel_question',
            sessionId: relayed.sessionId,
            questionId: relayed.questionId,
            ...(relayed.turnId ? { turnId: relayed.turnId } : {}),
            suppressWhenPcActive: false,
          });
        }
      }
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
      const key = questionAttemptKey(q.runnerId, q);
      if (seenRemoteQuestionsRef.current.has(key) || q.answerState?.status === 'pending') continue;
      seenRemoteQuestionsRef.current.add(key);
      triggerTactileFeedback('warning');
      const multiQuestionTurn = (scopeCounts.get(questionScope(q)) ?? 0) > 1;
      const sessionKey = `ah:${q.runnerId}::${q.hubSessionId}`;
      const cleanQuestionId = q.questionId?.trim() || '';
      const cleanTurnId = q.turnId?.trim() || '';
      const questionAlreadyHandled = isRemoteSessionAlreadyHandled(
        trackedWork.current.get(sessionKey)?.notifyOnFinish === true &&
          !multiQuestionTurn &&
          Boolean(cleanQuestionId),
      );
      if (canRelayServerHubQuestionFcm && notifications.enabled !== false && cleanQuestionId) {
        relayedServerHubQuestionsRef.current.set(key, {
          sessionId: sessionKey,
          questionId: cleanQuestionId,
          ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
        });
      }
      void dispatchOsmatNotification(
        locale === 'en'
          ? `Question · ${q.header || q.sessionTitle || 'Workstation'}`
          : `等待回答 · ${q.header || q.sessionTitle || '工作站'}`,
        q.prompt || q.sessionTitle || (locale === 'en' ? 'Open conversation to answer' : '打开对话回复提问'),
        notifications.agentHubFcmEnabled ? { ...notifications, fcmEnabled: false } : notifications,
        false,
        () => jumpToUrgentIntervention({ kind: 'question', item: q }, { openRemoteSession: onOpenRemoteSession }),
        questionAlreadyHandled,
        {
          type: 'question',
          sessionId: sessionKey,
          runnerId: q.runnerId,
          hubSessionId: q.hubSessionId,
          questionId: q.questionId,
          ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
        },
      );
    }
  }, [agentHub.allPendingQuestions, onOpenRemoteSession, locale, notifications, store.connectionMode, hasAndroidBridge, hasNativeTaskAlerts, hasSyncRemoteWork, serverHubFcmReady]);

  // Reply Completion & Local Run Error Notification
  const prevRunRef = useRef<{ runId: string; sessionId: string } | null>(null);
  useEffect(() => {
    const curRun = store.streamingRun;
    const prevRun = prevRunRef.current;
    if (prevRun && curRun === null) {
      if (!store.lastRunAborted && store.lastRunOutcome !== 'detached' && store.lastRunOutcome !== 'aborted') {
        const finishedSession = store.sessions.find((s) => s.sessionId === prevRun.sessionId);
        if (finishedSession) {
          const targetSessionId = prevRun.sessionId;
          const openLocal = onOpenLocalSession ? () => onOpenLocalSession(targetSessionId) : undefined;
          const expectedId = `${prevRun.runId}_assistant`;
          const exactEntry = finishedSession.entries?.find((entry) => entry.id === expectedId);
          const runErrorEntry = exactEntry
            ? (exactEntry.isError === true ? exactEntry : undefined)
            : (() => {
                const last = finishedSession.entries?.at(-1);
                return last?.kind === 'assistant' && last.isError === true ? last : undefined;
              })();
          if (runErrorEntry) {
            if (notifications.notifyErrors !== false) {
              const title = finishedSession.title || (locale === 'en' ? 'Run Failed' : '任务执行失败');
              void dispatchOsmatNotification(
                locale === 'en' ? `Osmat · Error: ${title}` : `Osmat · 执行失败：${title}`,
                locale === 'en' ? 'The run ended with an error.' : '本轮任务执行出错，请查看详情。',
                localNotifPrefs,
                false,
                openLocal,
                localAlreadyHandled,
                { type: 'error', sessionId: targetSessionId },
              );
            }
          } else if (notifications.notifyReplies && (store.lastRunOutcome === undefined || store.lastRunOutcome === 'completed')) {
            const title = finishedSession.title || (locale === 'en' ? 'Reply Ready' : '回复已完成');
            void dispatchOsmatNotification(
              `Osmat · ${title}`,
              locale === 'en' ? 'Your task reply has finished.' : '智能体已完成本轮任务回复。',
              localNotifPrefs,
              false,
              openLocal,
              localAlreadyHandled,
              { type: 'reply', sessionId: targetSessionId },
            );
          }
        }
      }
      prevRunRef.current = null;
      return;
    }
    if (curRun) {
      prevRunRef.current = { runId: curRun.runId, sessionId: curRun.sessionId };
    }
  }, [store.streamingRun, store.lastRunAborted, store.lastRunOutcome, store.sessions, localAlreadyHandled, locale, notifications.notifyReplies, notifications.notifyErrors, localNotifPrefs, onOpenLocalSession]);

  // Global AgentHub Remote Session Error & Completion OS Notifications
  const liveRemoteSessionsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!agentHub.configured) {
      liveRemoteSessionsRef.current.clear();
      return;
    }
    if (agentHub.fromCache) return;
    const prevLive = liveRemoteSessionsRef.current;
    const nextLive = new Set<string>();
    const remotePrefs = notifications.agentHubFcmEnabled ? { ...notifications, fcmEnabled: false } : notifications;
    for (const session of agentHub.sessions) {
      const key = `ah:${session.runnerId}::${session.hubSessionId}`;
      const state = (session.executionState ?? '').trim().toLowerCase();
      const isLive = isRemoteSessionRunning(session) || isLiveWaitingExecutionState(state);
      if (isLive) {
        nextLive.add(key);
        continue;
      }
      if (!prevLive.has(key)) continue;
      const nativeCovered =
        trackedWork.current.get(key)?.notifyOnFinish === true ||
        finishedWithNativeNotifyRef.current.has(key);
      const remoteSessionAlreadyHandled = isRemoteSessionAlreadyHandled(nativeCovered);
      if ((state === 'failed' || state === 'error') && notifications.notifyErrors !== false) {
        triggerTactileFeedback('warning');
        void dispatchOsmatNotification(
          locale === 'en'
            ? `Run Failed · ${session.title || 'Workstation'}`
            : `任务失败 · ${session.title || '工作站'}`,
          locale === 'en' ? 'Remote session ended with an error.' : '远端会话执行出错，点击查看详情。',
          remotePrefs,
          false,
          () => onOpenRemoteSession(session.runnerId, session.hubSessionId),
          remoteSessionAlreadyHandled,
          {
            type: 'error',
            sessionId: key,
            runnerId: session.runnerId,
            hubSessionId: session.hubSessionId,
          },
        );
      } else if (
        session.online !== false &&
        (state === 'idle' || state === 'completed' || state === 'done') &&
        notifications.notifyReplies
      ) {
        void dispatchOsmatNotification(
          locale === 'en'
            ? `Reply Ready · ${session.title || 'Workstation'}`
            : `回复已完成 · ${session.title || '工作站'}`,
          locale === 'en' ? 'Remote session reply has finished.' : '远端会话已完成本轮回复，点击查看详情。',
          remotePrefs,
          false,
          () => onOpenRemoteSession(session.runnerId, session.hubSessionId),
          remoteSessionAlreadyHandled,
          {
            type: 'reply',
            sessionId: key,
            runnerId: session.runnerId,
            hubSessionId: session.hubSessionId,
          },
        );
      }
    }
    liveRemoteSessionsRef.current = nextLive;
  }, [agentHub.configured, agentHub.fromCache, agentHub.sessions, locale, notifications, store.connectionMode, hasAndroidBridge, hasNativeTaskAlerts, hasSyncRemoteWork, serverHubFcmReady, onOpenRemoteSession]);
}

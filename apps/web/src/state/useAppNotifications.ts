/**
 * Osmat v2.6.3 — App-Level Notification & Desktop Alert Side-Effect Hook (`useAppNotifications.ts`).
 * Dispatches approval & reply completion alerts for local sessions and AgentHub workstations,
 * and bridges Tauri desktop alerts (`osmat-desktop-alert`) into the in-app toast queue.
 * Author: Tanner
 */
import { useEffect, useRef } from 'react';
import type { OsmatLocale } from '../i18n/messages';
import type { OsmatNotificationPrefs } from './uiPreferences';
import { dispatchOsmatNotification } from './uiPreferences';
import type { AgentHubGlobalStore } from './useAgentHubStore';
import type { OsmatProductStore } from '../types/product';

export function useAppNotifications(params: {
  store: OsmatProductStore;
  agentHub: AgentHubGlobalStore;
  locale: OsmatLocale;
  notifications: OsmatNotificationPrefs;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
}): void {
  const { store, agentHub, locale, notifications, onOpenRemoteSession } = params;
  const pushToastRef = useRef(store.pushToast);
  pushToastRef.current = store.pushToast;

  // Surface Tauri desktop alerts cleanly via in-app toast without browser permission blocks
  useEffect(() => {
    const onDesktopAlert = (evt: Event) => {
      const detail = (evt as CustomEvent<{ title?: string; body?: string }>).detail;
      const msg = [detail?.title, detail?.body].filter(Boolean).join(' · ');
      if (msg) pushToastRef.current(msg);
    };
    window.addEventListener('osmat-desktop-alert', onDesktopAlert);
    return () => window.removeEventListener('osmat-desktop-alert', onDesktopAlert);
  }, []);

  // Local Pending Approval Notification
  const prevApprovalIdRef = useRef<string | null>(null);
  useEffect(() => {
    const cur = store.pendingApproval;
    if (cur && cur.id !== prevApprovalIdRef.current && notifications.notifyApprovals) {
      void dispatchOsmatNotification(
        locale === 'en' ? `Approval Needed: ${cur.toolName}` : `等待确认：${cur.toolName}`,
        cur.detail || cur.title,
        notifications,
      );
    }
    prevApprovalIdRef.current = cur?.id ?? null;
  }, [store.pendingApproval, locale, notifications]);

  // Global AgentHub Remote Approval OS Notifications
  const seenRemoteApprovalsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const activeIds = new Set(agentHub.allPendingApprovals.map((a) => a.approvalId));
    for (const id of Array.from(seenRemoteApprovalsRef.current)) {
      if (!activeIds.has(id)) seenRemoteApprovalsRef.current.delete(id);
    }
    if (!notifications.notifyApprovals) return;
    for (const app of agentHub.allPendingApprovals) {
      if (seenRemoteApprovalsRef.current.has(app.approvalId)) continue;
      seenRemoteApprovalsRef.current.add(app.approvalId);
      void dispatchOsmatNotification(
        locale === 'en'
          ? `Workstation Approval: ${app.toolName || 'Remote Action'}`
          : `电脑工作站待审批：${app.toolName || '远端操作'}`,
        app.commandPreview || app.description || app.sessionTitle || app.runnerId,
        notifications,
        false,
        () => onOpenRemoteSession(app.runnerId, app.hubSessionId),
      );
    }
  }, [agentHub.allPendingApprovals, onOpenRemoteSession, locale, notifications]);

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
          void dispatchOsmatNotification(
            `Osmat · ${title}`,
            locale === 'en' ? 'Your task reply has finished.' : '智能体已完成本轮任务回复。',
            notifications,
          );
        }
      }
      prevRunRef.current = null;
      return;
    }
    if (curRun) {
      prevRunRef.current = { runId: curRun.runId, sessionId: curRun.sessionId };
    }
  }, [store.streamingRun, store.lastRunAborted, store.sessions, locale, notifications]);
}

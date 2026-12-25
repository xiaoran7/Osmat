/**
 * Desktop Tauri notification IPC & toast deep-link bridge (`tauriNotificationBridge.ts`).
 * Extracted from `tauriHostBridge.ts` to keep host bridge modules concise (< 800 lines).
 * Author: Tanner
 */
import { invokeTauriCommand, isTauriDesktopHost } from './tauriHostBridge';

export interface DesktopNotificationTarget {
  sessionId?: string;
  runnerId?: string;
  hubSessionId?: string;
  questionId?: string;
}

export const OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT = 'osmat-desktop-notification-click';

export function normalizeDesktopNotificationTarget(
  raw?: DesktopNotificationTarget | null,
): DesktopNotificationTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  const runnerId = typeof raw.runnerId === 'string' ? raw.runnerId.trim() : '';
  const hubSessionId = typeof raw.hubSessionId === 'string' ? raw.hubSessionId.trim() : '';
  const questionId = typeof raw.questionId === 'string' ? raw.questionId.trim() : '';
  const normalized: DesktopNotificationTarget = {};
  if (sessionId) normalized.sessionId = sessionId;
  if (runnerId) normalized.runnerId = runnerId;
  if (hubSessionId) normalized.hubSessionId = hubSessionId;
  if (questionId) normalized.questionId = questionId;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export async function notifyDesktopNative(
  title: string,
  body: string,
  target?: DesktopNotificationTarget,
): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  const cleanTarget = normalizeDesktopNotificationTarget(target);
  try {
    return Boolean(
      await invokeTauriCommand<boolean>('osmat_notify_desktop', {
        title,
        body,
        ...(cleanTarget ? { target: cleanTarget } : {}),
      }),
    );
  } catch {
    return false;
  }
}

export async function takePendingDesktopNotificationTarget(): Promise<DesktopNotificationTarget | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    const raw = await invokeTauriCommand<DesktopNotificationTarget | null>(
      'osmat_take_pending_notification_target',
    );
    return normalizeDesktopNotificationTarget(raw) ?? null;
  } catch {
    return null;
  }
}

export function subscribeDesktopNotificationClick(
  handler: (target: DesktopNotificationTarget) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined;
  }
  const onClick = (event: Event) => {
    const detail = (event as CustomEvent<DesktopNotificationTarget | null | undefined>).detail;
    const target = normalizeDesktopNotificationTarget(detail);
    if (!target) return;
    if (isTauriDesktopHost()) {
      void invokeTauriCommand('osmat_take_pending_notification_target').catch(() => undefined);
    }
    handler(target);
  };
  window.addEventListener(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT, onClick);
  return () => {
    window.removeEventListener(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT, onClick);
  };
}

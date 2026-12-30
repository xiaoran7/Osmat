/**
 * Desktop Tauri notification IPC & toast deep-link bridge (`tauriNotificationBridge.ts`).
 * Extracted from `tauriHostBridge.ts` to keep host bridge modules concise (< 800 lines).
 * Author: Tanner
 */
import { invokeTauriCommand, isTauriDesktopHost } from './tauriHostBridge';

export interface DesktopNotificationTarget {
  sessionId?: string;
  approvalId?: string;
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
  const approvalId = typeof raw.approvalId === 'string' ? raw.approvalId.trim() : '';
  const runnerId = typeof raw.runnerId === 'string' ? raw.runnerId.trim() : '';
  const hubSessionId = typeof raw.hubSessionId === 'string' ? raw.hubSessionId.trim() : '';
  const questionId = typeof raw.questionId === 'string' ? raw.questionId.trim() : '';
  const normalized: DesktopNotificationTarget = {};
  if (sessionId) normalized.sessionId = sessionId;
  if (approvalId) normalized.approvalId = approvalId;
  if (runnerId) normalized.runnerId = runnerId;
  if (hubSessionId) normalized.hubSessionId = hubSessionId;
  if (questionId) normalized.questionId = questionId;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export interface DesktopTaskbarStatusPayload {
  busy: boolean;
  waitingCount: number;
  unreadErrorCount: number;
  attentionSeq: number;
}

export async function syncDesktopTaskbarStatus(
  payload: DesktopTaskbarStatusPayload,
): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  const normalizeCount = (value: number): number =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  try {
    return Boolean(
      await invokeTauriCommand<boolean>('osmat_set_taskbar_status', {
        status: {
          busy: Boolean(payload.busy),
          waitingCount: normalizeCount(payload.waitingCount),
          unreadErrorCount: normalizeCount(payload.unreadErrorCount),
          attentionSeq: normalizeCount(payload.attentionSeq),
        },
      }),
    );
  } catch {
    return false;
  }
}

export async function notifyDesktopNative(
  title: string,
  body: string,
  target?: DesktopNotificationTarget,
  silent?: boolean,
): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  const cleanTarget = normalizeDesktopNotificationTarget(target);
  try {
    return Boolean(
      await invokeTauriCommand<boolean>('osmat_notify_desktop', {
        title,
        body,
        ...(cleanTarget ? { target: cleanTarget } : {}),
        ...(silent === true ? { silent: true } : {}),
      }),
    );
  } catch {
    return false;
  }
}

let startupDrainEpoch = 0;
let startupDrainInFlight: Promise<DesktopNotificationTarget | null> | null = null;
let cachedStartupTarget: DesktopNotificationTarget | null = null;

export function clearPendingDesktopNotificationTargetCache(): void {
  startupDrainEpoch += 1;
  startupDrainInFlight = null;
  cachedStartupTarget = null;
}

export async function takePendingDesktopNotificationTarget(): Promise<DesktopNotificationTarget | null> {
  if (!isTauriDesktopHost()) return null;
  if (cachedStartupTarget !== null) return cachedStartupTarget;
  if (startupDrainInFlight !== null) return startupDrainInFlight;
  const epoch = startupDrainEpoch;
  const request = invokeTauriCommand<DesktopNotificationTarget | null>(
    'osmat_take_pending_notification_target',
  )
    .then((raw) => {
      const target = normalizeDesktopNotificationTarget(raw) ?? null;
      if (startupDrainEpoch !== epoch) return null;
      cachedStartupTarget = target;
      return target;
    })
    .catch(() => null)
    .finally(() => {
      if (startupDrainInFlight === request) {
        startupDrainInFlight = null;
      }
    });
  startupDrainInFlight = request;
  return request;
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
    clearPendingDesktopNotificationTargetCache();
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

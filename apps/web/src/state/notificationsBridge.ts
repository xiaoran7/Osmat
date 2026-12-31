/**
 * Osmat v2.6.3 — Platform-Aware Notification, Haptics & Remote Push Bridge (`notificationsBridge.ts`).
 * - Android (`OsmatAndroidBridge`): enforces OS runtime notification permission + native heads-up alerts + haptics.
 * - Windows/Desktop Tauri (`isTauriDesktopHost`): delegates notification delivery to the native host.
 * - Standard Web Browser: respects `window.Notification.permission` without Android-specific copy.
 * Author: Tanner
 */
import { isTauriDesktopHost, notifyDesktopNative } from '../utils/tauriHostBridge';
import { isWithinQuietHours, playDesktopAlertSound, type DesktopAlertSoundKind } from './desktopAlertSound';
import { validateNtfyServerUrl } from './notificationValidation';
import { sendFcmPushNotification } from './productConfigActions';

export interface OsmatNotificationDispatchPrefs {
  enabled?: boolean;
  notifyApprovals: boolean;
  notifyReplies: boolean;
  notifyErrors?: boolean;
  soundEnabled?: boolean;
  quietHoursEnabled?: boolean;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  inAppBanner: boolean;
  haptics: boolean;
  fcmEnabled: boolean;
  agentHubFcmEnabled?: boolean;
  smartPcActiveMute?: boolean;
  ntfyEnabled: boolean;
  ntfyServer: string;
  ntfyTopic: string;
  ntfyToken: string;
}

export const NTFY_FETCH_TIMEOUT_MS = 10_000;

export interface OsmatNotificationMetadata {
  type?: 'reply' | 'approval' | 'cancel_approval' | 'question' | 'cancel_question' | 'error' | 'test' | 'alert';
  sessionId?: string;
  approvalId?: string;
  runnerId?: string;
  hubSessionId?: string;
  questionId?: string;
  turnId?: string;
  skipLocalAlerts?: boolean;
}

export type NotificationPermissionState = 'granted' | 'prompt' | 'blocked' | 'unsupported';
export type NotificationPermissionRequestResult = 'granted' | 'pending' | 'blocked' | 'unsupported';

interface NativeNotifyBridge {
  performHaptic?: (kind: string) => void;
  getNotificationPermissionState?: () => string;
  requestNotificationPermission?: () => boolean;
  openNotificationSettings?: () => boolean;
  setNativeAlertsEnabled?: (enabled: boolean) => boolean;
  postAlertNotification?: (title: string, body: string, sessionId?: string) => boolean;
  playAlertSound?: () => boolean;
  isIgnoringBatteryOptimizations?: () => boolean;
  requestIgnoreBatteryOptimizations?: () => boolean;
  openPowerWhitelistSettings?: () => boolean;
  openAutoStartSettings?: () => boolean;
  syncRemoteWork?: (update: string) => void;
  isWorkOverlayEnabled?: () => boolean;
  isRemoteWorkVisible?: (runnerId: string, hubSessionId: string) => boolean;
  isAppInForeground?: () => boolean;
  setTaskAlerts?: (enabled: boolean, replies: boolean, approvals: boolean) => void;
  setTaskErrorAlerts?: (errors: boolean) => void;
  setActiveSessionKey?: (key: string) => void;
  setFloatingSessionKey?: (key: string) => void;
  setOverlayToolActivity?: (enabled: boolean) => void;
}

export function androidWorkBridge(): NativeNotifyBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
}

let cachedHapticsEnabled = true;

export function setCachedHapticsEnabled(enabled: boolean): void {
  cachedHapticsEnabled = enabled;
}

export function getCachedHapticsEnabled(): boolean {
  return cachedHapticsEnabled;
}

export function hasAndroidNotificationBridge(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  return Boolean(bridge?.requestNotificationPermission || bridge?.openNotificationSettings);
}

export function readNotificationPermissionState(): NotificationPermissionState {
  if (typeof window === 'undefined') return 'unsupported';
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  if (bridge?.getNotificationPermissionState) {
    const raw = bridge.getNotificationPermissionState();
    if (raw === 'granted' || raw === 'prompt' || raw === 'blocked') return raw;
  }
  if (isTauriDesktopHost()) {
    return 'granted';
  }
  if (!('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'blocked';
  return 'prompt';
}

export function syncNativeAlertsEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
    bridge?.setNativeAlertsEnabled?.(enabled);
  } catch { /* ignore */ }
}

export function openSystemNotificationSettings(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  return Boolean(bridge?.openNotificationSettings?.());
}

export function readBatteryOptimizationIgnored(): boolean | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  if (!bridge?.isIgnoringBatteryOptimizations) return null;
  try {
    return Boolean(bridge.isIgnoringBatteryOptimizations());
  } catch {
    return null;
  }
}

export function requestIgnoreBatteryOptimizationsAction(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  try {
    return Boolean(bridge?.requestIgnoreBatteryOptimizations?.());
  } catch {
    return false;
  }
}

export function openBackgroundPowerSettingsAction(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  try {
    return Boolean(bridge?.openPowerWhitelistSettings?.());
  } catch {
    return false;
  }
}

export function openAutoStartSettingsAction(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  try {
    return Boolean(bridge?.openAutoStartSettings?.());
  } catch {
    return false;
  }
}

export async function requestNotificationPermissionAction(): Promise<NotificationPermissionRequestResult> {
  if (typeof window === 'undefined') return 'unsupported';
  const bridge = (window as unknown as { OsmatAndroidBridge?: NativeNotifyBridge }).OsmatAndroidBridge;
  if (bridge?.requestNotificationPermission) {
    return bridge.requestNotificationPermission() ? 'granted' : 'pending';
  }
  if (isTauriDesktopHost()) {
    return 'granted';
  }
  if (!('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'blocked';
  try {
    return (await Notification.requestPermission()) === 'granted' ? 'granted' : 'blocked';
  } catch {
    return 'blocked';
  }
}

export async function ensureNotificationPermission(): Promise<'granted' | 'denied' | 'unsupported'> {
  const res = await requestNotificationPermissionAction();
  if (res === 'granted') return 'granted';
  if (res === 'unsupported') return 'unsupported';
  return 'denied';
}

export async function dispatchOsmatNotification(
  title: string,
  body: string,
  notifPrefs: OsmatNotificationDispatchPrefs,
  forceEvenIfFocused = false,
  onClick?: () => void,
  nativeAlreadyHandlesAlert = false,
  meta?: OsmatNotificationMetadata,
): Promise<{ localShown: boolean; ntfySent: boolean; ntfyError?: string; fcmSent?: boolean; fcmError?: string }> {
  if (notifPrefs.enabled === false && !forceEvenIfFocused) {
    return { localShown: false, ntfySent: false };
  }
  let localShown = false;
  let ntfySent = false;
  let ntfyError: string | undefined;
  let fcmSent = false;
  let fcmError: string | undefined;
  const bridge = androidWorkBridge();
  const hasAndroidBridge = Boolean(bridge?.postAlertNotification);
  const inTauri = isTauriDesktopHost();

  const sessionId = meta?.sessionId?.trim() || undefined;
  const focused = bridge?.isAppInForeground?.() ?? (typeof document !== 'undefined' && !document.hidden && document.hasFocus());
  const metaType = meta?.type;
  const isCancelType = metaType === 'cancel_approval' || metaType === 'cancel_question';
  const suppressLocal = nativeAlreadyHandlesAlert || Boolean(meta?.skipLocalAlerts) || isCancelType;
  const shouldPlayChime = notifPrefs.soundEnabled !== false && !isWithinQuietHours(notifPrefs);
  const soundKind: DesktopAlertSoundKind =
    metaType === 'cancel_approval' || metaType === 'cancel_question'
      ? 'alert'
      : (metaType ?? 'alert');
  const webChimePlayed =
    !hasAndroidBridge &&
    !suppressLocal &&
    typeof window !== 'undefined' &&
    shouldPlayChime
      ? playDesktopAlertSound(soundKind, notifPrefs)
      : false;
  const osSilent = !shouldPlayChime || webChimePlayed;
  const delegateSessionAlertToAndroid = hasAndroidBridge && Boolean(sessionId);
  if (
    !suppressLocal &&
    typeof window !== 'undefined' &&
    (forceEvenIfFocused || !focused || delegateSessionAlertToAndroid)
  ) {
    if (bridge?.postAlertNotification) {
      if (sessionId) {
        try {
          localShown = Boolean(bridge.postAlertNotification(title, body, sessionId));
        } catch {
          if (focused && !forceEvenIfFocused) {
            bridge.playAlertSound?.();
          } else {
            localShown = Boolean(bridge.postAlertNotification(title, body));
          }
        }
      } else {
        localShown = Boolean(bridge.postAlertNotification(title, body));
      }
    } else if (inTauri) {
      localShown = await notifyDesktopNative(
        title,
        body,
        {
          sessionId: meta?.sessionId,
          approvalId: meta?.approvalId,
          runnerId: meta?.runnerId,
          hubSessionId: meta?.hubSessionId,
          questionId: meta?.questionId,
        },
        osSilent,
      );
    } else if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const notif = new Notification(title, {
          body,
          requireInteraction: false,
          silent: osSilent,
        });
        const autoCloseTimer = window.setTimeout(() => {
          try {
            notif.close();
          } catch { /* ignore */ }
        }, 5_000);
        notif.onclose = () => {
          window.clearTimeout(autoCloseTimer);
        };
        notif.onclick = () => {
          window.clearTimeout(autoCloseTimer);
          window.focus();
          onClick?.();
          notif.close();
        };
        localShown = true;
      } catch { /* ignore */ }
    }
  } else if (!suppressLocal && focused) {
    bridge?.playAlertSound?.();
  }

  if (notifPrefs.ntfyEnabled && notifPrefs.ntfyTopic.trim()) {
    const topic = notifPrefs.ntfyTopic.trim();
    const validated = validateNtfyServerUrl(notifPrefs.ntfyServer);
    if (!validated.ok) {
      ntfyError = 'Invalid ntfy server URL (http:// or https:// required)';
    } else {
      let server = validated.normalizedUrl;
      const encTopic = encodeURIComponent(topic);
      if (server.endsWith(`/${topic}`)) server = server.slice(0, -(topic.length + 1));
      else if (server.endsWith(`/${encTopic}`)) server = server.slice(0, -(encTopic.length + 1));
      let isSubpathServer = false;
      try {
        const parsed = new URL(server);
        isSubpathServer = parsed.pathname.replace(/\/+$/, '').length > 0;
      } catch { /* fallback to root JSON publish */ }
      const headers: Record<string, string> = {
        'Content-Type': isSubpathServer ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      };
      if (notifPrefs.ntfyToken.trim()) headers.Authorization = `Bearer ${notifPrefs.ntfyToken.trim()}`;
      const targetUrl = isSubpathServer
        ? `${server}/${encTopic}?title=${encodeURIComponent(title)}`
        : server;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
      let timedOut = false;
      const timeoutId = controller
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, NTFY_FETCH_TIMEOUT_MS)
        : undefined;
      try {
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers,
          body: isSubpathServer ? body : JSON.stringify({ topic, title, message: body }),
          ...(controller ? { signal: controller.signal } : {}),
        });
        ntfySent = res.ok;
        if (!res.ok) ntfyError = `HTTP ${res.status}`;
      } catch (err) {
        const isAbort = timedOut || (err as { name?: string } | null)?.name === 'AbortError';
        ntfyError = isAbort
          ? `Request timed out after ${Math.round(NTFY_FETCH_TIMEOUT_MS / 1000)}s`
          : (err instanceof Error ? err.message : 'Network error');
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
    }
  }

  if (notifPrefs.fcmEnabled !== false && (!hasAndroidBridge || forceEvenIfFocused)) {
    const fcmRes = await sendFcmPushNotification({
      title,
      body,
      type: meta?.type ?? 'alert',
      ...(meta?.sessionId?.trim() ? { sessionId: meta.sessionId.trim() } : {}),
      ...(meta?.approvalId?.trim() ? { approvalId: meta.approvalId.trim() } : {}),
      ...(meta?.questionId?.trim() ? { questionId: meta.questionId.trim() } : {}),
      ...(meta?.turnId?.trim() ? { turnId: meta.turnId.trim() } : {}),
      suppressWhenPcActive: !isCancelType && !forceEvenIfFocused && notifPrefs.smartPcActiveMute !== false,
    });
    fcmSent = fcmRes.ok && fcmRes.sent > 0;
    if (
      !fcmSent &&
      fcmRes.error &&
      fcmRes.error !== 'LOCAL_HUB_OFFLINE' &&
      fcmRes.error !== 'NO_REGISTERED_DEVICES' &&
      fcmRes.error !== 'FCM_NOT_CONFIGURED'
    ) {
      fcmError = fcmRes.error;
    }
  }

  return {
    localShown,
    ntfySent,
    ...(ntfyError ? { ntfyError } : {}),
    ...(fcmSent ? { fcmSent } : {}),
    ...(fcmError ? { fcmError } : {}),
  };
}

export function isAppInBackground(): boolean {
  return (typeof document !== 'undefined' && document.hidden) || androidWorkBridge()?.isAppInForeground?.() === false;
}

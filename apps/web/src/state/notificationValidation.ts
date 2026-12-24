/**
 * Pure ntfy URL validation, notification channel badge state, and host-aware copy helpers.
 * Extracted from `SettingsNotificationsPanel.tsx` to keep panel modules concise (<= 800 lines).
 * Author: Tanner
 */

export const DEFAULT_NTFY_SERVER = 'https://ntfy.sh';

export type NtfyUrlValidationResult =
  | { ok: true; normalizedUrl: string }
  | { ok: false; error: 'INVALID_NTFY_URL' | 'INVALID_NTFY_URL_SCHEME' };

export function validateNtfyServerUrl(raw: string): NtfyUrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, normalizedUrl: DEFAULT_NTFY_SERVER };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'INVALID_NTFY_URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'INVALID_NTFY_URL_SCHEME' };
  }
  return { ok: true, normalizedUrl: trimmed.replace(/\/+$/, '') };
}

export function resolveNtfyInvalidUrlToast(isEn: boolean): string {
  return isEn
    ? 'Invalid ntfy server URL — use http:// or https://'
    : '推送服务地址无效，请使用 http:// 或 https:// 开头的网址';
}

export function resolveNtfySaveToast(opts: {
  cleanTopic: string;
  nextEnabled: boolean;
  isEn: boolean;
}): string {
  if (!opts.cleanTopic) {
    return opts.isEn ? 'Cleared ntfy topic' : '已清除 ntfy 推送配置';
  }
  if (opts.nextEnabled) {
    return opts.isEn ? 'Push notification settings saved & enabled' : '已保存并开启 ntfy 远程推送';
  }
  return opts.isEn
    ? 'ntfy settings saved (push remains off)'
    : '已保存 ntfy 配置（推送仍处于关闭状态）';
}

export function resolveTestAlertFallbackToast(opts: {
  inTauriDesktop: boolean;
  showMobileOnly: boolean;
  isEn: boolean;
}): string {
  if (opts.inTauriDesktop) {
    return opts.isEn
      ? 'Desktop alert could not be shown — check OS notification settings'
      : '桌面提醒未能弹出，请检查系统通知设置';
  }
  if (opts.showMobileOnly) {
    return opts.isEn
      ? 'Allow system notifications for Osmat in Android settings first'
      : '请先在手机系统设置中允许 Osmat 发送通知';
  }
  return opts.isEn ? 'Allow browser notifications first' : '请先在浏览器权限中允许通知';
}

export interface NotificationChannelStatus {
  masterEnabled: boolean;
  ntfyConfigured: boolean;
  ntfyActive: boolean;
  fcmConfigured: boolean;
  fcmActive: boolean;
}

export function resolveNotificationChannelStatus(
  notif: {
    enabled?: boolean;
    ntfyEnabled: boolean;
    ntfyTopic: string;
    fcmEnabled: boolean;
  },
  serverSettings?: {
    notificationsEnabled?: boolean;
    fcmEnabled?: boolean;
  },
  isServerHub = false,
): NotificationChannelStatus {
  const masterEnabled = isServerHub
    ? notif.enabled !== false && serverSettings?.notificationsEnabled !== false
    : notif.enabled !== false;
  const ntfyConfigured = Boolean(notif.ntfyEnabled && notif.ntfyTopic.trim());
  const fcmConfigured = isServerHub && typeof serverSettings?.fcmEnabled === 'boolean'
    ? serverSettings.fcmEnabled
    : notif.fcmEnabled !== false;
  return {
    masterEnabled,
    ntfyConfigured,
    ntfyActive: masterEnabled && ntfyConfigured,
    fcmConfigured,
    fcmActive: masterEnabled && fcmConfigured,
  };
}

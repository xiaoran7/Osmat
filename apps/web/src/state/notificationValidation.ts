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

export interface NtfyDraftValues {
  ntfyServer: string;
  ntfyTopic: string;
  ntfyToken: string;
}

export interface NtfyPrefsShape extends NtfyDraftValues {
  ntfyEnabled: boolean;
}

export type TestPushMode = 'main' | 'ntfy';

export type PreparedTestPush<T extends NtfyPrefsShape> =
  | { ok: true; nextNotif: T }
  | { ok: false; errorToast: string };

export function prepareTestPushNotification<T extends NtfyPrefsShape>(opts: {
  mode: TestPushMode;
  savedNotif: T;
  drafts?: NtfyDraftValues;
  isEn: boolean;
}): PreparedTestPush<T> {
  const { mode, savedNotif, drafts, isEn } = opts;
  if (mode === 'ntfy') {
    const cleanTopic = (drafts?.ntfyTopic ?? '').trim();
    if (!cleanTopic) {
      return {
        ok: false,
        errorToast: isEn
          ? 'Enter a topic name before testing ntfy push'
          : '请先填写订阅频道 (Topic) 后再发送测试通知',
      };
    }
    const validated = validateNtfyServerUrl(drafts?.ntfyServer ?? '');
    if (!validated.ok) {
      return { ok: false, errorToast: resolveNtfyInvalidUrlToast(isEn) };
    }
    return {
      ok: true,
      nextNotif: {
        ...savedNotif,
        ntfyServer: validated.normalizedUrl,
        ntfyTopic: cleanTopic,
        ntfyToken: (drafts?.ntfyToken ?? '').trim(),
        ntfyEnabled: true,
      },
    };
  }

  const cleanTopic = savedNotif.ntfyTopic.trim();
  const shouldTestNtfy = Boolean(savedNotif.ntfyEnabled && cleanTopic);
  if (!shouldTestNtfy) {
    return {
      ok: true,
      nextNotif: {
        ...savedNotif,
        ntfyTopic: cleanTopic,
        ntfyToken: savedNotif.ntfyToken.trim(),
        ntfyEnabled: false,
      },
    };
  }
  const validated = validateNtfyServerUrl(savedNotif.ntfyServer);
  if (!validated.ok) {
    return { ok: false, errorToast: resolveNtfyInvalidUrlToast(isEn) };
  }
  return {
    ok: true,
    nextNotif: {
      ...savedNotif,
      ntfyServer: validated.normalizedUrl,
      ntfyTopic: cleanTopic,
      ntfyToken: savedNotif.ntfyToken.trim(),
      ntfyEnabled: true,
    },
  };
}

export function resolveTestPushToast(opts: {
  mode: TestPushMode;
  res: { localShown: boolean; ntfySent: boolean; ntfyError?: string };
  inTauriDesktop: boolean;
  showMobileOnly: boolean;
  isEn: boolean;
}): string {
  const { mode, res, inTauriDesktop, showMobileOnly, isEn } = opts;
  if (mode === 'ntfy') {
    if (res.ntfySent) return isEn ? 'ntfy push delivered' : 'ntfy 远程推送已送达';
    if (res.ntfyError) return isEn ? `ntfy failed: ${res.ntfyError}` : `ntfy 推送失败：${res.ntfyError}`;
    return isEn ? 'ntfy push failed' : 'ntfy 推送失败';
  }
  if (res.ntfySent && res.localShown) {
    return isEn ? 'Local & ntfy test alerts sent' : '本机提醒与 ntfy 远程推送均已送达';
  }
  if (res.ntfySent) return isEn ? 'ntfy push delivered' : 'ntfy 远程推送已送达';
  if (res.localShown && res.ntfyError) {
    return isEn
      ? `Local shown, ntfy failed (${res.ntfyError})`
      : `本机提醒已送达，但 ntfy 失败（${res.ntfyError}）`;
  }
  if (res.localShown) return isEn ? 'Test alert delivered' : '已发送测试提醒';
  if (res.ntfyError) return isEn ? `ntfy failed: ${res.ntfyError}` : `ntfy 推送失败：${res.ntfyError}`;
  return resolveTestAlertFallbackToast({ inTauriDesktop, showMobileOnly, isEn });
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

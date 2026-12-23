/**
 * Osmat v2.6.3 — Platform-Differentiated Notifications & Remote Push Panel (`SettingsNotificationsPanel.tsx`).
 * - Windows / Desktop (`!showMobileOnly`): no bogus Android system-permission walls or Firebase mobile push clutter;
 *   clean desktop alert controls + optional cross-device ntfy push.
 * - Android / Mobile (`showMobileOnly`): full OS notification permission gate, haptics, transient/keep-alive toggle,
 *   Firebase Mobile Push (FCM), and ntfy push.
 * Author: Tanner
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n/messages';
import {
  dispatchOsmatNotification,
  ensureNotificationPermission,
  hasAndroidNotificationBridge,
  openSystemNotificationSettings,
  readBatteryOptimizationIgnored,
  readNotificationPermissionState,
  requestNotificationPermissionAction,
  syncNativeAlertsEnabled,
  type NotificationPermissionState,
  type OsmatUiPreferences,
} from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext, isTauriDesktopHost } from '../utils/tauriHostBridge';
import {
  IconAlertFence,
  IconArrowLeft,
  IconBell,
  IconChat,
  IconCheck,
  IconPhone,
  IconSend,
  IconShieldKey,
} from './Icons';
import {
  SettingsDivider,
  SettingsNavRow,
  SettingsSection,
  SettingsSwitchRow,
  registerOverlayBackHandler,
} from './Primitives';
import { SettingsFcmPushPanel } from './SettingsFcmPushPanel';
import { SettingsKeepAliveSubPanel } from './SettingsKeepAliveSubPanel';

export function SettingsNotificationsPanel({
  store,
  prefs,
  updateUiPrefs,
  settingsOpen = true,
  isMobile = false,
}: {
  store: OsmatProductStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  settingsOpen?: boolean;
  isMobile?: boolean;
}) {
  const baseId = useId().replace(/:/g, '');
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const inTauriDesktop = !showMobileOnly && isTauriDesktopHost();
  const [subView, setSubView] = useState<'main' | 'keepalive' | 'ntfy' | 'fcm'>('main');
  const [ntfyServerDraft, setNtfyServerDraft] = useState<string>(prefs.notifications.ntfyServer);
  const [ntfyTopicDraft, setNtfyTopicDraft] = useState<string>(prefs.notifications.ntfyTopic);
  const [ntfyTokenDraft, setNtfyTokenDraft] = useState<string>(prefs.notifications.ntfyToken);
  const [ntfyDirty, setNtfyDirty] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const busyRef = useRef<boolean>(false);
  const [permState, setPermState] = useState<NotificationPermissionState>(() => readNotificationPermissionState());
  const [batteryIgnored, setBatteryIgnored] = useState<boolean | null>(() => readBatteryOptimizationIgnored());
  const pendingEnableFieldRef = useRef<'master' | 'notifyApprovals' | 'notifyReplies' | null>(null);
  const readHeadsUpReady = (): boolean => {
    if (typeof window === 'undefined') return true;
    const bridge = (window as unknown as { OsmatAndroidBridge?: { isAlertChannelHeadsUpReady?: () => boolean } }).OsmatAndroidBridge;
    return bridge?.isAlertChannelHeadsUpReady ? Boolean(bridge.isAlertChannelHeadsUpReady()) : true;
  };
  const [headsUpReady, setHeadsUpReady] = useState<boolean>(() => readHeadsUpReady());
  const readPersistentKeepAlive = (): boolean => {
    if (typeof window === 'undefined') return false;
    const bridge = (window as unknown as { OsmatAndroidBridge?: { isPersistentKeepAliveEnabled?: () => boolean } }).OsmatAndroidBridge;
    return bridge?.isPersistentKeepAliveEnabled ? Boolean(bridge.isPersistentKeepAliveEnabled()) : false;
  };
  const [persistentKeepAlive, setPersistentKeepAlive] = useState<boolean>(() => readPersistentKeepAlive());
  const readOverlayPermGranted = (): boolean => {
    if (typeof window === 'undefined') return false;
    const bridge = (window as unknown as { OsmatAndroidBridge?: { canDrawOverlays?: () => boolean } }).OsmatAndroidBridge;
    return Boolean(bridge?.canDrawOverlays?.());
  };
  const readWorkOverlayEnabled = (): boolean => {
    if (typeof window === 'undefined') return true;
    const bridge = (window as unknown as { OsmatAndroidBridge?: { isWorkOverlayEnabled?: () => boolean } }).OsmatAndroidBridge;
    return bridge?.isWorkOverlayEnabled ? Boolean(bridge.isWorkOverlayEnabled()) : true;
  };
  const [overlayPermGranted, setOverlayPermGranted] = useState<boolean>(() => readOverlayPermGranted());
  const [workOverlayEnabled, setWorkOverlayEnabled] = useState<boolean>(() => readWorkOverlayEnabled());
  const prevOpenRef = useRef<boolean>(settingsOpen);
  const isAndroidBridge = hasAndroidNotificationBridge();

  useEffect(() => {
    syncNativeAlertsEnabled(prefs.notifications.enabled !== false);
  }, [prefs.notifications.enabled]);

  useEffect(() => {
    const syncPermissionState = (overrideState?: NotificationPermissionState) => {
      const next = overrideState ?? readNotificationPermissionState();
      setPermState(next);
      const pending = pendingEnableFieldRef.current;
      if (!pending) return;
      if (next === 'granted') {
        pendingEnableFieldRef.current = null;
        updateUiPrefs((p) => ({
          ...p,
          notifications: {
            ...p.notifications,
            enabled: true,
            ...(pending === 'notifyApprovals' ? { notifyApprovals: true } : {}),
            ...(pending === 'notifyReplies' ? { notifyReplies: true } : {}),
          },
        }));
        syncNativeAlertsEnabled(true);
        store.pushToast(isEn ? 'Notification permission granted & enabled' : '已获取通知权限并开启通知');
      } else if (next === 'blocked' || next === 'prompt') {
        pendingEnableFieldRef.current = null;
        store.pushToast(
          next === 'blocked'
            ? (isEn ? 'Notification permission is blocked in settings' : '通知权限未开启，请先允许通知后再开启')
            : (isEn ? 'Notification permission not granted' : '尚未授予通知权限，通知保持关闭'),
        );
      }
    };

    const onNativePerm = (evt: Event) => {
      const detail = (evt as CustomEvent<{ state?: string }>).detail;
      const s = detail?.state;
      if (s === 'granted' || s === 'prompt' || s === 'blocked') {
        syncPermissionState(s);
      } else {
        syncPermissionState();
      }
    };
    const onFocusOrVisible = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      syncPermissionState();
      setBatteryIgnored(readBatteryOptimizationIgnored());
      setHeadsUpReady(readHeadsUpReady());
      setPersistentKeepAlive(readPersistentKeepAlive());
      setOverlayPermGranted(readOverlayPermGranted());
      setWorkOverlayEnabled(readWorkOverlayEnabled());
    };
    window.addEventListener('osmat-notif-permission-change', onNativePerm);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    if (settingsOpen) {
      setPermState(readNotificationPermissionState());
      setBatteryIgnored(readBatteryOptimizationIgnored());
      setHeadsUpReady(readHeadsUpReady());
      setPersistentKeepAlive(readPersistentKeepAlive());
      setOverlayPermGranted(readOverlayPermGranted());
      setWorkOverlayEnabled(readWorkOverlayEnabled());
    }
    return () => {
      window.removeEventListener('osmat-notif-permission-change', onNativePerm);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [isEn, settingsOpen, store, updateUiPrefs]);

  const handleToggleMasterNotifications = async (on: boolean) => {
    if (!on) {
      pendingEnableFieldRef.current = null;
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: false } }));
      syncNativeAlertsEnabled(false);
      store.pushToast(
        inTauriDesktop
          ? (isEn ? 'Desktop alerts paused' : '已暂停桌面提醒')
          : (isEn ? 'Notifications turned off' : '已关闭通知'),
      );
      return;
    }
    if (inTauriDesktop) {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true } }));
      store.pushToast(isEn ? 'Desktop alerts enabled' : '已开启桌面提醒');
      return;
    }
    const res = await requestNotificationPermissionAction();
    const fresh = readNotificationPermissionState();
    setPermState(fresh);
    if (res === 'granted' || fresh === 'granted') {
      pendingEnableFieldRef.current = null;
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true } }));
      syncNativeAlertsEnabled(true);
      store.pushToast(isEn ? 'Notifications enabled' : '已开启通知');
      return;
    }
    if (res === 'pending') {
      pendingEnableFieldRef.current = 'master';
      return;
    }
    pendingEnableFieldRef.current = null;
    if (res === 'blocked') {
      store.pushToast(
        showMobileOnly
          ? (isEn ? 'Notifications are blocked — allow Osmat in system settings' : '系统通知权限已关闭，请前往手机应用设置开启')
          : (isEn ? 'Browser notifications are blocked — allow this site in your browser address bar' : '浏览器站点通知已禁用，可在地址栏权限设置中开启'),
      );
      return;
    }
    store.pushToast(
      isEn
        ? 'Browser notifications are unavailable here; in-app banners and ntfy push remain active'
        : '当前环境不支持浏览器弹窗，应用内横幅与远程推送仍可正常使用',
    );
  };

  const handleOpenPermissionAction = () => {
    if (permState === 'blocked' && isAndroidBridge) {
      pendingEnableFieldRef.current = 'master';
      openSystemNotificationSettings();
      return;
    }
    void handleToggleMasterNotifications(true);
  };

  const handleSubNotifToggle = async (field: 'notifyApprovals' | 'notifyReplies', on: boolean) => {
    if (!on) {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, [field]: false } }));
      return;
    }
    if (inTauriDesktop || readNotificationPermissionState() === 'granted') {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true, [field]: true } }));
      syncNativeAlertsEnabled(true);
      return;
    }
    const res = await requestNotificationPermissionAction();
    const fresh = readNotificationPermissionState();
    setPermState(fresh);
    if (res === 'granted' || fresh === 'granted') {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true, [field]: true } }));
      syncNativeAlertsEnabled(true);
    } else if (res === 'pending') {
      pendingEnableFieldRef.current = field;
    } else {
      store.pushToast(
        showMobileOnly
          ? (isEn ? 'Allow system notification permission first' : '开启提醒前需要先授予系统通知权限')
          : (isEn ? 'Allow browser notifications first or enable in-app banner below' : '请先允许浏览器通知，或仅使用下方应用内横幅提醒'),
      );
    }
  };

  useEffect(() => {
    const justOpened = settingsOpen && !prevOpenRef.current;
    const justClosed = !settingsOpen && prevOpenRef.current;
    prevOpenRef.current = settingsOpen;
    if (justClosed) {
      setSubView('main');
      return;
    }
    if (justOpened || !ntfyDirty) {
      setNtfyServerDraft(prefs.notifications.ntfyServer);
      setNtfyTopicDraft(prefs.notifications.ntfyTopic);
      setNtfyTokenDraft(prefs.notifications.ntfyToken);
      if (justOpened) setNtfyDirty(false);
    }
  }, [ntfyDirty, prefs.notifications.ntfyServer, prefs.notifications.ntfyTopic, prefs.notifications.ntfyToken, settingsOpen]);

  useEffect(() => {
    if (!settingsOpen || subView === 'main') return;
    return registerOverlayBackHandler(() => setSubView('main'));
  }, [settingsOpen, subView]);

  const handleSaveNtfy = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleanTopic = ntfyTopicDraft.trim();
    const hadTopicBefore = Boolean(prefs.notifications.ntfyTopic.trim());
    setNtfyDirty(false);
    updateUiPrefs((p) => ({
      ...p,
      notifications: {
        ...p.notifications,
        ntfyServer: ntfyServerDraft.trim() || 'https://ntfy.sh',
        ntfyTopic: cleanTopic,
        ntfyToken: ntfyTokenDraft.trim(),
        ntfyEnabled: cleanTopic ? (hadTopicBefore ? p.notifications.ntfyEnabled : true) : false,
      },
    }));
    store.pushToast(
      cleanTopic
        ? (isEn ? 'Push notification settings saved & enabled' : '已保存并开启 ntfy 远程推送')
        : (isEn ? 'Cleared ntfy topic' : '已清除 ntfy 推送配置'),
    );
  };

  const handleSendTestPush = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await ensureNotificationPermission();
      const nextNotif = {
        ...prefs.notifications,
        ntfyServer: ntfyServerDraft.trim() || 'https://ntfy.sh',
        ntfyTopic: ntfyTopicDraft.trim(),
        ntfyToken: ntfyTokenDraft.trim(),
        ntfyEnabled: Boolean(ntfyTopicDraft.trim()),
      };
      const res = await dispatchOsmatNotification(
        isEn ? 'Osmat Test Alert' : 'Osmat 测试提醒',
        isEn ? 'Alerts & push channel are working properly.' : '提醒与推送通道工作正常。',
        nextNotif,
        true,
      );
      if (res.ntfySent && res.localShown) store.pushToast(isEn ? 'Local & ntfy test alerts sent' : '本机提醒与 ntfy 远程推送均已送达');
      else if (res.ntfySent) store.pushToast(isEn ? 'ntfy push delivered' : 'ntfy 远程推送已送达');
      else if (res.localShown && res.ntfyError) store.pushToast(isEn ? `Local shown, ntfy failed (${res.ntfyError})` : `本机提醒已送达，但 ntfy 失败（${res.ntfyError}）`);
      else if (res.localShown) store.pushToast(isEn ? 'Test alert delivered' : '已发送测试提醒');
      else if (res.ntfyError) store.pushToast(isEn ? `ntfy failed: ${res.ntfyError}` : `ntfy 推送失败：${res.ntfyError}`);
      else store.pushToast(isEn ? 'Allow browser notifications first' : '请先在浏览器权限中允许通知');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleOpenAlertChannelSettings = () => {
    const bridge = (window as unknown as {
      OsmatAndroidBridge?: { openAlertChannelSettings?: () => boolean };
    }).OsmatAndroidBridge;
    if (bridge?.openAlertChannelSettings) {
      bridge.openAlertChannelSettings();
      return;
    }
    openSystemNotificationSettings();
  };

  const handleTogglePersistentKeepAlive = (on: boolean) => {
    setPersistentKeepAlive(on);
    const bridge = (window as unknown as {
      OsmatAndroidBridge?: { setPersistentKeepAliveEnabled?: (enabled: boolean) => boolean };
    }).OsmatAndroidBridge;
    bridge?.setPersistentKeepAliveEnabled?.(on);
    store.pushToast(
      on
        ? (isEn ? 'Background connection keep-alive enabled' : '已开启后台连接常驻保活')
        : (isEn ? 'Switched to push-only background mode' : '已切换为仅推送唤醒模式'),
    );
  };

  const handleToggleWorkOverlay = (on: boolean) => {
    const bridge = (window as unknown as {
      OsmatAndroidBridge?: {
        canDrawOverlays?: () => boolean;
        requestOverlayPermission?: () => boolean;
        setWorkOverlayEnabled?: (enabled: boolean) => boolean;
      };
    }).OsmatAndroidBridge;
    if (!bridge) return;
    if (on && !bridge.canDrawOverlays?.()) {
      bridge.setWorkOverlayEnabled?.(true);
      setWorkOverlayEnabled(true);
      bridge.requestOverlayPermission?.();
      store.pushToast(
        isEn
          ? 'Grant "Display over other apps" permission to show the floating progress pill'
          : '请在系统页面允许「显示在其他应用上层」以启用工作悬浮窗',
      );
      return;
    }
    bridge.setWorkOverlayEnabled?.(on);
    setWorkOverlayEnabled(on);
    store.pushToast(
      on
        ? (isEn ? 'Floating work overlay enabled' : '已开启后台工作悬浮窗')
        : (isEn ? 'Floating work overlay paused' : '已关闭后台工作悬浮窗'),
    );
  };

  if (subView === 'keepalive' && showMobileOnly) {
    return (
      <SettingsKeepAliveSubPanel
        store={store}
        persistentKeepAlive={persistentKeepAlive}
        onTogglePersistentKeepAlive={handleTogglePersistentKeepAlive}
        batteryIgnored={batteryIgnored}
        onBack={() => setSubView('main')}
      />
    );
  }

  if (subView === 'fcm' && showMobileOnly) {
    return (
      <SettingsFcmPushPanel
        store={store}
        prefs={prefs}
        updateUiPrefs={updateUiPrefs}
        onBack={() => setSubView('main')}
      />
    );
  }

  if (subView === 'ntfy') {
    return (
      <div className="settings-pane-stack">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSubView('main')}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Notifications' : '返回通知与提醒'}</span>
          </button>
          <strong>{t.rowNtfy}</strong>
        </div>

        <SettingsSection title={t.rowNtfy}>
          <SettingsSwitchRow
            title={isEn ? 'Enable ntfy Push' : '启用 ntfy 远程推送'}
            detail={t.rowNtfyDetail}
            checked={prefs.notifications.ntfyEnabled}
            onChange={(on) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, ntfyEnabled: on } }))}
          />
          <SettingsDivider />
          <form onSubmit={handleSaveNtfy} className="settings-inline-pad settings-inline-form">
            <div className="settings-two-col">
              <div className="settings-form-field">
                <label htmlFor={`${baseId}-ntfy-srv`}>{isEn ? 'Server URL' : '推送服务地址'}</label>
                <div className="field-shell">
                  <input
                    id={`${baseId}-ntfy-srv`}
                    type="url"
                    className="field-input mono"
                    placeholder="https://ntfy.sh"
                    value={ntfyServerDraft}
                    onChange={(e) => {
                      setNtfyServerDraft(e.target.value);
                      setNtfyDirty(true);
                    }}
                  />
                </div>
              </div>
              <div className="settings-form-field">
                <label htmlFor={`${baseId}-ntfy-topic`}>{isEn ? 'Topic Name' : '订阅频道 (Topic)'}</label>
                <div className="field-shell">
                  <input
                    id={`${baseId}-ntfy-topic`}
                    type="text"
                    className="field-input mono"
                    placeholder={isEn ? 'e.g. osmat-alerts' : '例如 osmat-private-alerts'}
                    value={ntfyTopicDraft}
                    onChange={(e) => {
                      setNtfyTopicDraft(e.target.value);
                      setNtfyDirty(true);
                    }}
                  />
                </div>
              </div>
            </div>
            <div className="settings-form-field">
              <label htmlFor={`${baseId}-ntfy-tok`}>{isEn ? 'Access Token (Optional)' : '访问令牌（可选）'}</label>
              <div className="field-shell">
                <input
                  id={`${baseId}-ntfy-tok`}
                  type="password"
                  className="field-input mono"
                  placeholder="tk_..."
                  value={ntfyTokenDraft}
                  onChange={(e) => {
                    setNtfyTokenDraft(e.target.value);
                    setNtfyDirty(true);
                  }}
                />
              </div>
            </div>
            <div className="settings-inline-actions">
              <button type="button" className="btn btn-compact btn-subtle" disabled={busy} onClick={() => void handleSendTestPush()}>
                <IconSend size={13} />
                <span>{isEn ? 'Send Test' : '发送测试通知'}</span>
              </button>
              <button type="submit" className="btn btn-compact btn-primary">
                <IconCheck size={14} />
                <span>{isEn ? 'Save Push Config' : '保存推送配置'}</span>
              </button>
            </div>
          </form>
        </SettingsSection>
      </div>
    );
  }

  const ntfyActive = prefs.notifications.ntfyEnabled && Boolean(prefs.notifications.ntfyTopic.trim());
  const effectivePermState: NotificationPermissionState = inTauriDesktop ? 'granted' : permState;
  const masterNotifChecked = prefs.notifications.enabled !== false && (inTauriDesktop || effectivePermState === 'granted');

  const masterNotifDetail = inTauriDesktop
    ? (masterNotifChecked
        ? (isEn
            ? 'Desktop alerts are active for approvals and background task completions.'
            : '桌面提醒已开启，等待确认或后台任务完成时自动提示。')
        : (isEn
            ? 'Desktop alerts are paused. Turn on to resume reminders.'
            : '桌面提醒已暂停，打开后恢复等待审批与任务完成提醒。'))
    : showMobileOnly
      ? (effectivePermState === 'granted'
          ? (masterNotifChecked
              ? (isEn
                  ? 'Notification permission granted — transient heads-up alerts will appear on replies & approvals.'
                  : '已获得系统通知权限，收到回复或审批时将像微信一样弹出提醒（不常驻通知栏）。')
              : (isEn
                  ? 'System notifications are paused. Turn on to resume heads-up alerts.'
                  : '系统通知已暂停，打开开关后立即恢复弹窗提醒。'))
          : effectivePermState === 'prompt'
            ? (isEn
                ? 'Enabling notifications requires system permission — toggling on will request it immediately.'
                : '开启通知需要先授予系统通知权限，打开开关将立即弹出系统授权。')
            : effectivePermState === 'blocked'
              ? (isEn
                  ? 'System notification permission is disabled. Open system settings to re-enable it.'
                  : '系统通知权限当前已关闭，请前往系统通知设置允许后即可开启。')
              : (isEn
                  ? 'This environment does not expose system notifications; use Firebase or ntfy remote push below.'
                  : '当前环境不支持系统通知接口，可使用下方 Firebase 或 ntfy 远程推送。'))
      : (effectivePermState === 'granted'
          ? (masterNotifChecked
              ? (isEn ? 'Browser notifications are active when this tab is in the background.' : '浏览器通知已允许，标签页切至后台时自动提醒。')
              : (isEn ? 'Browser notifications are paused.' : '浏览器通知已暂停，打开后恢复后台提醒。'))
          : (isEn
              ? 'Enable browser notifications for background tabs, or rely on the in-app banner below.'
              : '网页版开启后台弹窗需浏览器站点授权；即使未开启，下方应用内横幅仍可正常工作。'));

  const replyDetail = showMobileOnly
    ? t.rowNotifyReplyDetail
    : (isEn ? 'Notify when a reply finishes while the window is in the background' : '窗口切至后台期间，任务完成时立即提醒');

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={inTauriDesktop ? (isEn ? 'Desktop Alerts' : '桌面提醒') : t.secNotifications}>
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={inTauriDesktop ? (isEn ? 'Enable Desktop Alerts' : '开启桌面提醒') : (isEn ? 'Enable Notifications' : '开启通知')}
          detail={masterNotifDetail}
          checked={masterNotifChecked}
          onChange={(on) => void handleToggleMasterNotifications(on)}
        />
        {showMobileOnly || inTauriDesktop || effectivePermState === 'granted' || effectivePermState === 'prompt' ? (
          <>
            <SettingsDivider />
            <div className="settings-inline-pad">
              <div className="settings-status-banner">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className={`pill ${effectivePermState === 'granted' ? 'pill-ok' : 'pill-warn'}`}>
                    {inTauriDesktop
                      ? (masterNotifChecked ? (isEn ? 'Desktop Ready' : '桌面提醒已就绪') : (isEn ? 'Paused' : '已暂停'))
                      : effectivePermState === 'granted'
                        ? (isEn ? 'Permission Granted' : '通知权限已允许')
                        : effectivePermState === 'blocked'
                          ? (showMobileOnly ? (isEn ? 'Permission Blocked' : '系统权限已关闭') : (isEn ? 'Browser Blocked' : '浏览器站点已禁用'))
                          : effectivePermState === 'prompt'
                            ? (isEn ? 'Permission Required' : '尚未授予权限')
                            : (isEn ? 'Unsupported' : '当前环境不支持')}
                  </span>
                  <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
                    {inTauriDesktop
                      ? (isEn ? 'No browser site permission required on desktop' : '桌面端免浏览器授权，可点击右侧测试提醒')
                      : effectivePermState === 'granted'
                        ? (masterNotifChecked
                            ? (isEn ? 'Ready for heads-up alerts' : '已就绪，可点击右侧发送测试通知')
                            : (isEn ? 'Permission ready (alerts muted)' : '系统权限已就绪，总开关当前关闭'))
                        : effectivePermState === 'blocked'
                          ? (showMobileOnly
                              ? (isEn ? 'Allow Osmat in OS notification settings' : '请在系统应用通知设置中允许 Osmat')
                              : (isEn ? 'Allow notifications in your browser address bar' : '请在浏览器地址栏站点权限中允许通知'))
                          : (isEn ? 'Grant permission before enabling alerts' : '开启通知前需要先完成权限授权')}
                  </span>
                </span>
                {effectivePermState === 'granted' ? (
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={busy}
                    onClick={() => void handleSendTestPush()}
                  >
                    <IconSend size={13} />
                    <span>{inTauriDesktop ? (isEn ? 'Test Alert' : '发送测试提醒') : (isEn ? 'Test Alert' : '发送测试通知')}</span>
                  </button>
                ) : effectivePermState !== 'unsupported' ? (
                  <button
                    type="button"
                    className="btn btn-compact btn-primary"
                    onClick={handleOpenPermissionAction}
                  >
                    <IconBell size={13} />
                    <span>
                      {effectivePermState === 'blocked' && isAndroidBridge
                        ? (isEn ? 'Open System Settings' : '前往系统设置')
                        : (isEn ? 'Grant Permission' : '申请通知权限')}
                    </span>
                  </button>
                ) : null}
              </div>
            </div>
          </>
        ) : null}
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconShieldKey size={15} />}
          title={t.rowNotifyApprove}
          detail={t.rowNotifyApproveDetail}
          checked={masterNotifChecked && prefs.notifications.notifyApprovals}
          onChange={(on) => void handleSubNotifToggle('notifyApprovals', on)}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconChat size={15} />}
          title={t.rowNotifyReply}
          detail={replyDetail}
          checked={masterNotifChecked && prefs.notifications.notifyReplies}
          onChange={(on) => void handleSubNotifToggle('notifyReplies', on)}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconAlertFence size={15} />}
          title={t.rowNotifyBanner}
          detail={t.rowNotifyBannerDetail}
          checked={prefs.notifications.inAppBanner}
          onChange={(on) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, inAppBanner: on } }))}
        />
        {showMobileOnly ? (
          <>
            <SettingsDivider />
            <SettingsSwitchRow
              icon={<IconPhone size={15} />}
              title={t.rowHaptics}
              detail={t.rowHapticsDetail}
              checked={prefs.notifications.haptics}
              onChange={(on) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, haptics: on } }))}
            />
          </>
        ) : null}
        {showMobileOnly && isAndroidBridge ? (
          <>
            <SettingsDivider />
            <SettingsSwitchRow
              icon={<IconPhone size={15} />}
              title={isEn ? 'Floating Work Overlay' : '后台工作悬浮窗'}
              detail={
                overlayPermGranted
                  ? (isEn
                      ? 'Switch apps from a chat to keep it open in a small window. Drag to either edge to collapse.'
                      : '从对话页切到后台，自动在小窗里继续对话。拖到任一侧收起，轻点把手恢复。')
                  : (isEn
                      ? 'Allow display over other apps to continue a chat in a floating window.'
                      : '允许“显示在其他应用上层”后，从对话页切到后台可继续使用小窗。')
              }
              checked={workOverlayEnabled && overlayPermGranted}
              onChange={handleToggleWorkOverlay}
            />
          </>
        ) : null}
        {showMobileOnly && effectivePermState === 'granted' ? (
          <>
            <SettingsDivider />
            <SettingsNavRow
              icon={<IconBell size={15} />}
              title={isEn ? 'Floating Banner & Ringtone' : '横幅弹窗与铃声设置'}
              detail={
                headsUpReady
                  ? (isEn
                      ? 'Open the Android alert channel to manage floating banners, ringtone, and vibration.'
                      : '直达系统「Osmat 消息与提醒」渠道设置，管理顶部悬浮横幅、提示铃声与震动。')
                  : (isEn
                      ? 'System channel is muted or floating banners are off — tap to enable.'
                      : '系统渠道当前静默或未开启悬浮通知，点此直达渠道设置开启弹窗与铃声。')
              }
              value={headsUpReady ? (isEn ? 'Ready' : '已就绪') : (isEn ? 'Muted · Fix' : '静默中 · 去开启')}
              badgeTone={headsUpReady ? 'ok' : 'warn'}
              onClick={handleOpenAlertChannelSettings}
            />
          </>
        ) : null}
      </SettingsSection>

      {showMobileOnly ? (
        <SettingsSection title={isEn ? 'Background Delivery & Power' : '推送保活与省电白名单'}>
          <SettingsNavRow
            icon={<IconShieldKey size={15} />}
            title={isEn ? 'Push Delivery & Power Whitelist' : '后台唤醒、电池白名单与可选常驻'}
            detail={
              isEn
                ? 'WeChat-style non-persistent alerts by default; manage Doze whitelist, auto-start, or optional persistent bar'
                : '默认采用微信式非驻留弹窗提醒（不常驻通知栏）；可配置忽略电池优化与自启动白名单'
            }
            value={
              persistentKeepAlive
                ? (isEn ? 'Persistent On' : '常驻已开启')
                : (batteryIgnored === true ? (isEn ? 'Push Ready' : '不常驻 · 已放行') : (isEn ? 'Push-only' : '不常驻（推荐）'))
            }
            badgeTone="ok"
            onClick={() => setSubView('keepalive')}
          />
        </SettingsSection>
      ) : null}

      <SettingsSection title={showMobileOnly ? (isEn ? 'Mobile Remote Push' : '手机远程推送') : (isEn ? 'Cross-Device Push' : '跨端推送')}>
        {!showMobileOnly ? (
          <>
            <SettingsSwitchRow
              icon={<IconShieldKey size={15} />}
              title={isEn ? 'Mute Phone Push While PC Is Active' : '电脑活跃时手机静默免打扰'}
              detail={
                isEn
                  ? 'Suppress redundant mobile FCM alerts while you are actively working on this computer; auto-resume when idle'
                  : '你在电脑前活跃操作时自动跳过手机端重复推送；离开电脑空闲后自动恢复推送至手机'
              }
              checked={
                store.connectionMode === 'server-hub'
                  ? store.settings.smartPcActiveMute !== false
                  : prefs.notifications.smartPcActiveMute !== false
              }
              onChange={(on) => {
                updateUiPrefs((p) => ({
                  ...p,
                  notifications: { ...p.notifications, smartPcActiveMute: on },
                }));
                if (store.connectionMode === 'server-hub') {
                  void store.updateSettings({ smartPcActiveMute: on });
                }
              }}
            />
            <SettingsDivider />
          </>
        ) : null}
        {showMobileOnly ? (
          <>
            <SettingsNavRow
              icon={<IconPhone size={15} />}
              title={isEn ? 'Firebase Mobile Push (FCM)' : 'Firebase 手机推送 (FCM)'}
              detail={
                isEn
                  ? 'WeChat-style non-persistent mobile alerts delivered directly via Firebase Cloud Messaging'
                  : '通过 Firebase Cloud Messaging 向手机发送非驻留弹窗通知（无需常驻后台通知栏）'
              }
              value={prefs.notifications.fcmEnabled !== false ? (isEn ? 'Enabled' : '已开启') : (isEn ? 'Off' : '已关闭')}
              badgeTone={prefs.notifications.fcmEnabled !== false ? 'ok' : 'muted'}
              onClick={() => setSubView('fcm')}
            />
            <SettingsDivider />
          </>
        ) : null}
        <SettingsNavRow
          icon={<IconSend size={15} />}
          title={t.rowNtfy}
          detail={
            showMobileOnly
              ? t.rowNtfyDetail
              : (isEn ? 'Forward desktop alerts to your phone via ntfy when away from PC' : '离开电脑时，通过 ntfy 频道将任务提醒推送至手机')
          }
          value={ntfyActive ? prefs.notifications.ntfyTopic.trim() : (isEn ? 'Off' : '未开启')}
          badgeTone={ntfyActive ? 'ok' : 'muted'}
          onClick={() => setSubView('ntfy')}
        />
      </SettingsSection>
    </div>
  );
}

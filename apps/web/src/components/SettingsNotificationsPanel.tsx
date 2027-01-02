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
  prepareTestPushNotification,
  resolveMasterNotificationChecked,
  resolveMasterNotificationDetail,
  resolveNotificationChannelStatus,
  resolveNotificationEnableOutcome,
  resolveNtfyInvalidUrlToast,
  resolveNtfySaveToast,
  resolveTestPushToast,
  validateNtfyServerUrl,
  type TestPushMode,
} from '../state/notificationValidation';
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
import { useSettingsSubViewFocus } from '../utils/useSettingsSubViewFocus';
import {
  IconAlertFence,
  IconBell,
  IconChat,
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
import { SettingsDesktopSoundRows } from './SettingsDesktopSoundRows';
import { SettingsFcmPushPanel } from './SettingsFcmPushPanel';
import { SettingsKeepAliveSubPanel } from './SettingsKeepAliveSubPanel';
import { SettingsNtfySubPanel } from './SettingsNtfySubPanel';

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
  const { containerRef, captureOpener } = useSettingsSubViewFocus({ subView, rootView: 'main', settingsOpen });
  const [ntfyServerDraft, setNtfyServerDraft] = useState<string>(prefs.notifications.ntfyServer);
  const [ntfyTopicDraft, setNtfyTopicDraft] = useState<string>(prefs.notifications.ntfyTopic);
  const [ntfyTokenDraft, setNtfyTokenDraft] = useState<string>(prefs.notifications.ntfyToken);
  const [ntfyDirty, setNtfyDirty] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const busyRef = useRef<boolean>(false);
  const [permState, setPermState] = useState<NotificationPermissionState>(() => readNotificationPermissionState());
  const [batteryIgnored, setBatteryIgnored] = useState<boolean | null>(() => readBatteryOptimizationIgnored());
  const pendingEnableFieldRef = useRef<'master' | 'notifyApprovals' | 'notifyReplies' | 'notifyErrors' | null>(null);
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
            ...(pending === 'notifyErrors' ? { notifyErrors: true } : {}),
          },
        }));
        syncNativeAlertsEnabled(true);
        if (store.connectionMode === 'server-hub') {
          void store.updateSettings({
            notificationsEnabled: true,
            ...(pending !== 'master' ? { [pending]: true } : {}),
          });
        }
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
      if (store.connectionMode === 'server-hub') {
        void store.updateSettings({ notificationsEnabled: false });
      }
      store.pushToast(
        inTauriDesktop
          ? (isEn ? 'Desktop alerts paused' : '已暂停桌面提醒')
          : (isEn ? 'Notifications turned off' : '已关闭通知'),
      );
      return;
    }
    if (inTauriDesktop) {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true } }));
      if (store.connectionMode === 'server-hub') {
        void store.updateSettings({ notificationsEnabled: true });
      }
      store.pushToast(isEn ? 'Desktop alerts enabled' : '已开启桌面提醒');
      return;
    }
    const res = await requestNotificationPermissionAction();
    const fresh = readNotificationPermissionState();
    setPermState(fresh);
    const outcome = resolveNotificationEnableOutcome({
      res,
      fresh,
      showMobileOnly,
      isAndroidBridge,
      isEn,
      kind: 'master',
    });
    if (outcome.action === 'pending') {
      pendingEnableFieldRef.current = 'master';
      return;
    }
    pendingEnableFieldRef.current = null;
    if (outcome.action === 'enable') {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true } }));
      syncNativeAlertsEnabled(true);
      if (store.connectionMode === 'server-hub') {
        void store.updateSettings({ notificationsEnabled: true });
      }
      if (outcome.toast) store.pushToast(outcome.toast);
      return;
    }
    store.pushToast(outcome.toast);
  };

  const handleOpenPermissionAction = () => {
    if (permState === 'blocked' && isAndroidBridge) {
      pendingEnableFieldRef.current = 'master';
      openSystemNotificationSettings();
      return;
    }
    void handleToggleMasterNotifications(true);
  };

  const handleSubNotifToggle = async (field: 'notifyApprovals' | 'notifyReplies' | 'notifyErrors', on: boolean) => {
    if (!on) {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, [field]: false } }));
      if (store.connectionMode === 'server-hub') {
        void store.updateSettings({ [field]: false });
      }
      return;
    }
    if (inTauriDesktop || readNotificationPermissionState() === 'granted') {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true, [field]: true } }));
      syncNativeAlertsEnabled(true);
      if (store.connectionMode === 'server-hub') {
        void store.updateSettings({ notificationsEnabled: true, [field]: true });
      }
      return;
    }
    const res = await requestNotificationPermissionAction();
    const fresh = readNotificationPermissionState();
    setPermState(fresh);
    const outcome = resolveNotificationEnableOutcome({
      res,
      fresh,
      showMobileOnly,
      isAndroidBridge,
      isEn,
      kind: 'sub',
    });
    if (outcome.action === 'pending') {
      pendingEnableFieldRef.current = field;
      return;
    }
    pendingEnableFieldRef.current = null;
    if (outcome.action === 'enable') {
      updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, enabled: true, [field]: true } }));
      syncNativeAlertsEnabled(true);
      if (store.connectionMode === 'server-hub') {
        void store.updateSettings({ notificationsEnabled: true, [field]: true });
      }
      if (outcome.toast) store.pushToast(outcome.toast);
      return;
    }
    store.pushToast(outcome.toast);
  };

  const resetNtfyDrafts = () => {
    setNtfyServerDraft(prefs.notifications.ntfyServer);
    setNtfyTopicDraft(prefs.notifications.ntfyTopic);
    setNtfyTokenDraft(prefs.notifications.ntfyToken);
    setNtfyDirty(false);
  };
  const resetNtfyDraftsRef = useRef(resetNtfyDrafts);
  resetNtfyDraftsRef.current = resetNtfyDrafts;

  useEffect(() => {
    const justOpened = settingsOpen && !prevOpenRef.current;
    const justClosed = !settingsOpen && prevOpenRef.current;
    prevOpenRef.current = settingsOpen;
    if (justClosed) {
      resetNtfyDrafts();
      setSubView('main');
      return;
    }
    if (justOpened || !ntfyDirty) resetNtfyDrafts();
  }, [ntfyDirty, prefs.notifications.ntfyServer, prefs.notifications.ntfyTopic, prefs.notifications.ntfyToken, settingsOpen]);

  useEffect(() => {
    if (!settingsOpen || subView === 'main') return;
    return registerOverlayBackHandler(() => {
      if (subView === 'ntfy') resetNtfyDraftsRef.current();
      setSubView('main');
    });
  }, [settingsOpen, subView]);

  const handleSaveNtfy = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const validated = validateNtfyServerUrl(ntfyServerDraft);
    if (!validated.ok) {
      store.pushToast(resolveNtfyInvalidUrlToast(isEn));
      return;
    }
    const cleanTopic = ntfyTopicDraft.trim();
    const hadTopicBefore = Boolean(prefs.notifications.ntfyTopic.trim());
    const nextEnabled = cleanTopic ? (hadTopicBefore ? prefs.notifications.ntfyEnabled : true) : false;
    setNtfyDirty(false);
    updateUiPrefs((p) => ({
      ...p,
      notifications: {
        ...p.notifications,
        ntfyServer: validated.normalizedUrl,
        ntfyTopic: cleanTopic,
        ntfyToken: ntfyTokenDraft.trim(),
        ntfyEnabled: nextEnabled,
      },
    }));
    store.pushToast(resolveNtfySaveToast({ cleanTopic, nextEnabled, isEn }));
  };

  const handleSendTestPush = async (mode: TestPushMode) => {
    if (busyRef.current) return;
    const drafts = mode === 'ntfy'
      ? { ntfyServer: ntfyServerDraft, ntfyTopic: ntfyTopicDraft, ntfyToken: ntfyTokenDraft }
      : undefined;
    const prepared = prepareTestPushNotification({ mode, savedNotif: prefs.notifications, drafts, isEn });
    if (!prepared.ok) {
      store.pushToast(prepared.errorToast);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      if (mode === 'main') await ensureNotificationPermission();
      const res = await dispatchOsmatNotification(
        isEn ? 'Osmat Test Alert' : 'Osmat 测试提醒',
        isEn ? 'Alerts & push channel are working properly.' : '提醒与推送通道工作正常。',
        prepared.nextNotif,
        true,
        undefined,
        false,
        mode === 'ntfy' ? { type: 'test', skipLocalAlerts: true } : { type: 'test' },
      );
      store.pushToast(resolveTestPushToast({ mode, res, inTauriDesktop, showMobileOnly, isEn }));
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
      <div ref={containerRef} tabIndex={-1}>
        <SettingsKeepAliveSubPanel
          store={store}
          persistentKeepAlive={persistentKeepAlive}
          onTogglePersistentKeepAlive={handleTogglePersistentKeepAlive}
          batteryIgnored={batteryIgnored}
          onBack={() => setSubView('main')}
        />
      </div>
    );
  }

  if (subView === 'fcm' && showMobileOnly) {
    return (
      <div ref={containerRef} tabIndex={-1}>
        <SettingsFcmPushPanel
          store={store}
          prefs={prefs}
          updateUiPrefs={updateUiPrefs}
          onBack={() => setSubView('main')}
        />
      </div>
    );
  }

  if (subView === 'ntfy') {
    return (
      <div ref={containerRef} tabIndex={-1}>
        <SettingsNtfySubPanel
        baseId={baseId}
        ntfyEnabled={prefs.notifications.ntfyEnabled}
        ntfyServerDraft={ntfyServerDraft}
        ntfyTopicDraft={ntfyTopicDraft}
        ntfyTokenDraft={ntfyTokenDraft}
        busy={busy}
        onBack={() => {
          resetNtfyDrafts();
          setSubView('main');
        }}
        onToggleEnabled={(on) => {
          if (!on) {
            updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, ntfyEnabled: false } }));
            return;
          }
          const candidateTopic = ntfyTopicDraft.trim();
          if (!candidateTopic) {
            store.pushToast(isEn ? 'Enter a topic name before enabling ntfy push' : '请先填写订阅频道 (Topic) 后再开启 ntfy 推送');
            return;
          }
          const validated = validateNtfyServerUrl(ntfyServerDraft);
          if (!validated.ok) {
            store.pushToast(resolveNtfyInvalidUrlToast(isEn));
            return;
          }
          setNtfyDirty(false);
          updateUiPrefs((p) => ({
            ...p,
            notifications: {
              ...p.notifications,
              ntfyServer: validated.normalizedUrl,
              ntfyTopic: candidateTopic,
              ntfyToken: ntfyTokenDraft.trim(),
              ntfyEnabled: true,
            },
          }));
        }}
        onChangeServer={(v) => { setNtfyServerDraft(v); setNtfyDirty(true); }}
        onChangeTopic={(v) => { setNtfyTopicDraft(v); setNtfyDirty(true); }}
        onChangeToken={(v) => { setNtfyTokenDraft(v); setNtfyDirty(true); }}
        onSave={handleSaveNtfy}
        onSendTest={() => void handleSendTestPush('ntfy')}
      />
      </div>
    );
  }

  const channelStatus = resolveNotificationChannelStatus(
    prefs.notifications,
    store.settings,
    store.connectionMode === 'server-hub',
  );
  const { masterEnabled, ntfyConfigured, ntfyActive, fcmConfigured, fcmActive } = channelStatus;
  const effectivePermState: NotificationPermissionState = inTauriDesktop ? 'granted' : permState;
  const masterNotifChecked = resolveMasterNotificationChecked({
    masterEnabled,
    inTauriDesktop,
    effectivePermState,
    isAndroidBridge,
  });

  const masterNotifDetail = resolveMasterNotificationDetail({
    inTauriDesktop,
    showMobileOnly,
    effectivePermState,
    masterNotifChecked,
    isEn,
  });

  const replyDetail = showMobileOnly
    ? t.rowNotifyReplyDetail
    : (isEn ? 'Notify when a reply finishes while the window is in the background' : '窗口切至后台期间，任务完成时立即提醒');

  return (
    <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      <SettingsSection title={inTauriDesktop ? (isEn ? 'Desktop Alerts' : '桌面提醒') : t.secNotifications}>
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={inTauriDesktop ? (isEn ? 'Enable Desktop Alerts' : '开启桌面提醒') : (isEn ? 'Enable Notifications' : '开启通知')}
          detail={masterNotifDetail}
          checked={masterNotifChecked}
          onChange={(on) => void handleToggleMasterNotifications(on)}
        />
        {showMobileOnly || inTauriDesktop || effectivePermState === 'granted' || effectivePermState === 'prompt' || effectivePermState === 'blocked' ? (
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
                    onClick={() => void handleSendTestPush('main')}
                  >
                    <IconSend size={13} />
                    <span>{inTauriDesktop ? (isEn ? 'Test Alert' : '发送测试提醒') : (isEn ? 'Test Alert' : '发送测试通知')}</span>
                  </button>
                ) : effectivePermState !== 'unsupported' && (effectivePermState !== 'blocked' || isAndroidBridge) ? (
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
          title={isEn ? 'Task Error Alerts' : '任务失败提醒'}
          detail={isEn ? 'Alert when a local or remote run fails unexpectedly' : '本地或远端任务执行出错时立即提醒'}
          checked={masterNotifChecked && prefs.notifications.notifyErrors !== false}
          onChange={(on) => void handleSubNotifToggle('notifyErrors', on)}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconAlertFence size={15} />}
          title={t.rowNotifyBanner}
          detail={t.rowNotifyBannerDetail}
          checked={prefs.notifications.inAppBanner}
          onChange={(on) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, inAppBanner: on } }))}
        />
        {!showMobileOnly ? (
          <SettingsDesktopSoundRows baseId={baseId} prefs={prefs} updateUiPrefs={updateUiPrefs} isEn={isEn} />
        ) : null}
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
            onClick={() => { captureOpener(); setSubView('keepalive'); }}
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
              value={
                fcmActive
                  ? (isEn ? 'Enabled' : '已开启')
                  : (fcmConfigured && !masterEnabled ? (isEn ? 'Paused' : '已暂停') : (isEn ? 'Off' : '已关闭'))
              }
              badgeTone={fcmActive ? 'ok' : 'muted'}
              onClick={() => { captureOpener(); setSubView('fcm'); }}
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
          value={
            ntfyActive
              ? prefs.notifications.ntfyTopic.trim()
              : (ntfyConfigured && !masterEnabled ? (isEn ? 'Paused' : '已暂停') : (isEn ? 'Off' : '未开启'))
          }
          badgeTone={ntfyActive ? 'ok' : 'muted'}
          onClick={() => { captureOpener(); setSubView('ntfy'); }}
        />
      </SettingsSection>
    </div>
  );
}

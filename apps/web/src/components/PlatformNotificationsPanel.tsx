/**
 * Osmat Cloud Platform Web Push & In-App Notifications Panel (`PlatformNotificationsPanel.tsx`).
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { usePlatformGateway } from '../lib/platformGateway';
import {
  disablePlatformWebPush,
  enablePlatformWebPush,
  formatPlatformWebPushToast,
  inspectPlatformWebPush,
  type PlatformWebPushStatus,
} from '../lib/platformPush';
import type { OsmatUiPreferences } from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import { IconBell, IconShieldKey } from './Icons';
import { SettingsDivider, SettingsSection, SettingsSwitchRow } from './Primitives';

export function formatPlatformWebPushLabel(
  pushStatus: PlatformWebPushStatus | 'loading',
  isEn: boolean,
): string {
  if (pushStatus === 'loading') return isEn ? 'Checking…' : '检测中…';
  if (pushStatus === 'subscribed') return isEn ? 'Active on this browser' : '已在当前浏览器开启';
  if (pushStatus === 'denied') return isEn ? 'Blocked by browser' : '浏览器已拦截权限';
  if (pushStatus === 'disabled') return isEn ? 'Not enabled on server' : '服务端未配置 VAPID';
  if (pushStatus === 'unsupported') return isEn ? 'Unsupported browser' : '当前浏览器不支持';
  if (pushStatus === 'error') return isEn ? 'Status check failed, toggle to retry' : '状态检查失败，点击开关重试';
  return isEn ? 'Receive approval & reply alerts in background' : '工作站待审批或回复完成时发送浏览器推送';
}

export function PlatformNotificationsPanel({
  store,
  prefs,
  updateUiPrefs,
}: {
  store: OsmatProductStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const { account } = usePlatformGateway();
  const currentUserId = account?.user.user_id;
  const [pushStatus, setPushStatus] = useState<PlatformWebPushStatus | 'loading'>('loading');
  const [pushBusy, setPushBusy] = useState(false);
  const pushBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const userGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      userGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let active = true;
    userGenRef.current += 1;
    pushBusyRef.current = false;
    setPushBusy(false);
    setPushStatus('loading');
    void inspectPlatformWebPush(currentUserId).then((st) => { if (active) setPushStatus(st); });
    return () => { active = false; };
  }, [currentUserId]);

  const togglePush = async (next: boolean) => {
    if (pushBusyRef.current) return;
    pushBusyRef.current = true;
    setPushBusy(true);
    const gen = userGenRef.current;
    try {
      const result = next ? await enablePlatformWebPush(currentUserId) : await disablePlatformWebPush();
      if (!mountedRef.current || userGenRef.current !== gen) return;
      setPushStatus(result);
      store.pushToast(formatPlatformWebPushToast(result, next, isEn));
    } catch {
      if (!mountedRef.current || userGenRef.current !== gen) return;
      store.pushToast(isEn ? 'Failed to update push subscription' : '更新浏览器推送订阅失败');
    } finally {
      if (mountedRef.current && userGenRef.current === gen) {
        pushBusyRef.current = false;
        setPushBusy(false);
      }
    }
  };

  const pushLabel = formatPlatformWebPushLabel(pushStatus, isEn);
  const pushHelpDetail = formatPlatformWebPushLabel('unsubscribed', isEn);
  const pushDisabled = pushBusy || pushStatus === 'loading' || pushStatus === 'unsupported' || pushStatus === 'disabled';
  const showInlineStatus = pushStatus !== 'unsubscribed';
  const isAlertStatus = pushStatus === 'error' || pushStatus === 'denied';
  const isStatusRole = isAlertStatus || pushStatus === 'disabled' || pushStatus === 'unsupported';
  const statusToneClass = isAlertStatus
    ? ' is-alert'
    : pushStatus === 'subscribed'
      ? ' is-ok'
      : '';

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Browser Push' : '浏览器推送通知'}>
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={isEn ? 'Web Push Notifications' : '开启 Web Push 推送'}
          detail={pushHelpDetail}
          checked={pushStatus === 'subscribed'}
          disabled={pushDisabled}
          onChange={(next) => {
            if (pushDisabled) return;
            void togglePush(next);
          }}
        />
        {showInlineStatus ? (
          <p
            className={`platform-push-status${statusToneClass}`}
            role={isStatusRole ? 'status' : undefined}
          >
            {pushLabel}
          </p>
        ) : null}
      </SettingsSection>

      <SettingsSection title={isEn ? 'In-App Alerts' : '页面提醒偏好'}>
        <SettingsSwitchRow
          icon={<IconShieldKey size={15} />}
          title={isEn ? 'Approval & Question Banners' : '审批与提问顶部提醒'}
          checked={prefs.notifications.inAppBanner}
          onChange={(next) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, inAppBanner: next } }))}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={isEn ? 'Notify on Pending Approvals' : '等待审批时提醒'}
          checked={prefs.notifications.notifyApprovals}
          onChange={(next) => {
            updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, notifyApprovals: next } }));
            if (store.connectionMode === 'server-hub') {
              void store.updateSettings({ notifyApprovals: next });
            }
          }}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={isEn ? 'Notify on Task Completion' : '任务回复完成时提醒'}
          checked={prefs.notifications.notifyReplies}
          onChange={(next) => {
            updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, notifyReplies: next } }));
            if (store.connectionMode === 'server-hub') {
              void store.updateSettings({ notifyReplies: next });
            }
          }}
        />
      </SettingsSection>
    </div>
  );
}

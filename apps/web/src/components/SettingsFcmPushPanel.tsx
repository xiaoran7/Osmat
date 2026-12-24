/**
 * Osmat v2.6.0 — Firebase Cloud Messaging (FCM HTTP v1) Push Settings Sub-View (`SettingsFcmPushPanel.tsx`).
 * - Surfaces live server FCM readiness (`projectId`, registered Android devices) without exposing secrets.
 * - On Android edge builds, reads local FCM registration token via `OsmatAndroidBridge` and syncs it to the Hub.
 * - Supports one-click WeChat-style test push (`osmat_alerts_v3`) and device token management.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { FcmPushStatusResponse } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import {
  fetchAgentHubFcmStatus,
  registerAgentHubFcmToken,
  sendAgentHubFcmTestPush,
  unregisterAgentHubFcmToken,
  type AgentHubFcmStatusResponse,
} from '../lib/agenthubRemoteClient';
import {
  fetchFcmPushStatus,
  readAndroidFcmBridgeStatus,
  registerFcmDeviceToken,
  removeFcmDeviceToken,
  sendFcmPushNotification,
  type AndroidFcmBridgeStatus,
} from '../state/productConfigActions';
import { waitForAndroidFcmToken } from '../state/androidPushSync';
import {
  openBackgroundPowerSettingsAction,
  requestIgnoreBatteryOptimizationsAction,
  type OsmatUiPreferences,
} from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import {
  IconArrowLeft,
  IconCheck,
  IconClose,
  IconPhone,
  IconRefresh,
  IconSend,
} from './Icons';
import { HelpTip, SettingsDivider, SettingsSection, SettingsSwitchRow } from './Primitives';

export function SettingsFcmPushPanel({
  store,
  prefs,
  updateUiPrefs,
  onBack,
}: {
  store: OsmatProductStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  onBack: () => void;
}) {
  const baseId = useId().replace(/:/g, '');
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [status, setStatus] = useState<FcmPushStatusResponse | null>(null);
  const [ahFcmStatus, setAhFcmStatus] = useState<AgentHubFcmStatusResponse | null>(null);
  const [ahFcmConfigured, setAhFcmConfigured] = useState<boolean>(false);
  const [ahFcmBusy, setAhFcmBusy] = useState<boolean>(false);
  const syncingRef = useRef<boolean>(false);
  const testingRef = useRef<boolean>(false);
  const ahFcmBusyRef = useRef<boolean>(false);
  const [androidStatus, setAndroidStatus] = useState<AndroidFcmBridgeStatus | null>(() => readAndroidFcmBridgeStatus());
  const [loading, setLoading] = useState<boolean>(false);
  const [testing, setTesting] = useState<boolean>(false);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [manualToken, setManualToken] = useState<string>('');
  const [manualDeviceName, setManualDeviceName] = useState<string>('');

  const refreshAll = useCallback(async () => {
    setAndroidStatus(readAndroidFcmBridgeStatus());
    setLoading(true);
    try {
      const [hubFcm, ahFcm] = await Promise.all([
        store.connectionMode === 'server-hub' ? fetchFcmPushStatus() : Promise.resolve(null),
        store.connectionMode !== 'browser-local' ? fetchAgentHubFcmStatus().catch(() => null) : Promise.resolve(null),
      ]);
      if (hubFcm) setStatus(hubFcm);
      if (ahFcm?.ok && ahFcm.data) {
        setAhFcmConfigured(true);
        setAhFcmStatus(ahFcm.data);
      } else {
        setAhFcmConfigured(ahFcm?.errorCode !== 'AGENTHUB_NOT_CONFIGURED' && Boolean(ahFcm));
        if (!ahFcm?.ok) setAhFcmStatus(null);
      }
    } finally {
      setLoading(false);
    }
  }, [store.connectionMode]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleSyncAndroidDevice = async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const fresh = await waitForAndroidFcmToken(1_800);
      setAndroidStatus(fresh);
      if (!fresh?.hasToken || !fresh.token) {
        store.pushToast(
          isEn
            ? 'FCM token not ready yet — check network / Google Play Services and retry.'
            : '尚未获取到本机 FCM 令牌，请确认网络可用并稍后重试',
        );
        return;
      }
      const res = await registerFcmDeviceToken({
        token: fresh.token,
        deviceName: fresh.deviceName,
        platform: 'android',
        appVersion: fresh.appVersion,
      });
      if (res.ok && res.status) {
        setStatus(res.status);
        store.pushToast(isEn ? 'Synced Android FCM token to Osmat Hub' : '已将本机推送令牌同步至控制面');
      } else {
        store.pushToast(res.message || (isEn ? 'Failed to register FCM token' : '同步推送令牌失败'));
      }
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  };

  const handleRegisterManual = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (syncingRef.current) return;
    const cleanToken = manualToken.trim();
    if (!cleanToken) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const res = await registerFcmDeviceToken({
        token: cleanToken,
        deviceName: manualDeviceName.trim() || 'Android',
        platform: 'android',
      });
      if (res.ok && res.status) {
        setStatus(res.status);
        setManualToken('');
        setManualDeviceName('');
        store.pushToast(isEn ? 'Registered Android FCM device' : '已登记 Android 推送设备');
      } else {
        store.pushToast(res.message || (isEn ? 'Invalid FCM token' : '令牌格式无效或控制面未连接'));
      }
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  };

  const handleRemoveDevice = async (id: string) => {
    const res = await removeFcmDeviceToken(id);
    if (res.ok && res.status) {
      setStatus(res.status);
      store.pushToast(isEn ? 'Removed push device' : '已移除该推送设备');
    }
  };

  const handleTestPush = async () => {
    if (testingRef.current) return;
    testingRef.current = true;
    setTesting(true);
    try {
      const res = await sendFcmPushNotification({
        test: true,
        title: isEn ? 'Osmat Firebase Test' : 'Osmat 推送测试',
        body: isEn
          ? 'Firebase Cloud Messaging works (WeChat-style non-persistent alert).'
          : 'Firebase 手机推送已就绪（微信式非驻留弹窗提醒）。',
      });
      store.pushToast(res.message);
      await refreshAll();
    } finally {
      testingRef.current = false;
      setTesting(false);
    }
  };

  const resolveActivePhoneToken = async (): Promise<{ token: string; deviceLabel: string } | null> => {
    const manual = manualToken.trim();
    if (manual) {
      return { token: manual, deviceLabel: `Osmat · ${manualDeviceName.trim() || 'Android'}` };
    }
    const fresh = await waitForAndroidFcmToken(1_500);
    setAndroidStatus(fresh);
    if (fresh?.hasToken && fresh.token) {
      return { token: fresh.token, deviceLabel: `Osmat · ${fresh.deviceName || 'Android'}` };
    }
    return null;
  };

  const handleToggleAgentHubFcm = async (nextOn: boolean) => {
    if (ahFcmBusyRef.current) return;
    ahFcmBusyRef.current = true;
    setAhFcmBusy(true);
    try {
      const resolved = await resolveActivePhoneToken();
      if (nextOn) {
        if (!resolved) {
          store.pushToast(
            isEn
              ? 'No Android FCM token available yet. Open on Android or enter a manual token first.'
              : '未检测到本机 FCM 令牌，请在 Android 端打开或先填写设备令牌',
          );
          return;
        }
        const res = await registerAgentHubFcmToken({
          token: resolved.token,
          device_label: resolved.deviceLabel,
          platform: 'android',
        });
        if (res.ok && res.data) {
          updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, agentHubFcmEnabled: true } }));
          setAhFcmStatus({ enabled: res.data.enabled, registered_devices: res.data.registered_devices });
          store.pushToast(isEn ? 'Subscribed to AgentHub Gateway FCM push' : '已开启 AgentHub 远端工作站推送');
        } else {
          store.pushToast(res.errorMessage || (isEn ? 'Failed to register with AgentHub Gateway' : '注册至 AgentHub 网关失败'));
        }
      } else {
        if (resolved) {
          const res = await unregisterAgentHubFcmToken(resolved.token);
          if (res.ok && res.data) {
            setAhFcmStatus((prev) => ({
              enabled: prev?.enabled ?? true,
              registered_devices: res.data!.registered_devices,
            }));
          }
        }
        updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, agentHubFcmEnabled: false } }));
        store.pushToast(isEn ? 'Unsubscribed Osmat from AgentHub Gateway FCM push' : '已关闭并注销 AgentHub 远端推送');
      }
    } finally {
      ahFcmBusyRef.current = false;
      setAhFcmBusy(false);
    }
  };

  const handleAgentHubFcmTest = async () => {
    if (ahFcmBusyRef.current) return;
    ahFcmBusyRef.current = true;
    setAhFcmBusy(true);
    try {
      const res = await sendAgentHubFcmTestPush();
      if (res.ok && res.data?.ok) {
        store.pushToast(
          isEn
            ? `AgentHub test push delivered (${res.data.sent ?? 1} device)`
            : `已发送 AgentHub 测试推送（送达 ${res.data.sent ?? 1} 台设备）`,
        );
      } else {
        store.pushToast(res.errorMessage || (isEn ? 'AgentHub FCM test failed' : 'AgentHub 测试推送失败，请确认网关已开启 FCM 并已登记设备'));
      }
      await refreshAll();
    } finally {
      ahFcmBusyRef.current = false;
      setAhFcmBusy(false);
    }
  };

  return (
    <div className="settings-pane-stack">
      <div className="settings-sub-back-bar">
        <button type="button" className="btn btn-compact btn-subtle" onClick={onBack}>
          <IconArrowLeft size={14} />
          <span>{isEn ? 'Back to Notifications' : '返回通知与提醒'}</span>
        </button>
        <strong>{isEn ? 'Firebase Mobile Push (FCM)' : 'Firebase 手机推送 (FCM)'}</strong>
      </div>

      <SettingsSection title={isEn ? 'FCM HTTP v1 Push Channel' : 'Firebase 推送通道 (FCM HTTP v1)'}>
        <SettingsSwitchRow
          title={isEn ? 'Enable Firebase Mobile Push' : '启用 Firebase 手机推送'}
          detail={
            isEn
              ? 'Send WeChat-style heads-up alerts (osmat_alerts_v3) to your registered Android phone when replies or approvals arrive.'
              : '收到回复完成或审批提醒时，通过 FCM 直接向已注册手机推送非驻留弹窗通知（无需常驻后台通知栏）。'
          }
          checked={
            store.connectionMode === 'server-hub'
              ? store.settings.fcmEnabled !== false
              : prefs.notifications.fcmEnabled !== false
          }
          onChange={(on) => {
            updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, fcmEnabled: on } }));
            if (store.connectionMode === 'server-hub') {
              void store.updateSettings({ fcmEnabled: on });
            }
          }}
        />
        <SettingsDivider />

        <div className="settings-inline-pad settings-inline-form">
          <div className="settings-status-banner">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className={`pill ${status?.configured ? 'pill-ok' : 'pill-warn'}`}>
                {status?.configured
                  ? (isEn ? `Ready · ${status.projectId}` : `服务账号已就绪 · ${status.projectId}`)
                  : store.connectionMode !== 'server-hub'
                    ? (isEn ? 'Local Hub Offline' : '本机控制面未连接')
                    : (isEn ? 'Service Account Missing' : '未检测到服务账号')}
              </span>
              <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
                {isEn
                  ? `${status?.deviceCount ?? 0} registered device(s)`
                  : `已登记 ${status?.deviceCount ?? 0} 台手机设备`}
              </span>
            </span>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={loading}
              onClick={() => void refreshAll()}
            >
              <IconRefresh size={13} className={loading ? 'is-spinning' : undefined} />
              <span>{isEn ? 'Refresh' : '刷新'}</span>
            </button>
          </div>

          {androidStatus ? (
            <div className="local-int-card">
              <div className="local-int-card-head">
                <div className="local-int-title-wrap">
                  <span className="local-int-icon"><IconPhone size={15} /></span>
                  <div className="local-int-name-col">
                    <strong>{androidStatus.deviceName}</strong>
                    <small className="muted-text mono">
                      {androidStatus.hasToken
                        ? androidStatus.tokenPreview
                        : androidStatus.configured
                          ? (isEn ? 'Fetching FCM token…' : '等待获取 FCM 令牌…')
                          : (isEn ? 'APK built without google-services.json' : '当前安装包未内置 google-services.json')}
                    </small>
                  </div>
                </div>
                <span className={`pill ${androidStatus.hasToken ? 'pill-ok' : 'pill-muted'}`}>
                  {androidStatus.hasToken ? (isEn ? 'Token Ready' : '令牌就绪') : (isEn ? 'Pending' : '待获取')}
                </span>
              </div>
              {store.connectionMode === 'android-standalone' ? (
                <p className="muted-text" style={{ margin: '0 0 8px', fontSize: 12 }}>
                  {isEn
                    ? 'Running in standalone phone mode: on-device tasks use local notifications directly. To receive remote Hub FCM pushes, point Connection -> Custom Hub URL to your server or use the cloud push toggle above.'
                    : '当前为手机本地独立运行模式：端侧任务直接使用本机通知提醒。如需接收自建控制面远程 FCM 推送，请在「连接」页配置远端控制面地址，或开启上方云端推送通道。'}
                </p>
              ) : null}
              <div className="local-int-card-actions">
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  disabled={syncing || store.connectionMode !== 'server-hub'}
                  onClick={() => void handleSyncAndroidDevice()}
                >
                  <IconCheck size={13} />
                  <span>{syncing ? (isEn ? 'Syncing…' : '同步中…') : (isEn ? 'Sync This Phone' : '刷新并同步本机令牌')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  onClick={() => {
                    if (!openBackgroundPowerSettingsAction()) {
                      store.pushToast(isEn ? 'Open Battery → Background Power settings' : '请在系统电池设置中开启允许后台高耗电');
                    }
                  }}
                >
                  <span>{isEn ? 'Background Power' : '后台耗电管理'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  onClick={() => {
                    if (!requestIgnoreBatteryOptimizationsAction()) {
                      store.pushToast(isEn ? 'Allow Unrestricted Battery in App Info' : '请在系统应用信息中允许忽略电池优化');
                    }
                  }}
                >
                  <span>{isEn ? 'Battery Whitelist' : '电池白名单'}</span>
                </button>
              </div>
            </div>
          ) : null}

          {status && status.devices.length > 0 ? (
            <div className="local-int-settings-list">
              {status.devices.map((dev) => (
                <div key={dev.id} className="local-int-card">
                  <div className="local-int-card-head">
                    <div className="local-int-title-wrap">
                      <span className="local-int-icon"><IconPhone size={15} /></span>
                      <div className="local-int-name-col">
                        <strong>{dev.deviceName}</strong>
                        <small className="muted-text mono">{dev.tokenPreview}</small>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="remote-search-clear"
                      aria-label={isEn ? 'Remove device' : '移除设备'}
                      onClick={() => void handleRemoveDevice(dev.id)}
                    >
                      <IconClose size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <form onSubmit={(e) => void handleRegisterManual(e)} className="settings-inline-form">
            <div className="settings-two-col">
              <div className="settings-form-field">
                <label htmlFor={`${baseId}-fcm-name`}>{isEn ? 'Device Label' : '设备名称'}</label>
                <div className="field-shell">
                  <input
                    id={`${baseId}-fcm-name`}
                    type="text"
                    className="field-input"
                    placeholder={isEn ? 'e.g. My Android Phone' : '例如 我的手机'}
                    value={manualDeviceName}
                    onChange={(e) => setManualDeviceName(e.target.value)}
                  />
                </div>
              </div>
              <div className="settings-form-field">
                <label htmlFor={`${baseId}-fcm-tok`}>{isEn ? 'Manual FCM Token (Optional)' : '手动登记 FCM 令牌（可选）'}</label>
                <div className="field-shell">
                  <input
                    id={`${baseId}-fcm-tok`}
                    type="text"
                    className="field-input mono"
                    placeholder="fcm_device_token…"
                    value={manualToken}
                    onChange={(e) => setManualToken(e.target.value)}
                  />
                </div>
              </div>
            </div>
            <div className="settings-inline-actions">
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={testing || !status?.configured || (status?.deviceCount ?? 0) === 0}
                onClick={() => void handleTestPush()}
              >
                <IconSend size={13} />
                <span>{testing ? (isEn ? 'Sending…' : '推送中…') : (isEn ? 'Send Firebase Test Push' : '发送 Firebase 测试推送')}</span>
              </button>
              <button
                type="submit"
                className="btn btn-compact btn-primary"
                disabled={syncing || !manualToken.trim() || store.connectionMode !== 'server-hub'}
              >
                <IconCheck size={14} />
                <span>{isEn ? 'Register Device' : '登记推送设备'}</span>
              </button>
            </div>
          </form>
        </div>
      </SettingsSection>

      <SettingsSection title={isEn ? 'AgentHub Remote Workstation Push' : 'AgentHub 远端工作站推送'}>
        <SettingsSwitchRow
          title={isEn ? 'Receive AgentHub Gateway FCM Push' : '同步接收 AgentHub 远端推送'}
          detail={
            isEn
              ? 'Opt-in only: if the standalone AgentHub Android app is installed on this phone, keep only one enabled to avoid duplicate alerts.'
              : '默认关闭防重响：若手机同时安装了 AgentHub 客户端，请仅保留一端开启。'
          }
          checked={Boolean(prefs.notifications.agentHubFcmEnabled)}
          onChange={(on) => {
            if (ahFcmBusy) return;
            if (!ahFcmConfigured) {
              store.pushToast(isEn ? 'Bind an AgentHub Gateway in Account & Models first.' : '请先在「账号与模型」绑定 AgentHub 网关');
              return;
            }
            void handleToggleAgentHubFcm(on);
          }}
        />
        <SettingsDivider />
        <div className="settings-inline-pad settings-inline-form">
          <div className="settings-status-banner">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className={`pill ${ahFcmStatus?.enabled ? 'pill-ok' : 'pill-muted'}`}>
                {!ahFcmConfigured
                  ? (isEn ? 'AgentHub Not Bound' : '未绑定 AgentHub 网关')
                  : ahFcmStatus?.enabled
                    ? (isEn ? 'Gateway FCM Ready' : '网关 FCM 已就绪')
                    : (isEn ? 'Gateway FCM Disabled' : '网关未启用 FCM')}
              </span>
              {ahFcmStatus ? (
                <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
                  {isEn
                    ? `${ahFcmStatus.registered_devices} device(s) on gateway`
                    : `网关已登记 ${ahFcmStatus.registered_devices} 台设备`}
                </span>
              ) : null}
              <HelpTip
                label={isEn ? 'About AgentHub FCM deduplication' : '关于 AgentHub 推送防重'}
                content={
                  isEn
                    ? 'Registers this phone token to /v3/remote/push/fcm/register on your bound AgentHub Gateway and unregisters automatically when switched off. Approval/question cancellations clear heads-up alerts automatically.'
                    : '开启后向已绑定的 AgentHub 网关调用 /v3/remote/push/fcm/register 注册令牌，关闭时自动注销；审批/提问已处理时自动撤回手机通知栏弹窗。'
                }
              />
            </span>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={ahFcmBusy || !ahFcmStatus?.enabled || ahFcmStatus.registered_devices === 0}
              onClick={() => void handleAgentHubFcmTest()}
            >
              <IconSend size={13} />
              <span>{isEn ? 'Test Gateway Push' : '测试 AgentHub 推送'}</span>
            </button>
          </div>
        </div>
      </SettingsSection>
    </div>
  );
}

/**
 * Osmat v2.7.0 — Multi-Level Android Background Keep-Alive & Power Protection Sub-Panel (`SettingsKeepAliveSubPanel.tsx`).
 * Preserves OEM power/Doze/auto-start jumpers while defaulting persistent ForegroundService keep-alive OFF
 * so users receive WeChat-style heads-up alerts with ringtone and zero permanent status-bar icon.
 * Author: Tanner
 */
import { useI18n } from '../i18n/messages';
import {
  openAutoStartSettingsAction,
  openBackgroundPowerSettingsAction,
  requestIgnoreBatteryOptimizationsAction,
} from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import { IconAlertFence, IconArrowLeft, IconBell, IconPhone, IconShieldKey } from './Icons';
import { SettingsDivider, SettingsNavRow, SettingsSection, SettingsSwitchRow } from './Primitives';

export interface SettingsKeepAliveSubPanelProps {
  store: OsmatProductStore;
  persistentKeepAlive: boolean;
  onTogglePersistentKeepAlive: (enabled: boolean) => void;
  batteryIgnored: boolean | null;
  onBack: () => void;
}

export function SettingsKeepAliveSubPanel({
  store,
  persistentKeepAlive,
  onTogglePersistentKeepAlive,
  batteryIgnored,
  onBack,
}: SettingsKeepAliveSubPanelProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';

  return (
    <div className="settings-pane-stack">
      <div className="settings-sub-back-bar">
        <button type="button" className="btn btn-compact btn-subtle" onClick={onBack}>
          <IconArrowLeft size={14} />
          <span>{isEn ? 'Back to Notifications' : '返回通知与保活'}</span>
        </button>
        <strong>{isEn ? 'Background Keep-Alive & Power' : '后台保活与防杀保护'}</strong>
      </div>

      <SettingsSection title={isEn ? 'Optional Persistent Notification' : '可选前台常驻保活'}>
        <SettingsSwitchRow
          icon={<IconAlertFence size={15} />}
          title={isEn ? 'Persistent Background Bar (Optional)' : '常驻通知栏保活（默认关闭）'}
          detail={
            isEn
              ? 'Off by default for WeChat-style heads-up banners & ringtone with zero persistent notification. Only enable if your network cannot receive push notifications.'
              : '默认关闭：使用微信式弹窗横幅与提示铃声，不在通知栏常驻占位；仅在无法收到系统推送的弱网环境下按需开启。'
          }
          checked={persistentKeepAlive}
          onChange={onTogglePersistentKeepAlive}
        />
      </SettingsSection>

      <SettingsSection title={isEn ? 'ROM Power & Auto-Start Whitelist' : '系统省电与自启动白名单'}>
        <SettingsNavRow
          icon={<IconShieldKey size={15} />}
          title={isEn ? 'Ignore Battery Optimizations' : '忽略电池优化（Doze 白名单）'}
          detail={
            isEn
              ? 'Exempt Osmat from Android Doze standby throttling'
              : '将 Osmat 加入 Android 系统电池白名单，防止熄屏休眠截断连接与提醒'
          }
          value={batteryIgnored === true ? (isEn ? 'Allowed' : '已放行') : (isEn ? 'Enable' : '去放行')}
          badgeTone={batteryIgnored === true ? 'ok' : 'warn'}
          onClick={() => {
            const ok = requestIgnoreBatteryOptimizationsAction();
            if (!ok) {
              store.pushToast(
                isEn
                  ? 'Open Android Settings -> Apps -> Osmat -> Battery -> Unrestricted'
                  : '请在系统设置 -> 应用管理 -> Osmat -> 电池中设为"不限制"',
              );
            }
          }}
        />
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconPhone size={15} />}
          title={isEn ? 'Background Power Management' : '后台耗电管理（允许后台高耗电）'}
          detail={
            isEn
              ? 'Jump straight to OriginOS / MIUI / ColorOS / HarmonyOS background power settings'
              : '直达系统后台耗电管理页，为 Osmat 开启"允许后台高耗电"（建议同时为代理软件开启）'
          }
          value={isEn ? 'Open' : '去设置'}
          badgeTone="muted"
          onClick={() => {
            const ok = openBackgroundPowerSettingsAction();
            if (!ok) {
              store.pushToast(
                isEn
                  ? 'Open System Settings -> Battery -> Background Power Consumption Management'
                  : '请前往系统设置 -> 电池 -> 后台耗电管理，开启 Osmat 允许后台高耗电',
              );
            }
          }}
        />
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconBell size={15} />}
          title={isEn ? 'Auto-Start & Associated Launch' : '自启动与关联启动管理'}
          detail={
            isEn
              ? 'Allow system services to wake Osmat cleanly after network switches or standby'
              : '允许自启动及被系统服务关联唤醒，切网或息屏后不断连、不漏消息'
          }
          value={isEn ? 'Open' : '去开启'}
          badgeTone="muted"
          onClick={() => {
            const ok = openAutoStartSettingsAction();
            if (!ok) {
              store.pushToast(
                isEn
                  ? 'Open System Settings -> Apps -> Osmat -> Auto-start / Permissions'
                  : '请在系统应用权限中开启 Osmat 自启动与关联启动',
              );
            }
          }}
        />
      </SettingsSection>
    </div>
  );
}

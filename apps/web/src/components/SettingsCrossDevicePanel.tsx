/**
 * Osmat v2.6.4 — Cross-Device Control Tools & Remote Control Settings (`SettingsCrossDevicePanel.tsx`).
 * - Mobile Osmat: toggle native tools that operate same-account online PCs running Osmat.
 * - Desktop Osmat: toggle native tools that operate same-account online Android phones running Osmat.
 * - Remote Control reuses `osmat-runner` & `AgentHub` authenticated channel (zero third-party names).
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { buildDeviceDisplayLabelMap, buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import { DEFAULT_UI_PREFS, type OsmatCrossDevicePrefs, type OsmatUiPreferences } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { IconArrowLeft, IconMonitor, IconPhone, IconShieldKey } from './Icons';
import { SettingsDivider, SettingsInfoRow, SettingsSection, SettingsSwitchRow } from './Primitives';

export interface SettingsCrossDevicePanelProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  isMobile?: boolean;
  onBack: () => void;
}

export function SettingsCrossDevicePanel({
  store,
  agentHub,
  prefs,
  updateUiPrefs,
  isMobile = false,
  onBack,
}: SettingsCrossDevicePanelProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const isMobileHost = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const cross: OsmatCrossDevicePrefs = {
    ...DEFAULT_UI_PREFS.crossDevice!,
    ...(prefs.crossDevice ?? {}),
  };

  const [onlinePhones, setOnlinePhones] = useState<Array<{ id: string; name: string; online: boolean }>>([]);
  const patchSeqRef = useRef(0);

  useEffect(() => {
    let alive = true;
    const cfgUrl = resolveHubApiUrl('/v1/cross-device/config');
    void fetch(cfgUrl, withAndroidLoopbackAuth(cfgUrl))
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; config?: Partial<OsmatCrossDevicePrefs> } | null) => {
        if (!alive || !data?.config || typeof data.config !== 'object') return;
        const cfg = data.config;
        updateUiPrefs((prev) => ({
          ...prev,
          crossDevice: {
            ...DEFAULT_UI_PREFS.crossDevice!,
            ...(prev.crossDevice ?? {}),
            ...(typeof cfg.enablePcControlTools === 'boolean' ? { enablePcControlTools: cfg.enablePcControlTools } : {}),
            ...(typeof cfg.enablePhoneControlTools === 'boolean' ? { enablePhoneControlTools: cfg.enablePhoneControlTools } : {}),
            ...(typeof cfg.allowRemoteDeviceControl === 'boolean' ? { allowRemoteDeviceControl: cfg.allowRemoteDeviceControl } : {}),
            ...(typeof cfg.reuseRunnerForRemoteControl === 'boolean' ? { reuseRunnerForRemoteControl: cfg.reuseRunnerForRemoteControl } : {}),
          },
        }));
      })
      .catch(() => {});

    const peersUrl = resolveHubApiUrl('/v1/cross-device/peers');
    void fetch(peersUrl, withAndroidLoopbackAuth(peersUrl))
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { phones?: Array<{ id: string; name: string; online: boolean }> } | null) => {
        if (!alive || !data || !Array.isArray(data.phones)) return;
        setOnlinePhones(data.phones.filter((p) => p.online));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [updateUiPrefs]);

  const patchCross = async (patch: Partial<OsmatCrossDevicePrefs>, toastText: string) => {
    const seq = ++patchSeqRef.current;
    const prevCross = cross;
    const nextMerged = { ...cross, ...patch };
    updateUiPrefs((prev) => ({
      ...prev,
      crossDevice: {
        ...DEFAULT_UI_PREFS.crossDevice!,
        ...(prev.crossDevice ?? {}),
        ...patch,
      },
    }));
    const cfgUrl = resolveHubApiUrl('/v1/cross-device/config');
    try {
      const res = await fetch(
        cfgUrl,
        withAndroidLoopbackAuth(cfgUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(nextMerged),
        }),
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
        if (patchSeqRef.current === seq) {
          updateUiPrefs((prev) => ({ ...prev, crossDevice: prevCross }));
        }
        store.pushToast(
          errBody?.message ||
            errBody?.error ||
            (isEn ? `Failed to save cross-device setting (HTTP ${res.status})` : `保存跨端配置失败 (HTTP ${res.status})`),
        );
        return;
      }
      const savedBody = (await res.json().catch(() => null)) as { config?: Partial<OsmatCrossDevicePrefs> } | null;
      if (patchSeqRef.current === seq && savedBody?.config && typeof savedBody.config === 'object') {
        const cfg = savedBody.config;
        updateUiPrefs((prev) => ({
          ...prev,
          crossDevice: {
            ...nextMerged,
            ...(typeof cfg.enablePcControlTools === 'boolean' ? { enablePcControlTools: cfg.enablePcControlTools } : {}),
            ...(typeof cfg.enablePhoneControlTools === 'boolean' ? { enablePhoneControlTools: cfg.enablePhoneControlTools } : {}),
            ...(typeof cfg.allowRemoteDeviceControl === 'boolean' ? { allowRemoteDeviceControl: cfg.allowRemoteDeviceControl } : {}),
            ...(typeof cfg.reuseRunnerForRemoteControl === 'boolean' ? { reuseRunnerForRemoteControl: cfg.reuseRunnerForRemoteControl } : {}),
          },
        }));
      }
      store.pushToast(toastText);
    } catch (err) {
      if (patchSeqRef.current === seq) {
        updateUiPrefs((prev) => ({ ...prev, crossDevice: prevCross }));
      }
      const msg = err instanceof Error ? err.message : '';
      store.pushToast(
        msg
          ? (isEn ? `Failed to save cross-device setting: ${msg}` : `保存跨端配置失败：${msg}`)
          : (isEn ? 'Failed to save cross-device setting' : '保存跨端配置失败，请检查本机服务连接'),
      );
    }
  };

  const onlineRunners = useMemo(
    () => (agentHub?.runners ?? []).filter((r) => r.online),
    [agentHub?.runners],
  );
  const onlineRunnerLabels = useMemo(
    () => buildRunnerDeviceLabelMap(onlineRunners, isEn, agentHub?.verifiedLocalRunnerId),
    [onlineRunners, agentHub?.verifiedLocalRunnerId, isEn],
  );
  const onlinePhoneLabels = useMemo(
    () => buildDeviceDisplayLabelMap(onlinePhones.map((p) => ({ id: p.id, name: p.name }))),
    [onlinePhones],
  );

  return (
    <div className="settings-pane-stack">
      <div className="settings-sub-back-bar">
        <button type="button" className="btn btn-compact btn-subtle" onClick={onBack}>
          <IconArrowLeft size={14} />
          <span>{isEn ? 'Back to Plugins & Devices' : '返回执行器与插件'}</span>
        </button>
        <strong>{isEn ? 'Cross-Device & Remote Control' : '跨端互控与远程操控'}</strong>
      </div>

      <SettingsSection title={isMobileHost ? (isEn ? 'Phone -> PC Native Tools' : '手机操控同账号电脑（内置工具）') : (isEn ? 'PC -> Phone Native Tools' : '电脑操控同账号手机（内置工具）')}>
        {isMobileHost ? (
          <>
            <SettingsSwitchRow
              icon={<IconMonitor size={15} />}
              title={isEn ? 'Enable Same-Account PC Control Tools' : '启用操控同账号电脑工具'}
              detail={
                isEn
                  ? 'Let mobile Osmat inspect hardware, dispatch commands, and interact with your online PCs running Osmat under the same AgentHub account.'
                  : '开启后，手机端 Osmat 对话可直接调用内置工具查看同账号在线电脑状态、执行工作站命令或发起交互操作（受安全门禁保护）。'
              }
              checked={cross.enablePcControlTools}
              onChange={(on) =>
                void patchCross(
                  { enablePcControlTools: on },
                  on ? (isEn ? 'PC control tools enabled' : '已开启操控同账号电脑工具') : (isEn ? 'PC control tools disabled' : '已关闭操控同账号电脑工具'),
                )
              }
            />
            <SettingsDivider />
            <SettingsSwitchRow
              icon={<IconShieldKey size={15} />}
              title={isEn ? 'Allow Same-Account PCs to Control This Phone' : '允许同账号电脑操控本机手机'}
              detail={
                isEn
                  ? 'Register this phone as a guarded mobile node so desktop Osmat can observe UI, launch apps, or run Termux tasks (payment/PIN screens remain hard-blocked).'
                  : '开启后，同账号电脑端 Osmat 可受控调用本机屏幕观察、应用拉起与内置 Termux 工具（支付与密码界面始终硬件熔断拦截）。'
              }
              checked={cross.allowRemoteDeviceControl}
              onChange={(on) =>
                void patchCross(
                  { allowRemoteDeviceControl: on },
                  on ? (isEn ? 'Desktop control of this phone enabled' : '已允许同账号电脑受控操作本机') : (isEn ? 'Desktop control of this phone paused' : '已暂停同账号电脑操作本机'),
                )
              }
            />
          </>
        ) : (
          <>
            <SettingsSwitchRow
              icon={<IconPhone size={15} />}
              title={isEn ? 'Enable Same-Account Phone Control Tools' : '启用操控同账号手机工具'}
              detail={
                isEn
                  ? 'Let desktop Osmat observe screens, tap/type via guarded UI actions, launch apps, and run Termux tools on your online Android phones running Osmat.'
                  : '开启后，电脑端 Osmat 对话可直接调用内置工具操控登录同一账号的在线手机（屏幕观察、安全点击、拉起应用与内置终端）。'
              }
              checked={cross.enablePhoneControlTools}
              onChange={(on) =>
                void patchCross(
                  { enablePhoneControlTools: on },
                  on ? (isEn ? 'Phone control tools enabled' : '已开启操控同账号手机工具') : (isEn ? 'Phone control tools disabled' : '已关闭操控同账号手机工具'),
                )
              }
            />
            <SettingsDivider />
            <SettingsSwitchRow
              icon={<IconShieldKey size={15} />}
              title={isEn ? 'Allow Same-Account Phones to Control This PC' : '允许同账号手机操控本机电脑'}
              detail={
                isEn
                  ? 'Expose guarded PC status, command execution, and desktop interaction via local osmat-runner (password vaults & UAC prompts remain hard-blocked).'
                  : '通过本机 osmat-runner 向同账号手机开放受控系统状态、命令与桌面交互工具（密码库与系统提权窗口始终拦截）。'
              }
              checked={cross.allowRemoteDeviceControl}
              onChange={(on) =>
                void patchCross(
                  { allowRemoteDeviceControl: on },
                  on ? (isEn ? 'Mobile control of this PC enabled' : '已允许同账号手机受控操作本机电脑') : (isEn ? 'Mobile control of this PC paused' : '已暂停同账号手机操作本机电脑'),
                )
              }
            />
          </>
        )}
      </SettingsSection>

      <SettingsSection title={isEn ? 'Remote Control Channel' : '远程操控通道'}>
        <SettingsSwitchRow
          icon={<IconMonitor size={15} />}
          title={isEn ? 'Reuse osmat-runner Channel for Remote Control' : '远程操控默认复用 osmat-runner 通道'}
          detail={
            isEn
              ? 'Reuse the same AgentHub account and osmat-runner public tunnel directly without extra pairing or PINs.'
              : '直接复用 AgentHub 同一账号与本机 osmat-runner 公网通道建立远程操控，无需单独配置地址、设备码或密码。'
          }
          checked={cross.reuseRunnerForRemoteControl}
          onChange={(on) =>
            void patchCross(
              { reuseRunnerForRemoteControl: on },
              on ? (isEn ? 'Remote Control linked to osmat-runner' : '远程操控已设为优先复用 osmat-runner 通道') : (isEn ? 'Manual route fallback active' : '已切回手动自定义远控路由'),
            )
          }
        />
        <SettingsDivider />
        <SettingsInfoRow
          title={isEn ? 'Online Same-Account PCs' : '当前同账号在线电脑'}
          value={
            onlineRunners.length > 0
              ? onlineRunners.map((r) => onlineRunnerLabels.get(r.id) ?? (r.deviceName || r.id)).join(' · ')
              : (isEn ? 'None online yet' : '暂无在线工作站')
          }
        />
        <SettingsDivider />
        <SettingsInfoRow
          title={isEn ? 'Online Same-Account Phones' : '当前同账号在线手机'}
          value={
            onlinePhones.length > 0
              ? onlinePhones.map((p) => onlinePhoneLabels.get(p.id) ?? (p.name || p.id)).join(' · ')
              : (isEn ? 'None online yet' : '暂无在线手机节点')
          }
        />
      </SettingsSection>
    </div>
  );
}

/**
 * Osmat v2.5.7 — Multi-Level Plugins (Runner, Magpie + Inline Telemetry, Dovet) & Desktop/System Panels (`SettingsPluginsAndSystemPanels.tsx`).
 * Zero exposed sprawling plugin forms on entry and zero floating BottomSheet popups.
 * Author: Tanner
 */
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import {
  evaluateShizukuDisarmOutcome,
  parseBridgeEmergencyStopResult,
  resolveShizukuViewState,
  subscribeShizukuApprovalEvents,
} from '../state/androidShizukuControl';
import {
  getDesktopOsmatRunnerStatus,
  isMobilePlatformContext,
  setDesktopLaunchAtLogin,
  setDesktopRunnerAutoStart,
} from '../utils/tauriHostBridge';
import { AgentHubRunnerSidecarCard } from './AgentHubRunnerSidecarCard';
import { ContextHostTelemetryCard } from './ContextHostTelemetryCard';
import { DovetPluginSheet } from './DovetPluginSheet';
import {
  IconArrowLeft,
  IconDovet,
  IconHistory,
  IconMonitor,
  IconPhone,
  IconPlug,
  IconPlugins,
  IconShieldKey,
  IconSliders,
  IconSpark,
} from './Icons';
import { MagpiePluginSheet } from './MagpiePluginSheet';
import {
  SegmentedControl,
  SettingsDivider,
  SettingsFieldRow,
  SettingsInfoRow,
  SettingsNavRow,
  SettingsSection,
  SettingsSwitchRow,
  registerOverlayBackHandler,
} from './Primitives';
import { SettingsCrossDevicePanel } from './SettingsCrossDevicePanel';
import { SettingsBotsPanel } from './SettingsBotsPanel';
import { SettingsSchedulesPanel } from './SettingsSchedulesPanel';
import { SettingsLocalMcpPanel } from './SettingsLocalMcpPanel';
import { SettingsBackupCard } from './SettingsBackupCard';
import { ClientUpdateRow } from './ClientUpdateRow';

const MagpieTelemetrySheet = lazy(() =>
  import('./MagpieTelemetrySheet').then((m) => ({ default: m.MagpieTelemetrySheet })),
);

export type PluginSubView = 'root' | 'host-status' | 'runner' | 'cross-device' | 'local-mcp' | 'magpie' | 'magpie-telemetry' | 'dovet' | 'schedules' | 'bots';

interface AndroidSettingsBridge {
  openPowerWhitelistSettings?: () => boolean;
  requestShizukuPermission?: () => boolean;
  requestBiometricApproval?: (action: string, toolName: string, callId: string) => string;
  emergencyStopShizuku?: () => string | boolean;
}

const getBridge = (): AndroidSettingsBridge | undefined =>
  typeof window !== 'undefined'
    ? (window as unknown as { OsmatAndroidBridge?: AndroidSettingsBridge }).OsmatAndroidBridge
    : undefined;

export function SettingsPluginsPanel({
  store,
  agentHub,
  magpiePlugin,
  dovetPlugin,
  remoteDesktop,
  prefs = DEFAULT_UI_PREFS,
  updateUiPrefs,
  isMobile = false,
  onOpenDovetStage,
  onOpenLocalSession,
  settingsOpen = true,
  initialSubView,
  initialSubViewSeq = 0,
}: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  remoteDesktop?: RemoteDesktopStore;
  prefs?: OsmatUiPreferences;
  updateUiPrefs?: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  isMobile?: boolean;
  onOpenDovetStage?: () => void;
  onOpenLocalSession?: (sessionId: string) => void;
  settingsOpen?: boolean;
  initialSubView?: PluginSubView;
  initialSubViewSeq?: number;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const isAndroidHost =
    store.hostCapabilities.platform === 'android' || store.connectionMode === 'android-standalone';
  const isMobileHost = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const [subView, setSubView] = useState<PluginSubView>(() =>
    isAndroidHost && initialSubView === 'runner' ? 'root' : (initialSubView ?? 'root'),
  );
  const [runnerParent, setRunnerParent] = useState<PluginSubView>('root');

  useEffect(() => {
    if (!settingsOpen && subView !== 'root') {
      setSubView('root');
    }
  }, [settingsOpen, subView]);

  useEffect(() => {
    if (initialSubView && initialSubViewSeq > 0) {
      setRunnerParent('root');
      setSubView(isAndroidHost && initialSubView === 'runner' ? 'root' : initialSubView);
    }
  }, [initialSubView, initialSubViewSeq, isAndroidHost]);

  useEffect(() => {
    if (isAndroidHost && subView === 'runner') {
      setSubView('root');
    }
  }, [isAndroidHost, subView]);

  useEffect(() => {
    if (!settingsOpen || subView === 'root') return;
    return registerOverlayBackHandler(() => {
      setSubView(subView === 'magpie-telemetry' ? 'magpie' : subView === 'runner' ? runnerParent : 'root');
    });
  }, [settingsOpen, subView, runnerParent]);

  if (subView === 'host-status') {
    return (
      <div className="settings-pane-stack">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSubView('root')}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Plugins' : '返回执行器与设备'}</span>
          </button>
          <strong>{isEn ? 'PC & Workstation Status' : '本机电脑与工作站状态'}</strong>
        </div>
        <ContextHostTelemetryCard
          store={store}
          agentHub={agentHub}
          remoteDesktop={remoteDesktop}
          variant="spacious"
          onOpenAgentHubRunner={!isAndroidHost ? () => { setRunnerParent('host-status'); setSubView('runner'); } : undefined}
        />
      </div>
    );
  }

  if (subView === 'schedules' || subView === 'bots') {
    const Panel = subView === 'bots' ? SettingsBotsPanel : SettingsSchedulesPanel;
    return (
      <Panel
        store={store}
        onBack={() => setSubView('root')}
        onOpenSession={(sessionId) => { onOpenLocalSession?.(sessionId); }}
      />
    );
  }

  if (subView === 'cross-device' && updateUiPrefs) {
    return (
      <SettingsCrossDevicePanel
        store={store}
        agentHub={agentHub}
        prefs={prefs}
        updateUiPrefs={updateUiPrefs}
        isMobile={isMobile}
        onBack={() => setSubView('root')}
      />
    );
  }

  if (subView === 'local-mcp') {
    return (
      <SettingsLocalMcpPanel
        store={store}
        onBack={() => setSubView('root')}
      />
    );
  }

  if (subView === 'runner' && !isAndroidHost) {
    return (
      <div className="settings-pane-stack">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSubView(runnerParent)}>
            <IconArrowLeft size={14} />
            <span>{runnerParent === 'host-status' ? (isEn ? 'Back to status' : '返回工作站状态') : (isEn ? 'Back to Plugins' : '返回插件与工作站')}</span>
          </button>
          <strong>{isEn ? 'Integrated Runner (osmat-runner)' : '本机执行器 (osmat-runner)'}</strong>
        </div>
        <section className="ht-section" aria-label={isEn ? 'Desktop osmat-runner Supervision' : '桌面端 osmat-runner 一体化托管'}>
          <h2 className="ht-section-label">{isEn ? 'Desktop osmat-runner Supervision' : '桌面端 osmat-runner 一体化托管'}</h2>
          <AgentHubRunnerSidecarCard store={store} target={agentHub?.activeTarget} />
        </section>
      </div>
    );
  }

  if (subView === 'magpie-telemetry' && magpiePlugin) {
    return (
      <div className="settings-pane-stack">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSubView('magpie')}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Magpie Plugin' : '返回 Magpie 插件'}</span>
          </button>
          <strong>{isEn ? 'Magpie Quotas & Usage' : 'Magpie 配额与用量看板'}</strong>
        </div>
        <SettingsSection title={isEn ? 'Magpie Cloud Telemetry' : 'Magpie 云端只读遥测'}>
          <div className="settings-inline-pad">
            <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 240 }} />}>
              <MagpieTelemetrySheet
                inline
                magpiePlugin={magpiePlugin}
                onOpenSettings={() => setSubView('magpie')}
              />
            </Suspense>
          </div>
        </SettingsSection>
      </div>
    );
  }

  if (subView === 'magpie' && magpiePlugin) {
    return (
      <div className="settings-pane-stack">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSubView('root')}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Plugins' : '返回插件与工作站'}</span>
          </button>
          <strong>{isEn ? 'Magpie Cloud Gateway Plugin' : 'Magpie 云端网关插件'}</strong>
        </div>
        <SettingsSection title={isEn ? 'Magpie Cloud Gateway Plugin' : 'Magpie 云端网关插件'}>
          <div className="settings-inline-pad">
            <MagpiePluginSheet
              open
              inline
              onClose={() => {}}
              magpiePlugin={magpiePlugin}
              onToast={store.pushToast}
              onOpenTelemetry={() => {
                setSubView('magpie-telemetry');
              }}
            />
          </div>
        </SettingsSection>
      </div>
    );
  }

  if (subView === 'dovet' && dovetPlugin) {
    return (
      <div className="settings-pane-stack">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSubView('root')}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Plugins' : '返回插件与工作站'}</span>
          </button>
          <strong>{isEn ? 'Dovet Cross-Device Transfer' : 'Dovet 跨端互传插件'}</strong>
        </div>
        <SettingsSection title={isEn ? 'Dovet Cross-Device Transfer' : 'Dovet 跨端互传插件'}>
          <div className="settings-inline-pad">
            <DovetPluginSheet
              open
              inline
              onClose={() => {}}
              dovetPlugin={dovetPlugin}
              onToast={store.pushToast}
              onOpenDovetStage={() => {
                store.setSettingsOpen(false);
                onOpenDovetStage?.();
              }}
            />
          </div>
        </SettingsSection>
      </div>
    );
  }

  const cross = { ...DEFAULT_UI_PREFS.crossDevice!, ...(prefs.crossDevice ?? {}) };
  const primaryCrossEnabled = isMobileHost ? cross.enablePcControlTools : cross.enablePhoneControlTools;

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Runner & Cross-Device Control' : '设备状态、执行器与跨端操控'}>
        <SettingsNavRow
          icon={<IconMonitor size={15} />}
          title={isEn ? 'PC & Workstation Hardware Status' : '本机电脑与工作站状态'}
          detail={isEn ? 'Live CPU, memory, disk metrics, Windows UIA & remote control' : '实时查看本机及工作站 CPU / 内存 / 磁盘负载、窗口巡检与远程操控'}
          value={isEn ? 'Live' : '实时监控'}
          badgeTone="ok"
          onClick={() => setSubView('host-status')}
        />
        <SettingsDivider />
        {!isAndroidHost ? (
          <SettingsNavRow
            icon={<IconPlugins size={15} />}
            title={isEn ? 'Integrated Runner (osmat-runner)' : '本机执行器 (osmat-runner)'}
            detail={isEn ? 'Reuses AgentHub login to host sessions, remote control and telemetry' : '复用 AgentHub 账号，一体化托管工作站会话、远程操控与遥测'}
            value={isEn ? 'Integrated' : '内置随启'}
            onClick={() => { setRunnerParent('root'); setSubView('runner'); }}
          />
        ) : null}
        {!isAndroidHost && updateUiPrefs ? <SettingsDivider /> : null}
        {updateUiPrefs ? (
          <SettingsNavRow
            icon={isMobileHost ? <IconMonitor size={15} /> : <IconPhone size={15} />}
            title={isEn ? 'Cross-Device & Remote Control' : '跨端互控与远程操控'}
            detail={
              isMobileHost
                ? (isEn ? 'Toggle native tools to control same-account PCs & runner-backed remote control' : '开关手机操控同账号电脑内置工具，以及远程操控复用 osmat-runner 策略')
                : (isEn ? 'Toggle native tools to control same-account Android phones & remote control' : '开关电脑操控同账号手机内置工具，以及远程操控复用 osmat-runner 策略')
            }
            value={primaryCrossEnabled ? (isEn ? 'Enabled' : '已开启') : (isEn ? 'Off' : '已关闭')}
            badgeTone={primaryCrossEnabled ? 'ok' : 'muted'}
            onClick={() => setSubView('cross-device')}
          />
        ) : null}
      </SettingsSection>

      {store.connectionMode === 'server-hub' ? (
        <SettingsSection title={isEn ? 'Automation' : '自动化'}>
          <SettingsNavRow
            icon={<IconHistory size={15} />}
            title={isEn ? 'Scheduled Tasks' : '定时任务'}
            detail={isEn ? 'Run a prompt once, at an interval or on a cron schedule' : '按一次性时间、固定间隔或 cron 自动运行任务'}
            onClick={() => setSubView('schedules')}
          />
          <SettingsDivider />
          <SettingsNavRow
            icon={<IconSpark size={15} />}
            title={isEn ? 'Assistants' : '常驻助手'}
            detail={isEn ? 'Assistants with their own persona, memory and conversation' : '有独立设定、记忆和对话的助手'}
            onClick={() => setSubView('bots')}
          />
        </SettingsSection>
      ) : null}

      <SettingsSection title={isEn ? 'Extension Modules & Local MCP' : '本地 MCP 与扩展插件'}>
        <SettingsNavRow
          icon={<IconPlug size={15} />}
          title={isEn ? 'Local MCP' : '本地 MCP 服务'}
          detail={isEn ? 'Live status, tool discovery, Reconnect and validated mcp.json editor' : '查看全局/工作区 MCP 实时连接状态、工具数量、单服重连与校验编辑器'}
          value="mcp.json"
          badgeTone="muted"
          onClick={() => setSubView('local-mcp')}
        />
        {magpiePlugin ? (
          <>
            <SettingsDivider />
            <SettingsNavRow
              icon={<IconSpark size={15} />}
              title={isEn ? 'Magpie Cloud Gateway' : 'Magpie 云端网关插件'}
              detail={isEn ? 'Read-only quotas, usage ledger, route tracing and cloud MCP' : '只读查询配额、用量账本、路由追踪与云端 MCP'}
              value={magpiePlugin.config.enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用')}
              badgeTone={magpiePlugin.config.enabled ? 'ok' : 'muted'}
              onClick={() => setSubView('magpie')}
            />
          </>
        ) : null}
        {dovetPlugin ? (
          <>
            <SettingsDivider />
            <SettingsNavRow
              icon={<IconDovet size={15} />}
              title={isEn ? 'Dovet Cross-Device Relay' : 'Dovet 跨端互传插件'}
              detail={isEn ? 'Transfer finished deliverables and media between phone and PC' : '跨设备收发最终成品文件、截图与手机分享素材'}
              value={dovetPlugin.config.enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用')}
              badgeTone={dovetPlugin.config.enabled ? 'ok' : 'muted'}
              onClick={() => setSubView('dovet')}
            />
          </>
        ) : null}
      </SettingsSection>
    </div>
  );
}

export function SettingsSystemPanel({
  store,
  inTauriHost,
  isMobile = false,
  prefs,
  updateUiPrefs,
  resetAppearance,
}: {
  store: OsmatProductStore;
  inTauriHost: boolean;
  isMobile?: boolean;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  resetAppearance: () => Promise<void>;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const isAndroidHost = store.hostCapabilities.platform === 'android' || store.connectionMode === 'android-standalone';
  const isMobileHost = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const [runnerAutoStart, setRunnerAutoStart] = useState(true);
  const [launchAtLogin, setLaunchAtLogin] = useState(false);
  const [runnerAutoStartPending, setRunnerAutoStartPending] = useState(false);
  const [launchAtLoginPending, setLaunchAtLoginPending] = useState(false);
  const runnerAutoStartPendingRef = useRef(false);
  const launchAtLoginPendingRef = useRef(false);
  const runnerAutoStartSeqRef = useRef(0);
  const launchAtLoginSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const shizukuApprovalCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      shizukuApprovalCleanupRef.current?.();
      shizukuApprovalCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!inTauriHost) return;
    let alive = true;
    const runnerSeqAtLoad = runnerAutoStartSeqRef.current;
    const loginSeqAtLoad = launchAtLoginSeqRef.current;
    void getDesktopOsmatRunnerStatus().then((st) => {
      if (!alive || !st) return;
      if (typeof st.autoStartWithOsmat === 'boolean' && runnerAutoStartSeqRef.current === runnerSeqAtLoad) {
        setRunnerAutoStart(st.autoStartWithOsmat);
      }
      if (typeof st.launchAtLogin === 'boolean' && launchAtLoginSeqRef.current === loginSeqAtLoad) {
        setLaunchAtLogin(st.launchAtLogin);
      }
    });
    return () => { alive = false; };
  }, [inTauriHost]);

  const handleToggleRunnerAutoStart = async (on: boolean) => {
    if (runnerAutoStartPendingRef.current) return;
    const prev = runnerAutoStart;
    const seq = ++runnerAutoStartSeqRef.current;
    runnerAutoStartPendingRef.current = true;
    setRunnerAutoStartPending(true);
    setRunnerAutoStart(on);
    try {
      const res = await setDesktopRunnerAutoStart(on);
      if (!mountedRef.current || seq !== runnerAutoStartSeqRef.current) return;
      if (res.ok) {
        const applied = typeof res.status?.autoStartWithOsmat === 'boolean' ? res.status.autoStartWithOsmat : on;
        setRunnerAutoStart(applied);
        store.pushToast(
          applied
            ? (isEn ? 'osmat-runner auto-start enabled' : '已开启随 Osmat 自动启动 osmat-runner')
            : (isEn ? 'osmat-runner auto-start disabled' : '已关闭 osmat-runner 自动启动'),
        );
      } else {
        setRunnerAutoStart(prev);
        store.pushToast(
          isEn
            ? `Failed to update osmat-runner auto-start: ${res.error || 'Desktop IPC error'}`
            : `更新 osmat-runner 自动启动失败：${res.error || '桌面端调用异常'}`,
        );
      }
    } finally {
      if (seq === runnerAutoStartSeqRef.current) {
        runnerAutoStartPendingRef.current = false;
        if (mountedRef.current) setRunnerAutoStartPending(false);
      }
    }
  };

  const handleToggleLaunchAtLogin = async (on: boolean) => {
    if (launchAtLoginPendingRef.current) return;
    const prev = launchAtLogin;
    const seq = ++launchAtLoginSeqRef.current;
    launchAtLoginPendingRef.current = true;
    setLaunchAtLoginPending(true);
    setLaunchAtLogin(on);
    try {
      const res = await setDesktopLaunchAtLogin(on);
      if (!mountedRef.current || seq !== launchAtLoginSeqRef.current) return;
      if (res.ok) {
        setLaunchAtLogin(res.enabled);
        store.pushToast(
          res.enabled
            ? (isEn ? 'Launch at login enabled' : '已开启开机静默驻留托盘')
            : (isEn ? 'Launch at login disabled' : '已取消开机自启'),
        );
      } else {
        setLaunchAtLogin(prev);
        store.pushToast(
          isEn
            ? `Failed to update launch at login: ${res.error || 'Desktop IPC error'}`
            : `更新开机自启设置失败：${res.error || '桌面端调用异常'}`,
        );
      }
    } finally {
      if (seq === launchAtLoginSeqRef.current) {
        launchAtLoginPendingRef.current = false;
        if (mountedRef.current) setLaunchAtLoginPending(false);
      }
    }
  };
  const powerInfo = (store.androidStatus?.power as { cgroupFrozen?: boolean } | undefined) ?? {};
  const { ready: shizukuReady, armed: shizukuArmed } = resolveShizukuViewState(
    store.hostCapabilities.shizuku,
    store.androidStatus?.shizuku,
  );

  return (
    <div className="settings-pane-stack">
      {!isAndroidHost && !isMobileHost ? (
        <SettingsSection title={isEn ? 'Desktop Window & Display' : '桌面窗口与显示'}>
          {inTauriHost ? (
            <>
              <SettingsSwitchRow
                icon={<IconMonitor size={15} />}
                title={t.rowCloseTray}
                detail={t.rowCloseTrayDetail}
                checked={prefs.chat.closeToTray}
                onChange={(on) => updateUiPrefs((p) => ({ ...p, chat: { ...p.chat, closeToTray: on } }))}
              />
              <SettingsDivider />
              <SettingsSwitchRow
                icon={<IconPlugins size={15} />}
                title={isEn ? 'Auto-start osmat-runner with Osmat' : '随 Osmat 自动启动 osmat-runner'}
                detail={
                  isEn
                    ? 'Launch the integrated workstation runner automatically so one Osmat app handles everything'
                    : '启动 Osmat 时自动拉起本机执行器，电脑只需启动一个 Osmat 即可承接手机远程会话'
                }
                checked={runnerAutoStart}
                disabled={runnerAutoStartPending}
                onChange={(on) => { void handleToggleRunnerAutoStart(on); }}
              />
              <SettingsDivider />
              <SettingsSwitchRow
                icon={<IconMonitor size={15} />}
                title={isEn ? 'Start Silently in System Tray at Login' : '开机静默启动到系统托盘'}
                detail={
                  isEn
                    ? 'Boot directly into tray mode (< 20 MB RAM) to keep osmat-runner online for your phone'
                    : '登录 Windows 时静默驻留托盘（不弹主窗、空载 < 20 MB），随时响应手机远程控制'
                }
                checked={launchAtLogin}
                disabled={launchAtLoginPending}
                onChange={(on) => { void handleToggleLaunchAtLogin(on); }}
              />
              <SettingsDivider />
            </>
          ) : null}
          <SettingsFieldRow title={t.rowZoom}>
            <SegmentedControl<'90' | '100' | '110'>
              ariaLabel={t.rowZoom}
              compact
              value={String(prefs.chat.zoomPct) as '90' | '100' | '110'}
              onChange={(v) =>
                updateUiPrefs((p) => ({
                  ...p,
                  chat: { ...p.chat, zoomPct: Number(v) as 90 | 100 | 110 },
                }))
              }
              options={[
                { value: '90', label: '90%' },
                { value: '100', label: '100%' },
                { value: '110', label: '110%' },
              ]}
            />
          </SettingsFieldRow>
        </SettingsSection>
      ) : isAndroidHost ? (
        <SettingsSection title={isEn ? 'Android Permissions & Keep-Alive' : '手机后台保活与端侧权限'}>
          <SettingsInfoRow
            title={t.rowPower}
            value={store.androidStatus ? (powerInfo.cgroupFrozen ? t.valRestricted : t.valSmooth) : t.valPhoneOnly}
          />
          <SettingsDivider />
          <SettingsNavRow
            icon={<IconShieldKey size={15} />}
            title={isEn ? 'Open Battery Whitelist' : '打开系统省电白名单'}
            detail={t.rowPowerDetail}
            onClick={() => {
              const bridge = getBridge();
              if (bridge?.openPowerWhitelistSettings) {
                const ok = bridge.openPowerWhitelistSettings();
                store.pushToast(ok ? (isEn ? 'Opened battery whitelist settings' : '已打开系统后台省电设置') : (isEn ? 'Opened App Info' : '已打开应用详情页'));
              } else {
                store.pushToast(isEn ? 'Open this setting inside the Android app' : '请在手机客户端打开此项设置');
              }
            }}
          />
          <SettingsDivider />
          <SettingsNavRow
            icon={<IconShieldKey size={15} />}
            title={isEn ? 'Grant Shizuku Screen Access' : '请求 Shizuku 屏幕授权'}
            detail={isEn ? 'Authorize Shizuku for Agent background screen actions' : '仅供 Agent 后台控屏与读取界面元素使用'}
            value={shizukuReady ? t.valReady : t.valOnDemand}
            badgeTone={shizukuReady ? 'ok' : 'muted'}
            onClick={() => {
              const bridge = getBridge();
              if (bridge?.requestShizukuPermission) {
                const ok = bridge.requestShizukuPermission();
                store.pushToast(ok ? (isEn ? 'Shizuku permission requested' : '已发起 Shizuku 授权请求') : (isEn ? 'Start Shizuku service first' : '请先在 Shizuku 中启动服务'));
                window.setTimeout(() => { void store.refreshAndroidStatus(); }, 800);
              } else {
                void store.invokeShizukuAction('request-permission').then((res) => {
                  store.pushToast(res.ok ? (isEn ? 'Shizuku permission requested' : '已发起 Shizuku 授权请求') : String(res.message ?? (isEn ? 'Available in the Android app' : '请在手机客户端中授权')));
                });
              }
            }}
          />
          <SettingsDivider />
          <SettingsSwitchRow
            icon={<IconShieldKey size={15} />}
            title={isEn ? 'Enable Shizuku for Agent' : '开启 Shizuku 供 Agent 控屏'}
            detail={isEn ? 'Unlock background Shizuku screen control for Agent tasks (payment/PIN screens remain hard-blocked)' : '解锁后允许 Agent 后台调用 Shizuku 操作屏幕（支付与密码界面始终硬拦截）'}
            checked={shizukuArmed}
            onChange={(next) => {
              const bridge = getBridge();
              shizukuApprovalCleanupRef.current?.();
              shizukuApprovalCleanupRef.current = null;
              if (!next) {
                const bridgeRes = parseBridgeEmergencyStopResult(bridge?.emergencyStopShizuku?.());
                if (bridgeRes?.shizuku) store.applyShizukuSnapshot?.(bridgeRes.shizuku);
                void store.invokeShizukuAction('disarm').then((res) => {
                  if (!mountedRef.current) return;
                  const outcome = evaluateShizukuDisarmOutcome(res, bridgeRes);
                  store.pushToast(
                    outcome.ok
                      ? (isEn ? 'Shizuku screen control locked' : '已关闭 Shizuku 控屏授权')
                      : (outcome.error || (isEn ? 'Failed to lock Shizuku screen control' : '关闭 Shizuku 控屏授权失败')),
                  );
                  void store.refreshAndroidStatus();
                }).catch(() => {
                  if (!mountedRef.current) return;
                  store.pushToast(isEn ? 'Failed to lock Shizuku screen control' : '关闭 Shizuku 控屏授权失败');
                  void store.refreshAndroidStatus();
                });
                return;
              }
              if (bridge?.requestBiometricApproval) {
                try {
                  const reqNonce = `arm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
                  const raw = bridge.requestBiometricApproval('shizuku_arm', 'shizuku_controller', reqNonce);
                  const parsed = JSON.parse(raw) as { ok?: boolean; nonce?: string };
                  if (parsed.ok) {
                    const activeNonce = typeof parsed.nonce === 'string' && parsed.nonce.trim() ? parsed.nonce.trim() : reqNonce;
                    store.pushToast(isEn ? 'Biometric confirmation requested to unlock Shizuku' : '已唤起生物识别验证解锁 Shizuku 控屏');
                    const cleanup = subscribeShizukuApprovalEvents({
                      nonce: activeNonce,
                      action: 'shizuku_arm',
                      onSigned: (ev) => {
                        if (shizukuApprovalCleanupRef.current === cleanup) shizukuApprovalCleanupRef.current = null;
                        if (!mountedRef.current) return;
                        if (ev.shizuku) store.applyShizukuSnapshot?.(ev.shizuku);
                        void store.refreshAndroidStatus();
                        const isArmed = Boolean(ev.ok && ev.armed !== false && ev.shizuku?.armed !== false);
                        store.pushToast(
                          isArmed
                            ? (isEn ? 'Shizuku screen control enabled' : '已开启 Shizuku 供 Agent 控屏')
                            : (ev.error || (isEn ? 'Failed to unlock Shizuku screen control' : '解锁 Shizuku 控屏失败')),
                        );
                      },
                      onFailed: (ev) => {
                        if (shizukuApprovalCleanupRef.current === cleanup) shizukuApprovalCleanupRef.current = null;
                        if (!mountedRef.current) return;
                        void store.refreshAndroidStatus();
                        store.pushToast(
                          ev.error
                            ? (isEn ? `Biometric approval failed: ${ev.error}` : `生物识别验证失败：${ev.error}`)
                            : (isEn ? 'Biometric approval failed or cancelled' : '生物识别验证失败或已取消'),
                        );
                      },
                      onTimeoutOrEnded: () => {
                        if (shizukuApprovalCleanupRef.current === cleanup) shizukuApprovalCleanupRef.current = null;
                        if (!mountedRef.current) return;
                        void store.refreshAndroidStatus();
                      },
                    });
                    shizukuApprovalCleanupRef.current = cleanup;
                    return;
                  }
                } catch { /* fallback to loopback arm */ }
              }
              void store.invokeShizukuAction('arm').then((res) => {
                if (!mountedRef.current) return;
                const isArmed = Boolean(
                  res.ok && res.armed !== false && (res.shizuku as { armed?: boolean } | undefined)?.armed !== false,
                );
                store.pushToast(
                  isArmed
                    ? (isEn ? 'Shizuku screen control enabled' : '已开启 Shizuku 供 Agent 控屏')
                    : String(res.message ?? res.error ?? (isEn ? 'Start & authorize Shizuku first' : '请先启动并授权 Shizuku 服务')),
                );
                void store.refreshAndroidStatus();
              });
            }}
          />
        </SettingsSection>
      ) : null}

      <SettingsBackupCard store={store} prefs={prefs} updateUiPrefs={updateUiPrefs} />

      <SettingsSection title={isEn ? 'Reset & About' : '重置与关于'}>
        <SettingsNavRow
          icon={<IconSliders size={15} />}
          title={t.rowResetBg}
          detail={t.rowResetBgDetail}
          onClick={() => {
            void resetAppearance();
            store.pushToast(isEn ? 'Restored default appearance' : '已恢复默认外观与背景');
          }}
        />
        <SettingsDivider />
        <SettingsInfoRow
          title={isEn ? 'Config Directory' : '本地配置目录'}
          value={store.osmatHome?.rootDir || '~/.Osmat'}
        />
        <SettingsDivider />
        <ClientUpdateRow isEn={isEn} />
      </SettingsSection>
    </div>
  );
}

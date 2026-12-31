/**
 * Osmat v2.5.7 — Multi-Level Plugins (Runner, Magpie + Inline Telemetry, Dovet) & Desktop/System Panels (`SettingsPluginsAndSystemPanels.tsx`).
 * Zero exposed sprawling plugin forms on entry and zero floating BottomSheet popups.
 * Author: Tanner
 */
import { Suspense, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import {
  DeclarativePluginSettingsForm,
  resolveActiveSettingsPluginSubView,
  resolveSettingsPluginSubViewFallback,
  useResolvedHostPluginRegistry,
  type HostPluginRegistry,
} from '../plugins';
import { isOptionalPluginRuntimePending } from '../state/pluginAvailability';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import {
  evaluateShizukuDisarmOutcome,
  parseBridgeBiometricApprovalResult,
  parseBridgeEmergencyStopResult,
  resolveShizukuViewState,
  subscribeShizukuApprovalEvents,
  type BridgeBiometricApprovalResult,
} from '../state/androidShizukuControl';
import {
  getDesktopOsmatRunnerStatus,
  isMobilePlatformContext,
  setDesktopLaunchAtLogin,
  setDesktopRunnerAutoStart,
} from '../utils/tauriHostBridge';
import { useSettingsSubViewFocus } from '../utils/useSettingsSubViewFocus';
import { DetailTitle } from './DetailTitle';
import { AgentHubRunnerSidecarCard } from './AgentHubRunnerSidecarCard';
import { ContextHostTelemetryCard } from './ContextHostTelemetryCard';
import { createBoundedAbort, raceWithAbortSignal, RUNNER_ACTION_TIMEOUT_MS } from './runnerSidecarHelpers';
import {
  IconHistory,
  IconMonitor,
  IconPhone,
  IconPlug,
  IconPlugins,
  IconShieldKey,
  IconSliders,
  IconSpark,
} from './Icons';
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
import { SettingsDiagnosticsCard } from './SettingsDiagnosticsCard';
import { ClientUpdateRow } from './ClientUpdateRow';
import { DesktopHotkeySettingRow } from './DesktopHotkeySettingRow';

export type PluginSubView =
  | 'root'
  | 'host-status'
  | 'runner'
  | 'cross-device'
  | 'local-mcp'
  | 'schedules'
  | 'bots'
  | (string & {});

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
  devicesOnly = false,
  onBindWorkstation,
  agentHub,
  magpiePlugin,
  dovetPlugin,
  magpieAvailable,
  dovetAvailable,
  pluginRegistry,
  remoteDesktop,
  prefs = DEFAULT_UI_PREFS,
  updateUiPrefs,
  isMobile = false,
  onOpenDovetStage,
  onOpenPluginStage,
  onOpenLocalSession,
  settingsOpen = true,
  initialSubView,
  initialSubViewSeq = 0,
}: {
  store: OsmatProductStore;
  devicesOnly?: boolean;
  onBindWorkstation?: () => void;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  magpieAvailable?: boolean;
  dovetAvailable?: boolean;
  pluginRegistry?: HostPluginRegistry;
  remoteDesktop?: RemoteDesktopStore;
  prefs?: OsmatUiPreferences;
  updateUiPrefs?: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  isMobile?: boolean;
  onOpenDovetStage?: () => void;
  onOpenPluginStage?: (stageId: string) => void;
  onOpenLocalSession?: (sessionId: string) => void;
  settingsOpen?: boolean;
  initialSubView?: PluginSubView;
  initialSubViewSeq?: number;
}) {
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
  const registry = useResolvedHostPluginRegistry({
    pluginRegistry,
    connectionMode: store.connectionMode,
    store,
    magpiePlugin,
    dovetPlugin,
    magpieAvailable,
    dovetAvailable,
    messages: m,
  });
  const settingsPlugins = registry.resolveSlots('settings', { includeDisabled: true });
  const isAndroidHost =
    store.hostCapabilities.platform === 'android' || store.connectionMode === 'android-standalone';
  const isMobileHost = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const [subView, setSubView] = useState<PluginSubView>(() =>
    isAndroidHost && initialSubView === 'runner' ? 'root' : (initialSubView ?? 'root'),
  );
  const [runnerParent, setRunnerParent] = useState<PluginSubView>('root');
  const { containerRef, captureOpener } = useSettingsSubViewFocus({ subView, rootView: 'root', settingsOpen });

  const pluginRuntimePending = isOptionalPluginRuntimePending({
    connectionMode: store.connectionMode,
    magpiePlugin,
    dovetPlugin,
    targetSubView: subView,
    category: 'plugins',
  });
  const fallbackSubView = resolveSettingsPluginSubViewFallback(registry, subView);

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
    if (pluginRuntimePending) return;
    if (fallbackSubView !== null && fallbackSubView !== subView) {
      setSubView(fallbackSubView);
    }
  }, [pluginRuntimePending, fallbackSubView, subView]);

  useEffect(() => {
    if (isAndroidHost && subView === 'runner') {
      setSubView('root');
    }
  }, [isAndroidHost, subView]);

  const parentView = subView === 'runner' ? runnerParent : registry.findSettingsSubView(subView)?.parentId ?? 'root';
  useEffect(() => {
    if (!settingsOpen || subView === 'root' || fallbackSubView === 'root') return;
    return registerOverlayBackHandler(() => setSubView(parentView));
  }, [settingsOpen, subView, fallbackSubView, parentView]);

  if (subView === 'host-status') {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={isEn ? 'Workstation status' : '工作站状态'} onBack={() => setSubView('root')} />
        <ContextHostTelemetryCard
          store={store}
          agentHub={agentHub}
          remoteDesktop={remoteDesktop}
          onBindWorkstation={onBindWorkstation}
          variant="spacious"
          onOpenAgentHubRunner={!isAndroidHost ? () => { captureOpener(); setRunnerParent('host-status'); setSubView('runner'); } : undefined}
        />
      </div>
    );
  }

  if (subView === 'schedules' || subView === 'bots') {
    const Panel = subView === 'bots' ? SettingsBotsPanel : SettingsSchedulesPanel;
    return (
      <div ref={containerRef} tabIndex={-1}>
        <Panel
          store={store}
          onBack={() => setSubView('root')}
          onOpenSession={(sessionId) => { onOpenLocalSession?.(sessionId); }}
        />
      </div>
    );
  }

  if (subView === 'cross-device' && updateUiPrefs) {
    return (
      <div ref={containerRef} tabIndex={-1}>
        <SettingsCrossDevicePanel
          store={store}
          agentHub={agentHub}
          prefs={prefs}
          updateUiPrefs={updateUiPrefs}
          isMobile={isMobile}
          onBack={() => setSubView('root')}
        />
      </div>
    );
  }

  if (subView === 'local-mcp') {
    return (
      <div ref={containerRef} tabIndex={-1}>
        <SettingsLocalMcpPanel
          store={store}
          onBack={() => setSubView('root')}
        />
      </div>
    );
  }

  if (subView === 'runner' && !isAndroidHost) {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={isEn ? 'Integrated Runner' : '本机执行器'} onBack={() => setSubView(runnerParent)} />
        <section className="ht-section" aria-label={isEn ? 'Desktop osmat-runner Supervision' : '桌面端 osmat-runner 一体化托管'}>
          <h2 className="ht-section-label">{isEn ? 'Desktop osmat-runner Supervision' : '桌面端 osmat-runner 一体化托管'}</h2>
          <AgentHubRunnerSidecarCard
            store={store}
            target={agentHub?.activeTarget}
            onRunnerMutated={
              agentHub
                ? () => agentHub.refreshSnapshot({ silent: true, forceHello: true, forceLocalRefresh: true })
                : undefined
            }
          />
        </section>
      </div>
    );
  }

  const resolvedPluginSub = resolveActiveSettingsPluginSubView(registry, subView);
  if (resolvedPluginSub) {
    const { plugin, subView: nestedSubView, parentId } = resolvedPluginSub;
    const renderCtx = {
      isEn,
      onToast: store.pushToast,
      onNavigateSubView: (next: string) => {
        captureOpener();
        setSubView(next);
      },
      onOpenStage: (stageId: string) => {
        if (onOpenPluginStage) {
          onOpenPluginStage(stageId);
        } else if (stageId === 'dovet') {
          onOpenDovetStage?.();
        }
      },
      onCloseSettings: () => store.setSettingsOpen(false),
    };
    const pluginTitle = isEn
      ? (plugin.settings?.titleEn ?? plugin.settings?.title ?? plugin.manifest.name)
      : (plugin.settings?.title ?? plugin.manifest.name);
    const headerTitle = nestedSubView
      ? (isEn ? (nestedSubView.titleEn ?? nestedSubView.title) : nestedSubView.title)
      : pluginTitle;
    const sectionTitle = nestedSubView
      ? (isEn ? (nestedSubView.sectionTitleEn ?? nestedSubView.sectionTitle ?? headerTitle) : (nestedSubView.sectionTitle ?? headerTitle))
      : (isEn ? (plugin.settings?.sectionTitleEn ?? plugin.settings?.sectionTitle ?? headerTitle) : (plugin.settings?.sectionTitle ?? headerTitle));
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={headerTitle} onBack={() => setSubView(parentId)} />
        <SettingsSection title={sectionTitle === headerTitle ? undefined : sectionTitle}>
          <div className="settings-inline-pad">
            <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 320 }} />}>
              {nestedSubView ? (
                nestedSubView.render(renderCtx)
              ) : plugin.settings?.renderCustom ? (
                plugin.settings.renderCustom(renderCtx)
              ) : plugin.manifest.settingsFields?.length ? (
                <DeclarativePluginSettingsForm
                  pluginId={plugin.id}
                  fields={plugin.manifest.settingsFields}
                  initialValues={plugin.settings?.values}
                  savedSecrets={plugin.settings?.savedSecrets}
                  isEn={isEn}
                  saving={plugin.settings?.saving}
                  onSave={plugin.settings?.onSaveValues}
                  onToast={store.pushToast}
                />
              ) : null}
            </Suspense>
          </div>
        </SettingsSection>
      </div>
    );
  }

  const cross = { ...DEFAULT_UI_PREFS.crossDevice!, ...(prefs.crossDevice ?? {}) };
  const primaryCrossEnabled = isMobileHost ? cross.enablePcControlTools : cross.enablePhoneControlTools;

  if (devicesOnly) return (
    <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Workstations' : '工作站'}>
        <SettingsNavRow
          icon={<IconMonitor size={15} />}
          title={isEn ? 'Remote desktop' : '远程桌面'}
          detail={isEn ? 'Select a computer or check its status' : '选择要控制的电脑，查看设备状态'}
          onClick={() => { captureOpener(); setSubView('host-status'); }}
        />
        <SettingsDivider />
        {!isAndroidHost ? (
          <SettingsNavRow
            icon={<IconPlugins size={15} />}
            title={isEn ? 'Integrated Runner' : '本机执行器'}
            detail={isEn ? 'osmat-runner uses your AgentHub login for sessions, remote control and telemetry' : '内置 osmat-runner 复用 AgentHub 账号，托管工作站会话、远控与遥测'}
            value={isEn ? 'Integrated' : '内置随启'}
            onClick={() => { captureOpener(); setRunnerParent('root'); setSubView('runner'); }}
          />
        ) : null}
        {!isAndroidHost && updateUiPrefs ? <SettingsDivider /> : null}
        {updateUiPrefs ? (
          <SettingsNavRow
            icon={isMobileHost ? <IconMonitor size={15} /> : <IconPhone size={15} />}
            title={isEn ? 'Cross-device permissions' : '跨端控制权限'}
            detail={
              isMobileHost
                ? (isEn ? 'Toggle native tools to control same-account PCs & runner-backed remote control' : '开关手机操控同账号电脑内置工具，以及远程操控复用 osmat-runner 策略')
                : (isEn ? 'Toggle native tools to control same-account Android phones & remote control' : '开关电脑操控同账号手机内置工具，以及远程操控复用 osmat-runner 策略')
            }
            value={primaryCrossEnabled ? (isEn ? 'Enabled' : '已开启') : (isEn ? 'Off' : '已关闭')}
            badgeTone={primaryCrossEnabled ? 'ok' : 'muted'}
            onClick={() => { captureOpener(); setSubView('cross-device'); }}
          />
        ) : null}
      </SettingsSection>
    </div>
  );
  return (
    <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      {store.connectionMode === 'server-hub' ? (
        <SettingsSection title={isEn ? 'Automation' : '自动化'}>
          <SettingsNavRow
            icon={<IconHistory size={15} />}
            title={isEn ? 'Scheduled Tasks' : '定时任务'}
            detail={isEn ? 'Run a prompt once, at an interval or on a cron schedule' : '按一次性时间、固定间隔或 cron 自动运行任务'}
            onClick={() => { captureOpener(); setSubView('schedules'); }}
          />
          <SettingsDivider />
          <SettingsNavRow
            icon={<IconSpark size={15} />}
            title={isEn ? 'Assistants' : '常驻助手'}
            detail={isEn ? 'Assistants with their own persona, memory and conversation' : '有独立设定、记忆和对话的助手'}
            onClick={() => { captureOpener(); setSubView('bots'); }}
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
          onClick={() => { captureOpener(); setSubView('local-mcp'); }}
        />
        {settingsPlugins.map((plugin) => {
          const settingsSlot = plugin.manifest.uiSlots?.find((s) => s.slot === 'settings');
          const title = isEn
            ? (plugin.settings?.titleEn ?? settingsSlot?.labelEn ?? plugin.settings?.title ?? settingsSlot?.label ?? plugin.manifest.name)
            : (plugin.settings?.title ?? settingsSlot?.label ?? plugin.manifest.name);
          const detail = isEn
            ? (plugin.settings?.detailEn ?? settingsSlot?.descriptionEn ?? plugin.settings?.detail ?? settingsSlot?.description ?? plugin.manifest.description)
            : (plugin.settings?.detail ?? settingsSlot?.description ?? plugin.manifest.description);
          const badge = plugin.settings?.badge
            ? plugin.settings.badge(isEn)
            : {
                value: plugin.manifest.enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用'),
                tone: (plugin.manifest.enabled ? 'ok' : 'muted') as 'ok' | 'muted',
              };
          return (
            <div key={plugin.id}>
              <SettingsDivider />
              <SettingsNavRow
                icon={plugin.icon ?? <IconPlugins size={15} />}
                title={title}
                detail={detail}
                value={badge.value}
                badgeTone={badge.tone}
                onClick={() => { captureOpener(); setSubView(plugin.id); }}
              />
            </div>
          );
        })}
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
  const desktopIpcAbortsRef = useRef<Set<AbortController>>(new Set());
  const shizukuApprovalCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const ctrl of desktopIpcAbortsRef.current) ctrl.abort();
      desktopIpcAbortsRef.current.clear();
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
    const bound = createBoundedAbort(RUNNER_ACTION_TIMEOUT_MS);
    desktopIpcAbortsRef.current.add(bound.ctrl);
    try {
      const res = await raceWithAbortSignal(setDesktopRunnerAutoStart(on), bound.ctrl.signal);
      if (!mountedRef.current || bound.ctrl.signal.aborted || seq !== runnerAutoStartSeqRef.current) return;
      if (!res.ok) throw new Error(res.error);
      const applied = typeof res.status?.autoStartWithOsmat === 'boolean' ? res.status.autoStartWithOsmat : on;
      setRunnerAutoStart(applied);
      store.pushToast(
        applied
          ? (isEn ? 'osmat-runner auto-start enabled' : '已开启随 Osmat 自动启动 osmat-runner')
          : (isEn ? 'osmat-runner auto-start disabled' : '已关闭 osmat-runner 自动启动'),
      );
    } catch (err) {
      if (!mountedRef.current || seq !== runnerAutoStartSeqRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      setRunnerAutoStart(prev);
      const reason = bound.isTimedOut()
        ? (isEn ? 'Desktop IPC timed out' : '桌面端调用超时')
        : (err instanceof Error && err.message ? err.message : (isEn ? 'Desktop IPC error' : '桌面端调用异常'));
      store.pushToast(
        isEn ? `Failed to update osmat-runner auto-start: ${reason}` : `更新 osmat-runner 自动启动失败：${reason}`,
      );
    } finally {
      bound.cleanup();
      desktopIpcAbortsRef.current.delete(bound.ctrl);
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
    const bound = createBoundedAbort(RUNNER_ACTION_TIMEOUT_MS);
    desktopIpcAbortsRef.current.add(bound.ctrl);
    try {
      const res = await raceWithAbortSignal(setDesktopLaunchAtLogin(on), bound.ctrl.signal);
      if (!mountedRef.current || bound.ctrl.signal.aborted || seq !== launchAtLoginSeqRef.current) return;
      if (!res.ok) throw new Error(res.error);
      setLaunchAtLogin(res.enabled);
      store.pushToast(
        res.enabled
          ? (isEn ? 'Launch at login enabled' : '已开启开机静默驻留托盘')
          : (isEn ? 'Launch at login disabled' : '已取消开机自启'),
      );
    } catch (err) {
      if (!mountedRef.current || seq !== launchAtLoginSeqRef.current || (bound.ctrl.signal.aborted && !bound.isTimedOut())) return;
      setLaunchAtLogin(prev);
      const reason = bound.isTimedOut()
        ? (isEn ? 'Desktop IPC timed out' : '桌面端调用超时')
        : (err instanceof Error && err.message ? err.message : (isEn ? 'Desktop IPC error' : '桌面端调用异常'));
      store.pushToast(
        isEn ? `Failed to update launch at login: ${reason}` : `更新开机自启设置失败：${reason}`,
      );
    } finally {
      bound.cleanup();
      desktopIpcAbortsRef.current.delete(bound.ctrl);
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
              <DesktopHotkeySettingRow isEn={isEn} onToast={store.pushToast} />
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
              if (!bridge?.requestBiometricApproval) {
                store.pushToast(
                  isEn
                    ? 'Biometric approval is required in the Android app to unlock Shizuku'
                    : '请在 Android 客户端内通过生物识别验证解锁 Shizuku 控屏',
                );
                void store.refreshAndroidStatus();
                return;
              }
              const reqNonce = `arm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
              let parsed: BridgeBiometricApprovalResult;
              try {
                parsed = parseBridgeBiometricApprovalResult(
                  bridge.requestBiometricApproval('shizuku_arm', 'shizuku_controller', reqNonce),
                );
              } catch (err) {
                const msg = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : '';
                parsed = { ok: false, ...(msg ? { message: msg } : { error: 'bridge_error' }) };
              }
              if (!parsed.ok) {
                const detail = parsed.message ?? parsed.error;
                store.pushToast(
                  detail
                    ? (isEn ? `Biometric approval failed: ${detail}` : `生物识别验证失败：${detail}`)
                    : (isEn ? 'Biometric approval failed or cancelled' : '生物识别验证失败或已取消'),
                );
                void store.refreshAndroidStatus();
                return;
              }
              const activeNonce = parsed.nonce || reqNonce;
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
            }}
          />
        </SettingsSection>
      ) : null}

      <SettingsBackupCard store={store} prefs={prefs} updateUiPrefs={updateUiPrefs} />

      <SettingsDiagnosticsCard store={store} prefs={prefs} />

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

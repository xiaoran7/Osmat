/**
 * Osmat v2.5.5 — Native Master-Detail Settings Workspace (`OsmatSettingsPage.tsx`).
 * - Desktop (`> 760px`): Left category rail + right dedicated inline content pane (zero floating modal popups, zero jumps to right sidebar).
 * - Mobile (`<= 760px`): Clean 2-level hierarchical drill-down (category list -> dedicated pane with back button).
 * - Single unified frameless header with drag support & Windows 11 caption controls on desktop.
 * Author: Tanner
 */
import { memo, Suspense, lazy, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react';
import '../styles/settings-page.css';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n/messages';
import { usePlatformGateway } from '../lib/platformGateway';
import { getStoredGatewayBaseUrl } from '../state/productApiClient';
import type { OsmatUiPreferences, UpdateUiPrefsFn } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { formatLocalizedConnectionLabel } from '../utils/copyLabels';
import { handleDesktopDragMouseDown, isMobilePlatformContext, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { DesktopWindowControls } from './DesktopWindowControls';
import {
  IconAlertFence,
  IconArrowLeft,
  IconBarChart,
  IconChat,
  IconChevronRight,
  IconClose,
  IconMonitor,
  IconPlugins,
  IconSearch,
  IconShieldKey,
  IconSpark,
} from './Icons';
import { consumeTopOverlayBack, registerOverlayBackHandler, type OsmatThemeMode } from './Primitives';
import { SettingsAppearanceSection } from './SettingsAppearanceSection';
import { clientVersion } from '../lib/clientRelease';
import { SettingsChatPanel, SettingsNotificationsPanel } from './SettingsChatAndNotifPanels';
import { SettingsConnectionPanel, formatHostSummary } from './SettingsConnectionPanel';
import { SettingsPluginsPanel, SettingsSystemPanel, type PluginSubView } from './SettingsPluginsAndSystemPanels';
import { SettingsUsagePanel, type UsageSubView } from './SettingsUsagePanel';
import { PlatformAccountPanel } from './PlatformAccountPanel';
import {
  PlatformDevicesPanel,
  PlatformNotificationsPanel,
  PlatformSystemAuditPanel,
} from './PlatformDevicesAndAuditPanels';

const PlatformInsightsPanel = lazy(() =>
  import('./AgentHubInsightsPanel').then((m) => ({ default: m.AgentHubInsightsPanel })),
);

export type SettingsCategoryId = 'connection' | 'usage' | 'plugins' | 'chat' | 'notifications' | 'appearance' | 'system';

export interface SettingsExternalNavTarget {
  category: SettingsCategoryId;
  subView?: string;
  pluginSubView?: PluginSubView;
  seq: number;
}

export interface OsmatSettingsPageProps {
  open?: boolean;
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  remoteDesktop?: RemoteDesktopStore;
  onOpenDovetStage?: () => void;
  onOpenLocalSession?: (sessionId: string) => void;
  onOpenShortcuts?: () => void;
  isMobile?: boolean;
  inTauriHost?: boolean;
  themeMode: OsmatThemeMode;
  onThemeModeChange: (mode: OsmatThemeMode) => void;
  prefs: OsmatUiPreferences;
  updateUiPrefs: UpdateUiPrefsFn;
  resetAppearance: () => Promise<void>;
  customMediaObjectUrl: string;
  setCustomMediaObjectUrl: (url: string) => void;
  externalNavTarget?: SettingsExternalNavTarget | null;
}

interface SettingsNavDef {
  id: SettingsCategoryId;
  label: string;
  summary: string;
  icon: ReactNode;
  keywords: string;
}

export const OsmatSettingsPage = memo(function OsmatSettingsPage({
  open: openProp,
  store,
  agentHub,
  magpiePlugin,
  dovetPlugin,
  remoteDesktop,
  onOpenDovetStage,
  onOpenLocalSession,
  onOpenShortcuts,
  isMobile = false,
  inTauriHost = isTauriDesktopHost(),
  themeMode,
  onThemeModeChange,
  prefs,
  updateUiPrefs,
  resetAppearance,
  customMediaObjectUrl,
  setCustomMediaObjectUrl,
  externalNavTarget,
}: OsmatSettingsPageProps) {
  const isOpen = openProp ?? store.settingsOpen;
  const baseId = useId().replace(/:/g, '');
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>('connection');
  const [pluginSubTarget, setPluginSubTarget] = useState<{ view?: PluginSubView; seq: number }>({ seq: 0 });
  const [usageView, setUsageView] = useState<UsageSubView>('root');
  const [connSubTarget, setConnSubTarget] = useState<{ view?: 'root' | 'model' | 'agenthub' | 'gateway'; seq: number }>({ seq: 0 });
  const [mobileDrillOpen, setMobileDrillOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const searchOrigin = useRef('');
  const [headerScrolled, setHeaderScrolled] = useState<boolean>(false);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const detailInnerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const wasOpenRef = useRef<boolean>(false);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const lastHandledNavSeqRef = useRef<number>(0);
  const prevLayoutRef = useRef<{ open: boolean; mobile: boolean }>({ open: isOpen, mobile: isMobile });
  const enteringMobileWhileOpen = isOpen && prevLayoutRef.current.open && isMobile && !prevLayoutRef.current.mobile;
  const effectiveMobileDrillOpen = mobileDrillOpen || enteringMobileWhileOpen;

  const scheduleFocus = useCallback((resolveTarget: () => HTMLElement | null) => {
    if (typeof window === 'undefined') return;
    if (focusRafRef.current !== null) window.cancelAnimationFrame(focusRafRef.current);
    focusRafRef.current = window.requestAnimationFrame(() => {
      focusRafRef.current = null;
      const target = resolveTarget();
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  }, []);

  useEffect(() => () => {
    if (focusRafRef.current !== null) {
      window.cancelAnimationFrame(focusRafRef.current);
      focusRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      prevFocusRef.current =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      const raf = window.requestAnimationFrame(() => {
        pageRef.current?.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      if (focusRafRef.current !== null) {
        window.cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
      setConnSubTarget({ seq: 0 });
      setPluginSubTarget({ seq: 0 });
      setUsageView('root');
      setSearchQuery('');
      searchOrigin.current = '';
      setMobileDrillOpen(false);
      setDrillDir('none');
      setHeaderScrolled(false);
      const restoreTarget = prevFocusRef.current;
      prevFocusRef.current = null;
      if (restoreTarget) {
        const raf = window.requestAnimationFrame(() => {
          if (restoreTarget.isConnected) {
            restoreTarget.focus({ preventScroll: true });
          }
        });
        return () => window.cancelAnimationFrame(raf);
      }
    }
    return undefined;
  }, [isOpen]);

  useEffect(() => {
    if (!externalNavTarget || externalNavTarget.seq <= 0 || externalNavTarget.seq <= lastHandledNavSeqRef.current) return;
    lastHandledNavSeqRef.current = externalNavTarget.seq;
    searchOrigin.current = '';
    setActiveCategory(externalNavTarget.category);
    setSearchQuery('');
    setDrillDir(isMobile ? 'forward' : 'none');
    if (isMobile) setMobileDrillOpen(true);
    const requestedSub = (externalNavTarget.subView ?? externalNavTarget.pluginSubView)?.trim() || undefined;
    if (externalNavTarget.category === 'plugins') {
      setPluginSubTarget({ view: (requestedSub as PluginSubView | undefined) ?? 'root', seq: externalNavTarget.seq });
      setConnSubTarget({ seq: 0 });
      setUsageView('root');
    } else if (externalNavTarget.category === 'usage') {
      setUsageView(requestedSub === 'local' || requestedSub === 'workstations' || (requestedSub === 'magpie' && magpiePlugin) ? requestedSub : 'root');
      setConnSubTarget({ seq: 0 });
      setPluginSubTarget({ seq: 0 });
    } else if (externalNavTarget.category === 'connection') {
      setConnSubTarget({ view: (requestedSub as 'root' | 'model' | 'agenthub' | 'gateway' | undefined) ?? 'root', seq: externalNavTarget.seq });
      setPluginSubTarget({ seq: 0 });
      setUsageView('root');
    } else {
      setConnSubTarget({ seq: 0 });
      setPluginSubTarget({ seq: 0 });
      setUsageView('root');
    }
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [externalNavTarget, isMobile, Boolean(magpiePlugin)]);

  useEffect(() => {
    const prev = prevLayoutRef.current;
    prevLayoutRef.current = { open: isOpen, mobile: isMobile };
    if (isOpen && prev.open && isMobile && !prev.mobile) {
      setMobileDrillOpen(true);
      setDrillDir('none');
    }
  }, [isOpen, isMobile]);

  const [drillDir, setDrillDir] = useState<'none' | 'forward' | 'back'>('none');
  const usageDetail = activeCategory === 'usage' && usageView !== 'root' && !searchQuery.trim() && (!isMobile || effectiveMobileDrillOpen);
  const navigateUsage = useCallback((view: UsageSubView) => {
    setDrillDir(view === 'root' ? 'back' : 'forward');
    setUsageView(view);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setHeaderScrolled(false);
    scheduleFocus(() => detailInnerRef.current);
  }, [scheduleFocus]);
  const back = useRef<() => void>(() => {});
  back.current = () => {
    if (searchQuery) {
      searchOrigin.current = '';
      setDrillDir('none');
      setSearchQuery('');
      scheduleFocus(() => searchInputRef.current);
    }
    else if (usageDetail) navigateUsage('root');
    else if (searchOrigin.current) {
      setSearchQuery(searchOrigin.current);
      searchOrigin.current = '';
      setDrillDir('back');
      setMobileDrillOpen(false);
      scheduleFocus(() => searchInputRef.current);
    }
    else if (isMobile && effectiveMobileDrillOpen) {
      const catId = activeCategory;
      setDrillDir('back');
      setMobileDrillOpen(false);
      scheduleFocus(() =>
        pageRef.current?.querySelector<HTMLElement>(`[data-settings-cat="${catId}"]`) ?? null,
      );
    }
    else store.setSettingsOpen(false);
  };
  useLayoutEffect(() => {
    if (isOpen) return registerOverlayBackHandler(() => back.current());
  }, [isOpen]);

  const handleSelectCategory = useCallback((id: SettingsCategoryId, fromSearch = false) => {
    searchOrigin.current = fromSearch ? searchQuery : '';
    setDrillDir(isMobile ? 'forward' : 'none');
    setActiveCategory(id);
    setConnSubTarget({ seq: 0 });
    setPluginSubTarget({ seq: 0 });
    setUsageView('root');
    setSearchQuery('');
    if (isMobile) setMobileDrillOpen(true);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setHeaderScrolled(false);
    if (isMobile || fromSearch) scheduleFocus(() => detailInnerRef.current);
  }, [isMobile, scheduleFocus, searchQuery]);

  const handleScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop > 8;
    setHeaderScrolled((prev) => (prev === next ? prev : next));
  }, []);

  const localizedConn = formatLocalizedConnectionLabel(store, locale, t);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const platformCtx = usePlatformGateway();
  const activeDraftEndpoint = agentHub?.draftScope?.endpoint || getStoredGatewayBaseUrl();
  const showMobileOnly = !isPlatformGateway && isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);

  const onlineRunnersCount = (agentHub?.runners ?? []).filter((r) => r.online).length;

  const categories = useMemo<ReadonlyArray<SettingsNavDef>>(
    () =>
      isPlatformGateway
        ? [
            {
              id: 'connection',
              label: isEn ? 'Account & Security' : '账号与安全',
              summary: platformCtx.account?.user.email || 'Osmat',
              icon: <IconShieldKey size={16} />,
              keywords: 'account 账号 security 密码 password sessions 会话 avatar 头像 workspace 工作区 sign out 退出',
            },
            {
              id: 'plugins',
              label: isEn ? 'Workstations & Devices' : '设备与工作站',
              summary: isEn ? `${onlineRunnersCount} online · Binding & Remote` : `${onlineRunnersCount} 台在线 · 绑定码与远控`,
              icon: <IconMonitor size={16} />,
              keywords: 'devices 设备 binding 绑定码 runner osmat-runner workstation 工作站 远控 telemetry 硬件',
            },
            {
              id: 'usage',
              label: isEn ? 'Usage & Capabilities' : '用量与能力',
              summary: isEn ? 'Tokens · Cost · MCP · Plugins' : 'Token · 费用 · MCP 与插件',
              icon: <IconBarChart size={16} />,
              keywords: 'usage 用量 统计 insights token cost 费用 mcp skills plugins 插件',
            },
            {
              id: 'chat',
              label: t.secChat,
              summary: isEn ? 'Thinking, Tools & Drafts' : '思考过程 · 工具合并 · 草稿',
              icon: <IconChat size={16} />,
              keywords: `${t.secChat} steer queue reasoning 思考过程 tool 工具合并 draft 草稿 代码换行 shortcuts 快捷键 keyboard 键盘`,
            },
            {
              id: 'notifications',
              label: t.secNotifications,
              summary: isEn ? 'Web Push & Alerts' : '浏览器推送与提醒',
              icon: <IconAlertFence size={16} />,
              keywords: `${t.secNotifications} notify 通知 提醒 审批 web push 推送`,
            },
            {
              id: 'appearance',
              label: isEn ? 'Appearance & Backdrop' : '外观与背景',
              summary: prefs.surfaceStyle === 'solid' ? t.surfaceSolid : t.surfaceAcrylic,
              icon: <IconSpark size={16} />,
              keywords: `${t.secAppearance} language 语言 主题 theme 亚克力 磨砂 acrylic 壁纸 wallpaper 字体 accent 桂花`,
            },
            {
              id: 'system',
              label: isEn ? 'Audit & About' : '审计与关于',
              summary: `v${clientVersion}`,
              icon: <IconPlugins size={16} />,
              keywords: 'audit 审计 日志 about 关于 version 版本 download 下载 reset 重置',
            },
          ]
        : [
      {
        id: 'connection',
        label: isEn ? 'Account & Models' : '账号与模型',
        summary: store.settings.hasAgentHubAuth
          ? formatHostSummary(store.settings.agentHubBaseUrl) || 'AgentHub'
          : localizedConn,
        icon: <IconShieldKey size={16} />,
        keywords: 'account 账号 AgentHub api key model 模型 连接 网关 agenthub local hub 本机控制面',
      },
      {
        id: 'usage',
        label: isEn ? 'Usage & Insights' : '用量统计',
        summary: agentHub?.configured && store.settings.hasAgentHubAuth
          ? (isEn ? `${onlineRunnersCount} PCs · Tokens & Cost` : `${onlineRunnersCount} 台工作站 · Token 与费用`)
          : (isEn ? 'Workstations · Magpie · Local' : '工作站 · Magpie · 本机'),
        icon: <IconBarChart size={16} />,
        keywords: 'usage 用量 统计 洞察 insights token cost 费用 quota 配额 账本 mcp skills',
      },
      {
        id: 'plugins',
        label: isEn ? 'Runner, Devices & Plugins' : '执行器、跨端与插件',
        summary: isEn ? 'Runner · Local MCP · Plugins' : 'osmat-runner · 本地 MCP · 插件',
        icon: <IconPlugins size={16} />,
        keywords: 'plugin 插件 mcp local_mcp mcp.json 本地 magpie dovet runner osmat-runner 跨端 远程操控 手机操控电脑 电脑操控手机 定时任务 schedule cron 自动化 本机电脑状态 cpu 内存 磁盘 硬件 窗口巡检',
      },
      {
        id: 'chat',
        label: t.secChat,
        summary: isEn ? 'Thinking, Tools & Skills' : '思考过程 · 工具合并 · 技能',
        icon: <IconChat size={16} />,
        keywords: `${t.secChat} steer queue reasoning 思考过程 tool 工具合并 上下文 压缩 compact context 技能 skills .osmat 配置 目录 代码换行 shortcuts 快捷键 keyboard 键盘`,
      },
      {
        id: 'notifications',
        label: showMobileOnly ? (isEn ? 'Alerts & Keep-Alive' : '通知与后台保活') : t.secNotifications,
        summary: showMobileOnly
          ? (isEn ? 'Keep-alive · FCM · ntfy' : '后台保活 · FCM · ntfy')
          : (prefs.notifications.ntfyEnabled ? 'ntfy' : (isEn ? 'System alerts' : '系统提醒')),
        icon: <IconAlertFence size={16} />,
        keywords: showMobileOnly
          ? `${t.secNotifications} notify 通知 提醒 审批 ntfy push fcm 振动 haptics 保活 后台 省电 白名单`
          : `${t.secNotifications} notify 通知 提醒 审批 ntfy push 免打扰`,
      },
      {
        id: 'appearance',
        label: isEn ? 'Appearance & Backdrop' : '外观与背景',
        summary: prefs.surfaceStyle === 'solid' ? t.surfaceSolid : t.surfaceAcrylic,
        icon: <IconSpark size={16} />,
        keywords: `${t.secAppearance} language 语言 主题 theme 亚克力 磨砂 玻璃 acrylic 透明度 壁纸 wallpaper 字体 accent 桂花`,
      },
      {
        id: 'system',
        label: showMobileOnly
          ? (isEn ? 'Device & About' : '设备与关于')
          : (isEn ? 'Desktop & About' : '桌面与关于'),
        summary: `v${clientVersion}`,
        icon: <IconMonitor size={16} />,
        keywords: showMobileOnly
          ? 'device 设备 version 版本 update 检查更新 reset 重置 android shizuku termux 保活'
          : 'desktop 桌面 tray 托盘 zoom 缩放 version 版本 update 检查更新 reset 重置 自启',
      },
    ],
    [agentHub?.configured, isEn, isPlatformGateway, localizedConn, onlineRunnersCount, platformCtx.account?.user.email, prefs.notifications.ntfyEnabled, prefs.surfaceStyle, showMobileOnly, store.serverVersion, store.settings.agentHubBaseUrl, store.settings.hasAgentHubAuth, t],
  );

  if (typeof document === 'undefined') return null;

  const q = searchQuery.trim().toLowerCase();
  const matchedCategories = q
    ? categories.filter(
        (c) =>
          c.label.toLowerCase().includes(q) ||
          c.summary.toLowerCase().includes(q) ||
          c.keywords.toLowerCase().includes(q),
      )
    : categories;

  const activeDef = categories.find((c) => c.id === activeCategory) ?? categories[0]!;
  const usageTitles = { root: activeDef.label, workstations: isEn ? 'Workstation Usage & Capabilities' : '工作站用量与能力', magpie: isEn ? 'Magpie Quotas & Ledger' : 'Magpie 配额与用量账本', local: isEn ? 'Local Osmat Activity' : '本机 Osmat 会话统计' };
  const showMobileIndex = isMobile && !effectiveMobileDrillOpen && !q;

  const renderActivePane = () => {
    if (isPlatformGateway) {
      switch (activeCategory) {
        case 'connection':
          return (
            <PlatformAccountPanel
              store={store}
              onWorkspaceSwitched={() => {
                agentHub?.clearRemoteTarget();
                void agentHub?.refreshSnapshot({ forceHello: true });
              }}
            />
          );
        case 'plugins':
          return <PlatformDevicesPanel store={store} agentHub={agentHub} remoteDesktop={remoteDesktop} />;
        case 'usage':
          return (
            <div className="settings-pane-stack">
              <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 220 }} />}>
                <PlatformInsightsPanel key={agentHub?.endpointKey ?? 'none'} runners={agentHub?.runners ?? []} onToast={store.pushToast} />
              </Suspense>
            </div>
          );
        case 'chat':
          return (
            <SettingsChatPanel
              store={store}
              prefs={prefs}
              updateUiPrefs={updateUiPrefs}
              settingsOpen={isOpen}
              isMobile={isMobile}
              draftEndpoint={activeDraftEndpoint}
              onOpenShortcuts={onOpenShortcuts}
            />
          );
        case 'notifications':
          return <PlatformNotificationsPanel store={store} prefs={prefs} updateUiPrefs={updateUiPrefs} />;
        case 'appearance':
          return (
            <SettingsAppearanceSection
              themeMode={themeMode}
              onThemeModeChange={onThemeModeChange}
              prefs={prefs}
              updateUiPrefs={updateUiPrefs}
              customMediaObjectUrl={customMediaObjectUrl}
              setCustomMediaObjectUrl={setCustomMediaObjectUrl}
              onToast={store.pushToast}
              settingsOpen={isOpen}
              isMobile={isMobile}
            />
          );
        case 'system':
          return <PlatformSystemAuditPanel store={store} resetAppearance={resetAppearance} />;
      }
    }
    switch (activeCategory) {
      case 'connection':
        return (
          <SettingsConnectionPanel
            store={store}
            settingsOpen={isOpen}
            initialSubView={connSubTarget.view}
            initialSubViewSeq={connSubTarget.seq}
            onRefreshMagpiePlugin={magpiePlugin?.reloadConfig}
          />
        );
      case 'usage':
        return (
          <SettingsUsagePanel
            store={store}
            agentHub={agentHub}
            magpiePlugin={magpiePlugin}
            subView={usageView}
            onNavigate={navigateUsage}
            onOpenPlatformLogin={() => {
              setDrillDir('none');
              setActiveCategory('connection');
              setConnSubTarget((prev) => ({ view: 'agenthub', seq: prev.seq + 1 }));
            }}
            onOpenMagpieConfig={() => {
              setDrillDir('none');
              setActiveCategory('plugins');
              setPluginSubTarget((prev) => ({ view: 'magpie', seq: prev.seq + 1 }));
            }}
          />
        );
      case 'appearance':
        return (
          <SettingsAppearanceSection
            themeMode={themeMode}
            onThemeModeChange={onThemeModeChange}
            prefs={prefs}
            updateUiPrefs={updateUiPrefs}
            customMediaObjectUrl={customMediaObjectUrl}
            setCustomMediaObjectUrl={setCustomMediaObjectUrl}
            onToast={store.pushToast}
            settingsOpen={isOpen}
            isMobile={showMobileOnly}
          />
        );
      case 'chat':
        return (
          <SettingsChatPanel
            store={store}
            prefs={prefs}
            updateUiPrefs={updateUiPrefs}
            settingsOpen={isOpen}
            isMobile={isMobile}
            draftEndpoint={activeDraftEndpoint}
            onOpenShortcuts={onOpenShortcuts}
          />
        );
      case 'notifications':
        return <SettingsNotificationsPanel store={store} prefs={prefs} updateUiPrefs={updateUiPrefs} settingsOpen={isOpen} isMobile={isMobile} />;
      case 'plugins':
        return (
          <SettingsPluginsPanel
            store={store}
            agentHub={agentHub}
            magpiePlugin={magpiePlugin}
            dovetPlugin={dovetPlugin}
            remoteDesktop={remoteDesktop}
            prefs={prefs}
            updateUiPrefs={updateUiPrefs}
            isMobile={isMobile}
            onOpenDovetStage={onOpenDovetStage}
            onOpenLocalSession={onOpenLocalSession}
            settingsOpen={isOpen}
            initialSubView={pluginSubTarget.view}
            initialSubViewSeq={pluginSubTarget.seq}
          />
        );
      case 'system':
        return (
          <SettingsSystemPanel
            store={store}
            inTauriHost={inTauriHost}
            isMobile={isMobile}
            prefs={prefs}
            updateUiPrefs={updateUiPrefs}
            resetAppearance={resetAppearance}
          />
        );
    }
  };

  return createPortal(
    <div
      ref={pageRef}
      tabIndex={-1}
      className={`settings-page${isOpen ? '' : ' is-cached-hidden'}`}
      role="dialog"
      aria-modal={isOpen ? 'true' : undefined}
      aria-hidden={!isOpen ? true : undefined}
      aria-labelledby="osmat-settings-title"
      inert={!isOpen || undefined}
    >
      <header
        className="ht-settings-header"
        data-scrolled={headerScrolled ? 'true' : undefined}
        onMouseDown={inTauriHost ? handleDesktopDragMouseDown : undefined}
      >
        <div className="ht-settings-header-inner">
          <div className="ht-settings-title-group">
            <button
              type="button"
              className="remote-icon-btn"
              aria-label={usageDetail ? (isEn ? 'Back to usage' : '返回用量统计') : (isEn ? 'Back' : '返回上一级')}
              onClick={consumeTopOverlayBack}
            >
              <IconArrowLeft size={18} />
            </button>
            <h1 id="osmat-settings-title">
              {usageDetail ? usageTitles[usageView] : isMobile && effectiveMobileDrillOpen ? activeDef.label : t.settings}
            </h1>
          </div>

          <div className="ht-settings-header-right">
            {!(isMobile && usageDetail) && <div className="ht-settings-search" data-no-drag="true">
              <IconSearch size={14} style={{ color: 'var(--remote-muted)', flexShrink: 0 }} />
              <label htmlFor={`${baseId}-search`} className="visually-hidden">{t.settingsSearchPlaceholder}</label>
              <input
                ref={searchInputRef}
                id={`${baseId}-search`}
                type="search"
                placeholder={t.settingsSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => { searchOrigin.current = ''; setDrillDir('none'); setSearchQuery(e.target.value); }}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="remote-search-clear"
                  aria-label={isEn ? 'Clear search' : '清除搜索'}
                  onClick={() => {
                    searchOrigin.current = '';
                    setDrillDir('none');
                    setSearchQuery('');
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <IconClose size={12} />
                </button>
              ) : null}
            </div>}
            <DesktopWindowControls inTauriHost={inTauriHost} />
          </div>
        </div>
      </header>

      <div className="settings-md-body">
        {!isMobile ? (
          <aside className="settings-md-nav" aria-label={isEn ? 'Settings categories' : '设置分类'}>
            {categories.map((cat) => {
              const selected = activeCategory === cat.id && !q;
              return (
                <button
                  key={cat.id}
                  type="button"
                  className={`settings-md-nav-item${selected ? ' active' : ''}`}
                  aria-current={selected ? 'page' : undefined}
                  onClick={() => handleSelectCategory(cat.id, false)}
                >
                  <span className="settings-md-nav-icon">{cat.icon}</span>
                  <span className="settings-md-nav-label">{cat.label}</span>
                </button>
              );
            })}
          </aside>
        ) : null}

        <div ref={scrollRef} className="settings-md-detail" onScroll={handleScroll}>
          <div
            ref={detailInnerRef}
            tabIndex={-1}
            key={showMobileIndex ? 'index' : q ? 'search' : `${activeCategory}:${usageView}`}
            className="settings-md-detail-inner"
            data-dir={enteringMobileWhileOpen ? 'none' : drillDir}
          >
            {q ? (
              <div className="ht-section-card">
                {matchedCategories.length === 0 ? (
                  <div style={{ textAlign: 'center', padding: '32px 16px', color: 'var(--remote-muted)', fontSize: 14 }}>
                    {t.settingsNoMatch}
                  </div>
                ) : (
                  matchedCategories.map((cat, idx) => (
                    <div key={cat.id}>
                      {idx > 0 ? <div className="ht-divider" /> : null}
                      <button
                        type="button"
                        className="ht-row ht-row-interactive"
                        onClick={() => handleSelectCategory(cat.id, true)}
                      >
                        <span className="ht-icon-tile">{cat.icon}</span>
                        <span className="ht-row-main">
                          <span className="ht-row-title">{cat.label}</span>
                          <span className="ht-row-detail">{cat.summary}</span>
                        </span>
                        <span className="ht-row-end">
                          <IconChevronRight size={15} />
                        </span>
                      </button>
                    </div>
                  ))
                )}
              </div>
            ) : showMobileIndex ? (
              <div className="ht-section-card">
                {categories.map((cat, idx) => (
                  <div key={cat.id}>
                    {idx > 0 ? <div className="ht-divider" /> : null}
                    <button
                      type="button"
                      data-settings-cat={cat.id}
                      className="ht-row ht-row-interactive"
                      onClick={() => handleSelectCategory(cat.id, false)}
                    >
                      <span className="ht-icon-tile">{cat.icon}</span>
                      <span className="ht-row-main">
                        <span className="ht-row-title">{cat.label}</span>
                        <span className="ht-row-detail">{cat.summary}</span>
                      </span>
                      <span className="ht-row-end">
                        <IconChevronRight size={15} />
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              renderActivePane()
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
});

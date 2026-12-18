/**
 * Osmat v2.5.5 — Native Master-Detail Settings Workspace (`OsmatSettingsPage.tsx`).
 * - Desktop (`> 760px`): Left category rail + right dedicated inline content pane (zero floating modal popups, zero jumps to right sidebar).
 * - Mobile (`<= 760px`): Clean 2-level hierarchical drill-down (category list -> dedicated pane with back button).
 * - Single unified frameless header with drag support & Windows 11 caption controls on desktop.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n/messages';
import type { OsmatUiPreferences } from '../state/uiPreferences';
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
import { SettingsConnectionPanel } from './SettingsConnectionPanel';
import { SettingsPluginsPanel, SettingsSystemPanel, type PluginSubView } from './SettingsPluginsAndSystemPanels';
import { SettingsUsagePanel, type UsageSubView } from './SettingsUsagePanel';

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
  isMobile?: boolean;
  inTauriHost?: boolean;
  themeMode: OsmatThemeMode;
  onThemeModeChange: (mode: OsmatThemeMode) => void;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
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
  const wasOpenRef = useRef<boolean>(false);
  const prevFocusRef = useRef<HTMLElement | null>(null);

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
      setConnSubTarget({ seq: 0 });
      setPluginSubTarget({ seq: 0 });
      setUsageView('root');
      setSearchQuery('');
      searchOrigin.current = '';
      setMobileDrillOpen(false);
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
    if (!externalNavTarget || externalNavTarget.seq <= 0) return;
    setActiveCategory(externalNavTarget.category);
    setSearchQuery('');
    if (isMobile) setMobileDrillOpen(true);
    const requestedSub = externalNavTarget.subView ?? externalNavTarget.pluginSubView;
    if (externalNavTarget.category === 'plugins' && requestedSub) {
      setPluginSubTarget({ view: requestedSub as PluginSubView, seq: externalNavTarget.seq });
    } else if (externalNavTarget.category === 'usage') {
      setUsageView(requestedSub === 'local' || requestedSub === 'workstations' || (requestedSub === 'magpie' && magpiePlugin) ? requestedSub : 'root');
    } else if (externalNavTarget.category === 'connection' && requestedSub) {
      setConnSubTarget({ view: requestedSub as 'root' | 'model' | 'agenthub' | 'gateway', seq: externalNavTarget.seq });
    }
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [externalNavTarget, isMobile, Boolean(magpiePlugin)]);

  const usageDetail = activeCategory === 'usage' && usageView !== 'root' && !searchQuery.trim() && (!isMobile || mobileDrillOpen);
  const navigateUsage = useCallback((view: UsageSubView) => {
    setUsageView(view);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setHeaderScrolled(false);
  }, []);
  const back = useRef<() => void>(() => {});
  back.current = () => {
    if (searchQuery) setSearchQuery('');
    else if (usageDetail) navigateUsage('root');
    else if (searchOrigin.current) {
      setSearchQuery(searchOrigin.current);
      searchOrigin.current = '';
      setMobileDrillOpen(false);
    }
    else if (isMobile && mobileDrillOpen) setMobileDrillOpen(false);
    else store.setSettingsOpen(false);
  };
  useLayoutEffect(() => {
    if (isOpen) return registerOverlayBackHandler(() => back.current());
  }, [isOpen]);

  const handleSelectCategory = useCallback((id: SettingsCategoryId) => {
    searchOrigin.current = searchQuery;
    setActiveCategory(id);
    setConnSubTarget({ seq: 0 });
    setPluginSubTarget({ seq: 0 });
    setUsageView('root');
    setSearchQuery('');
    if (isMobile) setMobileDrillOpen(true);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setHeaderScrolled(false);
  }, [isMobile, searchQuery]);

  const handleScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop > 8;
    setHeaderScrolled((prev) => (prev === next ? prev : next));
  }, []);

  const localizedConn = formatLocalizedConnectionLabel(store, locale, t);
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);

  const onlineRunnersCount = (agentHub?.runners ?? []).filter((r) => r.online).length;

  const categories = useMemo<ReadonlyArray<SettingsNavDef>>(
    () => [
      {
        id: 'connection',
        label: isEn ? 'Account & Models' : '账号与模型',
        summary: store.settings.hasAgentHubAuth ? 'AgentHub' : localizedConn,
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
        summary: isEn ? 'Runner · Cross-Device · Dovet' : 'osmat-runner · 跨端互控 · 插件',
        icon: <IconPlugins size={16} />,
        keywords: 'plugin 插件 magpie dovet runner osmat-runner 跨端 远程操控 手机操控电脑 电脑操控手机 本机电脑状态 cpu 内存 磁盘 硬件 窗口巡检',
      },
      {
        id: 'chat',
        label: t.secChat,
        summary: isEn ? 'Thinking, Tools & Skills' : '思考过程 · 工具合并 · 技能',
        icon: <IconChat size={16} />,
        keywords: `${t.secChat} steer queue reasoning 思考过程 tool 工具合并 上下文 压缩 compact context 技能 skills .osmat 配置 目录 代码换行`,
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
    [agentHub?.configured, isEn, localizedConn, onlineRunnersCount, prefs.notifications.ntfyEnabled, prefs.surfaceStyle, showMobileOnly, store.serverVersion, store.settings.hasAgentHubAuth, t],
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
  const showMobileIndex = isMobile && !mobileDrillOpen && !q;

  const renderActivePane = () => {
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
              setActiveCategory('connection');
              setConnSubTarget((prev) => ({ view: 'agenthub', seq: prev.seq + 1 }));
            }}
            onOpenMagpieConfig={() => {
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
        return <SettingsChatPanel store={store} prefs={prefs} updateUiPrefs={updateUiPrefs} settingsOpen={isOpen} isMobile={isMobile} />;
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
              {usageDetail ? usageTitles[usageView] : isMobile && mobileDrillOpen ? activeDef.label : t.settings}
            </h1>
          </div>

          <div className="ht-settings-header-right">
            {!(isMobile && usageDetail) && <div className="ht-settings-search" data-no-drag="true">
              <IconSearch size={14} style={{ color: 'var(--remote-muted)', flexShrink: 0 }} />
              <label htmlFor={`${baseId}-search`} className="visually-hidden">{t.settingsSearchPlaceholder}</label>
              <input
                id={`${baseId}-search`}
                type="search"
                placeholder={t.settingsSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery ? (
                <button type="button" className="remote-search-clear" aria-label="Clear" onClick={() => setSearchQuery('')}>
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
                  onClick={() => handleSelectCategory(cat.id)}
                >
                  <span className="settings-md-nav-icon">{cat.icon}</span>
                  <span className="settings-md-nav-label">{cat.label}</span>
                </button>
              );
            })}
          </aside>
        ) : null}

        <div ref={scrollRef} className="settings-md-detail" onScroll={handleScroll}>
          <div className="settings-md-detail-inner">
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
                        onClick={() => handleSelectCategory(cat.id)}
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
                      className="ht-row ht-row-interactive"
                      onClick={() => handleSelectCategory(cat.id)}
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

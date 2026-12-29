/** Osmat workbench and stage navigation. Author: Tanner */
import './styles/workbenchStyles';
import { lazy, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { AppDeferredOverlays } from './components/AppDeferredOverlays';
import { DynamicBackdrop } from './components/DynamicBackdrop';
import { bindExternalLinks, localPageUrl } from './utils/externalLinks';
import { resolveHubApiUrl } from './state/productApiClient';
import { LazyStageSlot } from './components/LazyStageSlot';
import { Sidechat } from './components/Sidechat';
import { OsmatRemoteComposer } from './components/OsmatRemoteComposer';
import { OsmatRemoteHeader } from './components/OsmatRemoteHeader';
import { OsmatRemoteSidebar } from './components/OsmatRemoteSidebar';
import { OsmatWelcome } from './components/OsmatWelcome';
import { ProductToastViewport } from './components/ProductToastViewport';
import { SettingsLoadingShell } from './components/SettingsLoadingShell';
import {
  applyOsmatTheme,
  readStoredOsmatTheme,
  resolveOsmatTheme,
  type OsmatThemeMode,
} from './utils/osmatTheme';
import { I18nProvider, getMessages, type OsmatLocale } from './i18n/messages';
import { setHeaderScrolledFast } from './state/ephemeralStores';
import { applyUiPrefsToDom, useUiPreferences } from './state/uiPreferences';
import { useAndroidPushAndDeepLink } from './state/androidPushSync';
import { hasInitialRemoteDeepLink, useWebPushDeepLink } from './state/useWebPushDeepLink';
import { useAppNotifications } from './state/useAppNotifications';
import { SessionReadProvider } from './state/sessionReadState';
import { useAgentHubStore } from './state/useAgentHubStore';
import { useDeferredOptionalPlugins } from './state/useDeferredOptionalPlugins';
import { useProductStore } from './state/useProductStore';
import { useRemoteDesktopStore } from './state/useRemoteDesktopStore';
import { useMobileComposerFold } from './utils/useMobileComposerFold';
import {
  readPersistedStageState,
  writePersistedStageState,
  type PrimaryStageId,
} from './utils/experienceContinuity';
import { useAppGlobalShortcuts } from './utils/useAppGlobalShortcuts';
import { createHysteresisLatch, triggerTactileFeedback } from './utils/interactionPhysics';
import {
  isMobilePlatformContext,
  isTauriDesktopHost,
  syncDesktopCloseToTray,
  syncDesktopWindowZoom,
  useTauriDesktopLifecycle,
} from './utils/tauriHostBridge';
import { useDesktopNotificationDeepLink } from './state/useDesktopNotificationDeepLink';
import { resolveEffectivePrimaryStage, useDisabledPluginStageReset } from './utils/pluginStageGuard';
import { MOBILE_LAYOUT_QUERY, useMobileGesturesAndViewport } from './utils/useMobileGesturesAndViewport';
import { resolveWorkspaceDocumentTitle, useDocumentMetadata } from './utils/useDocumentMetadata';
import {
  isSettingsChunkReady,
  preloadAgentHubMain,
  preloadCommandPalette,
  preloadContextSidebar,
  preloadKeyboardShortcuts,
  preloadSettingsPage,
  scheduleIdlePreloads,
} from './utils/viewPreloader';
import { HostPluginStages, createBuiltinHostPluginRegistry } from './plugins';
import type { SettingsCategoryId, SettingsExternalNavTarget } from './components/OsmatSettingsPage';

const AgentHubMainStage = lazy(() => preloadAgentHubMain().then((m) => ({ default: m.AgentHubMainStage })));
const OsmatContextSidebar = lazy(() => preloadContextSidebar().then((m) => ({ default: m.OsmatContextSidebar })));
const CommandPaletteModal = lazy(() => preloadCommandPalette().then((m) => ({ default: m.CommandPaletteModal })));
const CheckpointsModal = lazy(() => preloadCommandPalette().then((m) => ({ default: m.CheckpointsModal })));
const KeyboardShortcutsModal = lazy(() => preloadKeyboardShortcuts().then((m) => ({ default: m.KeyboardShortcutsModal })));
const OsmatSettingsPage = lazy(() => preloadSettingsPage().then((m) => ({ default: m.OsmatSettingsPage })));
const OsmatRemoteTimeline = lazy(() => import('./components/OsmatRemoteTimeline').then((m) => ({ default: m.OsmatRemoteTimeline })));
const SessionForkDialog = lazy(() => import('./components/SessionForkDialog').then((m) => ({ default: m.SessionForkDialog })));

export function resolveEffectiveDesktopZoom(
  hostPlatform: string | undefined,
  connectionMode: string | undefined,
  isMobileViewport: boolean,
  zoomPct: number,
): number {
  return isMobilePlatformContext(hostPlatform, connectionMode, isMobileViewport) ? 1 : zoomPct / 100;
}

export function App() {
  const [initialStage] = useState(readPersistedStageState);
  const [primaryStage, setPrimaryStage] = useState<PrimaryStageId>(initialStage.stage);
  const stageTrail = useRef<Array<{ stage: PrimaryStageId; plugin?: string }>>([]);
  const [settingsNavTarget, setSettingsNavTarget] = useState<SettingsExternalNavTarget | null>(null);
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategoryId>('connection');
  const [forkSessionId, setForkSessionId] = useState<string | null>(null);
  const settingsNavSeqRef = useRef(0);

  const openModelSettingsRef = useRef<() => void>(() => {});
  const [themeMode, setThemeMode] = useState<OsmatThemeMode>(readStoredOsmatTheme);
  const themeModeRef = useRef<OsmatThemeMode>(themeMode);
  themeModeRef.current = themeMode;
  const {
    prefs,
    updateUiPrefs,
    resetAppearance,
    customMediaObjectUrl,
    setCustomMediaObjectUrl,
  } = useUiPreferences(themeMode, setThemeMode);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const store = useProductStore({
    onOpenModelSettings: () => openModelSettingsRef.current(),
    initialLocalSessionId: initialStage.lastLocalSessionId,
    suggestedReplies: prefs.chat.suggestedReplies,
  });
  const inTauriHost = isTauriDesktopHost();
  const agentHub = useAgentHubStore({
    native: inTauriHost && localPageUrl(new URL(resolveHubApiUrl('/'), window.location.href).href) ? store : undefined,
    fallbackOsmatModels: store.models, gatewayBaseUrl: store.gatewayBaseUrl,
    agentHubBaseUrl: store.settings.agentHubBaseUrl,
    hasAgentHubAuth: store.settings.hasAgentHubAuth,
    agentHubTokenMasked: store.settings.agentHubTokenMasked, agentHubAuthFingerprint: store.settings.agentHubAuthFingerprint,
    initialTarget: hasInitialRemoteDeepLink() ? null : initialStage.lastRemoteTarget,
    isEn: prefs.locale === 'en', onToast: store.pushToast,
  });
  const {
    magpiePlugin,
    dovetPlugin,
    shouldMountPluginRuntimes,
    setLiveMagpiePlugin,
    setLiveDovetPlugin,
    handleToolsChanged: handlePluginToolsChanged,
    handleIncomingOsmatItem: handleIncomingDovetOsmatItem,
  } = useDeferredOptionalPlugins({
    initialStage: initialStage.stage,
    primaryStage,
    connectionMode: store.connectionMode,
    settingsOpen: store.settingsOpen,
    settingsCategory,
    hostOptionalPlugins: store.hostCapabilities.optionalPlugins,
    refreshCompiledPrompt: store.refreshCompiledPrompt,
    prefsRef,
  });
  const remoteDesktop = useRemoteDesktopStore();
  const msg = getMessages(prefs.locale);
  const pluginRegistry = useMemo(
    () =>
      createBuiltinHostPluginRegistry({
        connectionMode: store.connectionMode,
        store,
        magpiePlugin,
        dovetPlugin,
        messages: msg,
      }),
    [store, magpiePlugin, dovetPlugin, msg],
  );
  const effectivePrimaryStage = resolveEffectivePrimaryStage(primaryStage, pluginRegistry);
  const { mountedPluginStages, markStageMounted } = useDisabledPluginStageReset({
    primaryStage,
    setPrimaryStage,
    stageTrail,
    registry: pluginRegistry,
  });

  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia(MOBILE_LAYOUT_QUERY).matches,
  );
  const [isCompactOverlay, setIsCompactOverlay] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 1120px)').matches : false,
  );
  const isArtifactEmbed =
    typeof window !== 'undefined' &&
    (window.location.origin === 'null' || window.location.pathname.startsWith('/a/'));
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState<boolean>(false);
  const [settingsWarmed, setSettingsWarmed] = useState<boolean>(isSettingsChunkReady);
  const headerLatchRef = useRef(createHysteresisLatch(12, 4, false));

  const setLocale = useCallback(
    (next: OsmatLocale) => updateUiPrefs((p) => ({ ...p, locale: next })),
    [updateUiPrefs],
  );

  const backStage = () => {
    if (effectivePrimaryStage === 'local') return false;
    const origin = stageTrail.current.pop();
    setPrimaryStage(origin?.stage ?? 'local');
    if (origin?.plugin) openSettingsAt('plugins', origin.plugin);
    return true;
  };
  useMobileGesturesAndViewport(store, isMobile, () => {
    if (backStage()) return true;
    if (!document.documentElement.hasAttribute('data-osmat-floating') || !(agentHub.activeTarget || store.activeSession)) return false;
    agentHub.clearRemoteTarget();
    store.openWelcome();
    return true;
  }, isCompactOverlay);
  useEffect(() => bindExternalLinks(() => store.pushToast(
    prefs.locale === 'en' ? 'Could not open this link.' : '无法打开此链接，请检查默认应用',
  )), [prefs.locale, store.pushToast]);

  useEffect(() => {
    return scheduleIdlePreloads({
      magpieEnabled: pluginRegistry.isPluginEnabled('magpie'),
      includeMobilePanels: isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile),
      onSettingsWarmed: () => setSettingsWarmed(true),
    });
  }, [isMobile, pluginRegistry, store.connectionMode, store.hostCapabilities.platform]);

  useEffect(() => {
    if (store.settingsOpen && !settingsWarmed) setSettingsWarmed(true);
  }, [store.settingsOpen, settingsWarmed]);

  useEffect(() => {
    if (!magpiePlugin.sheetOpen) return;
    magpiePlugin.setSheetOpen(false);
    switchPrimaryStage('magpie');
    store.setSettingsOpen(false);
  }, [agentHub, magpiePlugin.sheetOpen, magpiePlugin.setSheetOpen, store.setSettingsOpen]);

  useEffect(() => {
    writePersistedStageState({
      stage: primaryStage,
      lastRemoteTarget: agentHub.activeTarget,
      lastLocalSessionId: store.persistedLocalSessionId ?? null,
    });
  }, [primaryStage, agentHub.activeTarget, store.persistedLocalSessionId]);

  useDocumentMetadata({
    locale: prefs.locale,
    title: resolveWorkspaceDocumentTitle({
      locale: prefs.locale,
      settingsOpen: store.settingsOpen,
      primaryStage: effectivePrimaryStage,
      stageTitle: pluginRegistry.resolveStageDocumentTitle(effectivePrimaryStage, prefs.locale),
      remoteSessionTitle: agentHub.activeSession?.title,
      localSessionTitle: store.activeSession?.title,
      connectionMode: store.connectionMode,
    }),
  });

  const openSettingsAt = useCallback(
    (category: SettingsCategoryId, subView?: string) => {
      settingsNavSeqRef.current += 1;
      setSettingsCategory(category);
      setSettingsNavTarget({
        category,
        ...(subView ? { subView } : {}),
        seq: settingsNavSeqRef.current,
      });
      store.setSettingsOpen(true);
    },
    [store],
  );
  openModelSettingsRef.current = () => openSettingsAt('connection', 'model');
  const openGatewaySettings = () => store.connectionMode === 'platform-gateway' ? openSettingsAt('remote') : openSettingsAt('connection', 'agenthub');

  const switchPrimaryStage = useCallback(
    (nextStage: PrimaryStageId, opts?: { clearRemote?: boolean }) => {
      triggerTactileFeedback('tick');
      remoteDesktop.dismissAllOverlays();
      if (nextStage === 'local' && !opts?.clearRemote && backStage()) return;
      if (nextStage === 'local') stageTrail.current = [];
      else if (nextStage !== primaryStage) {
        stageTrail.current = stageTrail.current.filter(entry => entry.stage !== nextStage);
        stageTrail.current.push({ stage: primaryStage, plugin: store.settingsOpen ? nextStage : undefined });
      }
      markStageMounted(nextStage);
      setPrimaryStage(nextStage);
      if (opts?.clearRemote && nextStage === 'local') {
        agentHub.clearRemoteTarget();
      }
      if (isMobile) store.setDrawerOpen(false);
    },
    [agentHub, isMobile, markStageMounted, remoteDesktop.dismissAllOverlays, store, primaryStage],
  );

  const openRemoteSessionWithTransition = useCallback(
    (runnerId: string, hubSessionId: string) => {
      store.clearSearchJumpTarget?.();
      store.setSettingsOpen(false);
      remoteDesktop.dismissAllOverlays();
      stageTrail.current = [];
      setPrimaryStage('local');
      agentHub.selectRemoteSession(runnerId, hubSessionId);
      if (isMobile) store.setDrawerOpen(false);
    },
    [agentHub, isMobile, remoteDesktop.dismissAllOverlays, store],
  );

  const openLocalSessionWithTransition = useCallback(
    (sessionId: string) => {
      store.setSettingsOpen(false);
      remoteDesktop.dismissAllOverlays();
      stageTrail.current = [];
      setPrimaryStage('local');
      agentHub.clearRemoteTarget();
      store.selectSession(sessionId);
      if (isMobile) store.setDrawerOpen(false);
    },
    [agentHub, isMobile, remoteDesktop.dismissAllOverlays, store],
  );

  const openAgentHubSidebar = useCallback(() => {
    remoteDesktop.dismissAllOverlays();
    if (isMobile) store.setDrawerOpen(true);
    else if (store.sidebarCollapsed) store.toggleSidebarCollapsed();
  }, [isMobile, remoteDesktop.dismissAllOverlays, store]);

  useEffect(() => {
    const mq = window.matchMedia(MOBILE_LAYOUT_QUERY);
    const compactMq = window.matchMedia('(max-width: 1120px)');
    const onChange = (evt: MediaQueryListEvent) => setIsMobile(evt.matches);
    const onCompactChange = (evt: MediaQueryListEvent) => setIsCompactOverlay(evt.matches);
    setIsMobile(mq.matches);
    setIsCompactOverlay(compactMq.matches);
    mq.addEventListener('change', onChange);
    compactMq.addEventListener('change', onCompactChange);
    return () => {
      mq.removeEventListener('change', onChange);
      compactMq.removeEventListener('change', onCompactChange);
    };
  }, []);

  useEffect(() => {
    applyOsmatTheme(themeMode);
    applyUiPrefsToDom(prefsRef.current);
    if (themeMode !== 'system') return;
    const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSchemeChange = () => {
      applyOsmatTheme('system');
      applyUiPrefsToDom(prefsRef.current);
    };
    darkMq.addEventListener('change', onSchemeChange);
    return () => darkMq.removeEventListener('change', onSchemeChange);
  }, [themeMode]);

  useEffect(() => {
    if (!inTauriHost) return;
    void syncDesktopCloseToTray(prefs.chat.closeToTray);
  }, [inTauriHost, prefs.chat.closeToTray]);

  useEffect(() => {
    void syncDesktopWindowZoom(
      resolveEffectiveDesktopZoom(
        store.hostCapabilities.platform,
        store.connectionMode,
        isMobile,
        prefs.chat.zoomPct,
      ),
    );
  }, [store.hostCapabilities.platform, store.connectionMode, isMobile, prefs.chat.zoomPct]);

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const qTheme = params.get('theme');
      if (qTheme === 'dark' || qTheme === 'light' || qTheme === 'system') {
        applyOsmatTheme(qTheme);
        applyUiPrefsToDom(prefsRef.current);
        setThemeMode(qTheme);
      }
      const qPage = params.get('page');
      if (qPage === 'agenthub' || qPage === 'workstations') {
        openAgentHubSidebar();
      } else if (qPage === 'insights') {
        openSettingsAt('usage');
      } else if (qPage === 'runner') {
        openSettingsAt('remote', 'runner');
      } else if (qPage === 'prompts' || qPage === 'review' || qPage === 'files') {
        store.openContextSidebar(qPage);
      } else if (qPage === 'devices' || qPage === 'processes') {
        if (isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile)) {
          store.openContextSidebar('devices');
        } else {
          store.openContextSidebar('host');
        }
      } else if (qPage === 'settings') {
        store.setSettingsOpen(true);
      }
    } catch { /* ignore */ }
  }, []);

  useAppNotifications({
    store,
    agentHub,
    locale: prefs.locale,
    notifications: prefs.notifications,
    showToolActivity: prefs.chat.showToolActivity,
    onOpenRemoteSession: openRemoteSessionWithTransition,
    onOpenLocalSession: openLocalSessionWithTransition,
  });

  useDesktopNotificationDeepLink({
    enabled: inTauriHost,
    bootstrapped: store.bootstrapped === true,
    activeLocalSessionId: store.activeSessionId,
    activeRemoteTarget: agentHub.activeTarget,
    agentHubConfigured: agentHub.configured,
    agentHubFromCache: agentHub.fromCache,
    agentHubLastSyncedAt: agentHub.lastSyncedAt,
    onOpenRemoteSession: openRemoteSessionWithTransition,
    onOpenLocalSession: openLocalSessionWithTransition,
  });

  useEffect(() => {
    headerLatchRef.current.reset(false);
    setHeaderScrolledFast(false);
  }, [isMobile, store.activeSessionId, primaryStage, agentHub.activeTarget?.hubSessionId]);

  const toggleQuickTheme = useCallback(() => {
    triggerTactileFeedback('tick');
    const next: OsmatThemeMode = resolveOsmatTheme(themeModeRef.current) === 'dark' ? 'light' : 'dark';
    themeModeRef.current = next;
    applyOsmatTheme(next);
    applyUiPrefsToDom(prefsRef.current);
    setThemeMode(next);
  }, []);

  const handleThemeModeChange = useCallback((next: OsmatThemeMode) => {
    applyOsmatTheme(next);
    applyUiPrefsToDom(prefsRef.current);
    setThemeMode(next);
  }, []);

  const handleChatScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const nextScrolled = headerLatchRef.current.update(event.currentTarget.scrollTop);
    setHeaderScrolledFast(nextScrolled);
  }, []);

  const storeRef = useRef(store);
  storeRef.current = store;
  const openForkSession = useCallback((sid: string) => {
    if (!sid) return;
    if (isMobile) storeRef.current.setDrawerOpen(false);
    setForkSessionId(sid);
  }, [isMobile]);
  const switchStageRef = useRef(switchPrimaryStage);
  const stageBackRef = useRef(backStage);
  stageBackRef.current = backStage;
  switchStageRef.current = switchPrimaryStage;
  const dovetEnabledRef = useRef(dovetPlugin.config.enabled);
  dovetEnabledRef.current = dovetPlugin.config.enabled;
  const localChatId = effectivePrimaryStage === 'local' && !agentHub.activeSession ? store.activeSession?.sessionId : undefined;
  const showRemoteSession = effectivePrimaryStage === 'local' && agentHub.activeSession !== null;
  const hasActiveChat = Boolean(localChatId) || showRemoteSession;
  const activeKey = agentHub.activeSession ? `ah:${agentHub.activeSession.runnerId}::${agentHub.activeSession.hubSessionId}` : localChatId ?? '';
  const [sidechatHost, setSidechatHost] = useState<HTMLDivElement | null>(null);
  const { setFindInChatOpen, setFindInChatQuery } = store;
  const pendingFind = useRef<{ key: string; query: string } | null>(null);
  useEffect(() => {
    const target = pendingFind.current;
    pendingFind.current = null;
    if (target && target.key === activeKey) {
      setFindInChatQuery(target.query);
      setFindInChatOpen(true);
    } else setFindInChatOpen(false);
  }, [activeKey, setFindInChatOpen, setFindInChatQuery]);

  useAppGlobalShortcuts({
    storeRef,
    switchStageRef,
    stageBackRef,
    dovetEnabledRef,
    isCompactOverlay,
    isMobile,
    hasActiveChat,
    shortcutsModalOpen,
    setShortcutsModalOpen,
    keybindings: prefs.keybindings,
  });

  useTauriDesktopLifecycle(
    `${primaryStage}:${store.activeSessionId}:${store.sidebarCollapsed}:${store.rightSidebarOpen}:${store.settingsOpen}:${settingsWarmed}:${prefs.chat.zoomPct}`,
  );

  const rightDocked = store.rightSidebarOpen && store.rightSidebarTab !== 'host' && !isMobile && !isCompactOverlay;
  const enabledStagePlugins = pluginRegistry.resolveSlots('stage');
  const activePluginStage =
    !showRemoteSession && effectivePrimaryStage !== 'local'
      ? enabledStagePlugins.find((plugin) => plugin.id === effectivePrimaryStage)
      : undefined;
  const isLocalStageVisible = !showRemoteSession && !activePluginStage && !store.settingsOpen;
  const localScrollRef = useRef<HTMLDivElement | null>(null);
  const nativeComposerFold = useMobileComposerFold({
    enabled: isMobile && isLocalStageVisible && Boolean(store.activeSession),
    resetKey: store.activeSessionId ?? '',
    getScrollHost: () => localScrollRef.current,
    isPromptFocused: () => typeof document !== 'undefined' && document.activeElement?.id === 'osmat-remote-prompt',
    onScroll: handleChatScroll,
  });
  const handleBringDovetToChat = useCallback((label: string, text: string) => {
    store.addQuote(label, text);
    switchPrimaryStage('local', { clearRemote: true });
  }, [store, switchPrimaryStage]);

  const chatVisible = effectivePrimaryStage === 'local' && !store.settingsOpen && !store.commandPaletteOpen &&
    !store.checkpointsModalOpen && !shortcutsModalOpen && !remoteDesktop.activeDesktopTarget && !remoteDesktop.detailTarget &&
    !(isMobile && store.drawerOpen) && !(store.rightSidebarOpen && !rightDocked);
  const closeSettingsAndOverlays = useCallback(() => {
    storeRef.current.setSettingsOpen(false);
    remoteDesktop.dismissAllOverlays();
  }, [remoteDesktop.dismissAllOverlays]);
  useAndroidPushAndDeepLink({
    floatingSessionKey: chatVisible ? activeKey : '', activeSessionKey: activeKey,
    connectionMode: store.connectionMode, agentHubAccountScope: store.settings,
    agentHubConfigured: agentHub.configured, agentHubFcmEnabled: Boolean(prefs.notifications.agentHubFcmEnabled),
    agentHubSessions: agentHub.sessions, agentHubHydrated: agentHub.lastSyncedAt !== null && !agentHub.loading && !agentHub.fromCache,
    onOpenRemoteSession: openRemoteSessionWithTransition, onOpenAgentHubLobby: openAgentHubSidebar,
    onOpenLocalSession: openLocalSessionWithTransition,
    onCloseSettings: closeSettingsAndOverlays,
  });
  useWebPushDeepLink({
    connectionMode: store.connectionMode,
    primaryStage: effectivePrimaryStage,
    activeTarget: agentHub.activeTarget,
    configured: agentHub.configured,
    fromCache: agentHub.fromCache,
    lastSyncedAt: agentHub.lastSyncedAt,
    sessions: agentHub.sessions,
    onRefreshSnapshot: agentHub.refreshSnapshot,
    onOpenRemoteSession: openRemoteSessionWithTransition,
    onClearRemoteTarget: agentHub.clearRemoteTarget,
    onCloseSettings: closeSettingsAndOverlays,
  });

  const agentHubRef = useRef(agentHub);
  agentHubRef.current = agentHub;
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onAndroidResumed = () => {
      void storeRef.current.refreshBootstrap();
      if (agentHubRef.current.activeTarget) void agentHubRef.current.refreshActiveHistory(false, { background: true });
      window.requestAnimationFrame(() => { document.documentElement.dataset.resumeTick = String(Date.now() & 1); });
    };
    window.addEventListener('osmat:android-resumed', onAndroidResumed);
    return () => window.removeEventListener('osmat:android-resumed', onAndroidResumed);
  }, []);

  return (
    <I18nProvider locale={prefs.locale} setLocale={setLocale}>
      <SessionReadProvider store={store} hub={agentHub} activeKey={hasActiveChat && chatVisible ? activeKey : ''}>
      <a href="#osmat-main-content" className="skip-link visually-hidden">
        {prefs.locale === 'en' ? 'Skip to main workspace' : '跳转到主工作区'}
      </a>
      <DynamicBackdrop prefs={prefs} customMediaObjectUrl={customMediaObjectUrl} />

      <div
        className="remote-console"
        data-embed={isArtifactEmbed ? 'artifact' : undefined}
        data-right-docked={rightDocked ? 'true' : undefined}
        data-settings-open={store.settingsOpen ? 'true' : undefined}
        data-stage={showRemoteSession ? 'agenthub' : activePluginStage ? activePluginStage.id : 'local'}
        inert={(store.settingsOpen || Boolean(remoteDesktop.activeDesktopTarget)) || undefined}
        aria-hidden={remoteDesktop.activeDesktopTarget ? true : undefined}
      >
        <OsmatRemoteSidebar
          store={store}
          agentHub={agentHub}
          primaryStage={effectivePrimaryStage}
          onSwitchStage={switchPrimaryStage}
          onOpenRemoteSession={openRemoteSessionWithTransition}
          onForkSession={openForkSession}
          isMobile={isMobile}
        />

        <main
          id="osmat-main-content"
          tabIndex={-1}
          className="remote-main"
          inert={(isMobile && store.drawerOpen) || undefined}
        >
          <OsmatRemoteHeader
            store={store}
            agentHub={agentHub}
            magpiePlugin={magpiePlugin}
            dovetPlugin={dovetPlugin}
            pluginRegistry={pluginRegistry}
            primaryStage={effectivePrimaryStage}
            onSwitchStage={switchPrimaryStage}
            onOpenRemoteSession={openRemoteSessionWithTransition}
            onOpenDesktop={remoteDesktop.openRemoteDesktop}
            onManageRemote={() => openSettingsAt('remote')}
            isMobile={isMobile}
            inTauriHost={inTauriHost}
            themeMode={themeMode}
            showInAppBanner={prefs.notifications.inAppBanner}
            inert={isMobile && store.rightSidebarOpen}
            onToggleQuickTheme={toggleQuickTheme}
          />

          <div className="remote-workspace-split">
            <div
              className="remote-stage-host"
              inert={((isMobile || isCompactOverlay) && store.rightSidebarOpen) || undefined}
            >
              {agentHub.activeSession ? (
                <div className={`osmat-stage-pane${showRemoteSession ? '' : ' is-cached-hidden'}`} inert={!showRemoteSession || undefined} aria-hidden={!showRemoteSession}>
                  <LazyStageSlot
                    scope="agenthub-stage" locale={prefs.locale} loadingLabel={msg.lazyLoadingSession} onDismiss={agentHub.clearRemoteTarget}
                    resetKey={`${agentHub.activeSession.runnerId}:${agentHub.activeSession.hubSessionId}`}
                  >
                    <AgentHubMainStage
                      key={`${agentHub.activeSession.runnerId}:${agentHub.activeSession.hubSessionId}`}
                      stageVisible={showRemoteSession && !store.settingsOpen}
                      agentHub={agentHub} session={agentHub.activeSession}
                      onOpenDesktop={remoteDesktop.openRemoteDesktop}
                      isMobile={isMobile} chatPrefs={prefs.chat} textSize={prefs.textSize} onScroll={handleChatScroll}
                      findInChatOpen={store.findInChatOpen} findInChatQuery={store.findInChatQuery}
                      onFindInChatOpenChange={store.setFindInChatOpen} onFindInChatQueryChange={store.setFindInChatQuery}
                    />
                  </LazyStageSlot>
                </div>
              ) : null}

              <HostPluginStages
                plugins={enabledStagePlugins}
                mountedStageIds={mountedPluginStages}
                activeStageId={activePluginStage?.id}
                locale={prefs.locale}
                isMobile={isMobile}
                onBackToChat={backStage}
                onOpenSettings={(pluginId) => openSettingsAt('plugins', pluginId)}
                onBringToChat={handleBringDovetToChat}
                onScroll={handleChatScroll}
              />

              <div
                className={`osmat-stage-pane${!showRemoteSession && !activePluginStage ? '' : ' is-cached-hidden'}`}
                aria-hidden={showRemoteSession || Boolean(activePluginStage) ? true : undefined}
                inert={(showRemoteSession || Boolean(activePluginStage)) || undefined}
              >
                <div className="remote-session-view">
                  <div ref={localScrollRef} className={`remote-scroll-area${store.activeSession === null ? ' is-welcome-centered' : ''}`} onScroll={nativeComposerFold.onScroll}>
                    {store.activeSession === null ? (
                      <OsmatWelcome
                        store={store}
                        agentHub={agentHub}
                        isMobile={isMobile}
                        showInAppBanner={prefs.notifications.inAppBanner}
                        onOpenRemoteSession={openRemoteSessionWithTransition}
                        onOpenWorkstationSettings={() => openSettingsAt('remote')}
                        onOpenModelSettings={() => openSettingsAt('connection', 'model')}
                        composerSlot={
                          <OsmatRemoteComposer
                            store={store}
                            agentHub={agentHub}
                            magpiePlugin={magpiePlugin}
                            dovetPlugin={dovetPlugin}
                            onOpenDovetStage={() => switchPrimaryStage('dovet')}
                            onOpenGatewaySettings={openGatewaySettings}
                            onOpenRemoteSession={openRemoteSessionWithTransition}
                            isMobile={isMobile}
                            stageVisible={isLocalStageVisible}
                            folded={false}
                            runningSend={prefs.chat.runningSend}
                            suggestedReplies={prefs.chat.suggestedReplies}
                          />
                        }
                      />
                    ) : (
                      <LazyStageSlot scope="local-timeline" locale={prefs.locale} fallbackVariant="stage" resetKey={store.activeSession.sessionId}>
                        <OsmatRemoteTimeline key={store.activeSession.sessionId} store={store} magpiePlugin={magpiePlugin} dovetPlugin={dovetPlugin} isMobile={isMobile} chatPrefs={prefs.chat} textSize={prefs.textSize} onOpenModelSettings={() => openSettingsAt('connection', 'model')} />
                      </LazyStageSlot>
                    )}
                  </div>
                </div>

                {store.activeSession !== null ? (
                  <div className="remote-composer-dock">
                    <OsmatRemoteComposer
                      store={store}
                      agentHub={agentHub}
                      magpiePlugin={magpiePlugin}
                      dovetPlugin={dovetPlugin}
                      onOpenDovetStage={() => switchPrimaryStage('dovet')}
                      onOpenGatewaySettings={openGatewaySettings}
                      onOpenRemoteSession={openRemoteSessionWithTransition}
                      isMobile={isMobile}
                      stageVisible={isLocalStageVisible}
                      folded={nativeComposerFold.folded}
                      runningSend={prefs.chat.runningSend}
                      suggestedReplies={prefs.chat.suggestedReplies}
                      onExpandFolded={nativeComposerFold.expand}
                      onOpenForkDialog={() => { if (store.activeSession) setForkSessionId(store.activeSession.sessionId); }}
                    />
                  </div>
                ) : null}
              </div>
            </div>

            {hasActiveChat && <Sidechat host={sidechatHost} store={store} remote={agentHub} isEn={prefs.locale === 'en'}
              key={JSON.stringify([activeKey, store.connectionMode, store.gatewayBaseUrl, store.settings?.agentHubAuthFingerprint, agentHub.endpointKey, agentHub.draftScope?.account])} />}
            {store.rightSidebarOpen ? (
              <LazyStageSlot scope="context-sidebar" locale={prefs.locale} loadingLabel={msg.lazyLoadingSidebar} fallbackVariant="sidebar" onDismiss={() => store.setRightSidebarOpen(false)}>
                <OsmatContextSidebar
                  store={store} agentHub={agentHub} dovetPlugin={dovetPlugin} remoteDesktop={remoteDesktop}
                  setSidechatHost={setSidechatHost} onOpenRemoteSession={openRemoteSessionWithTransition}
                  onOpenAgentHubRunner={() => openSettingsAt('remote', 'runner')}
                  onOpenSettingsHost={() => openSettingsAt('remote', 'host-status')}
                  onBindWorkstation={openGatewaySettings}
                  isMobile={isMobile} isOverlay={isMobile || isCompactOverlay}
                />
              </LazyStageSlot>
            ) : null}
          </div>
        </main>

        {store.commandPaletteOpen ? (
          <LazyStageSlot scope="command-palette" locale={prefs.locale} loadingLabel={msg.lazyLoadingCommandPalette} fallbackVariant="modal" fallback={null} onDismiss={() => store.setCommandPaletteOpen(false)}>
            <CommandPaletteModal
              store={store}
              localChatId={localChatId}
              hasActiveChat={hasActiveChat}
              agentHub={agentHub}
              isMobile={isMobile}
              themeMode={themeMode}
              keybindings={prefs.keybindings}
              onSwitchStage={switchPrimaryStage}
              onOpenAgentHubSidebar={openAgentHubSidebar}
              onOpenSettingsUsage={() => openSettingsAt('usage')}
              onOpenSettingsRunner={() => openSettingsAt('remote', 'runner')}
              onOpenRemoteSession={openRemoteSessionWithTransition}
              onFindRemote={(runnerId, hubSessionId, query) => {
                const key = `ah:${runnerId}::${hubSessionId}`;
                if (key !== activeKey) pendingFind.current = { key, query };
                else { setFindInChatQuery(query); setFindInChatOpen(true); }
                openRemoteSessionWithTransition(runnerId, hubSessionId);
              }}
              onToggleQuickTheme={toggleQuickTheme}
              onOpenShortcuts={() => setShortcutsModalOpen(true)}
              onOpenForkDialog={openForkSession}
            />
          </LazyStageSlot>
        ) : null}
        {forkSessionId ? (
          <LazyStageSlot scope="session-fork-dialog" locale={prefs.locale} fallbackVariant="modal" onDismiss={() => setForkSessionId(null)}>
            <SessionForkDialog open={Boolean(forkSessionId)} sessionId={forkSessionId} store={store} onClose={() => setForkSessionId(null)} onForked={() => switchPrimaryStage('local', { clearRemote: true })} />
          </LazyStageSlot>
        ) : null}
        {store.checkpointsModalOpen ? (
          <LazyStageSlot scope="checkpoints-modal" locale={prefs.locale} loadingLabel={msg.lazyLoadingCheckpoints} fallbackVariant="modal" onDismiss={() => store.setCheckpointsModalOpen(false)}>
            <CheckpointsModal store={store} />
          </LazyStageSlot>
        ) : null}
      </div>

      {shortcutsModalOpen ? (
        <LazyStageSlot scope="keyboard-shortcuts" locale={prefs.locale} fallbackVariant="modal" onDismiss={() => setShortcutsModalOpen(false)}>
          <KeyboardShortcutsModal open={shortcutsModalOpen} onClose={() => setShortcutsModalOpen(false)} dovetEnabled={dovetPlugin.config.enabled} hasActiveChat={hasActiveChat} keybindings={prefs.keybindings} onChangeKeybindings={(next) => updateUiPrefs((p) => ({ ...p, keybindings: next }))} />
        </LazyStageSlot>
      ) : null}

      {settingsWarmed || store.settingsOpen ? (
        <LazyStageSlot
          scope="settings-page"
          locale={prefs.locale}
          fallbackVariant={store.settingsOpen ? 'modal' : 'stage'}
          fallback={<SettingsLoadingShell open={store.settingsOpen} isMobile={isMobile} gateway={store.connectionMode === 'platform-gateway'} locale={prefs.locale} />}
          onDismiss={() => store.setSettingsOpen(false)}
          dismissLabel={msg.errorBoundaryClose}
        >
          <OsmatSettingsPage
            open={store.settingsOpen}
            store={store}
            agentHub={agentHub}
            magpiePlugin={magpiePlugin}
            dovetPlugin={dovetPlugin}
            pluginRegistry={pluginRegistry}
            remoteDesktop={remoteDesktop}
            onOpenDovetStage={() => switchPrimaryStage('dovet')}
            onOpenPluginStage={(stageId) => switchPrimaryStage(stageId)}
            onOpenLocalSession={openLocalSessionWithTransition}
            onOpenShortcuts={() => setShortcutsModalOpen(true)}
            isMobile={isMobile}
            inTauriHost={inTauriHost}
            themeMode={themeMode}
            onThemeModeChange={handleThemeModeChange}
            prefs={prefs}
            updateUiPrefs={updateUiPrefs}
            resetAppearance={resetAppearance}
            customMediaObjectUrl={customMediaObjectUrl}
            setCustomMediaObjectUrl={setCustomMediaObjectUrl}
            externalNavTarget={settingsNavTarget}
            onActiveCategoryChange={setSettingsCategory}
          />
        </LazyStageSlot>
      ) : null}
      <AppDeferredOverlays
        store={store}
        agentHub={agentHub}
        remoteDesktop={remoteDesktop}
        primaryStage={primaryStage}
        isMobile={isMobile}
        shouldMountPluginRuntimes={shouldMountPluginRuntimes}
        onMagpiePluginChange={setLiveMagpiePlugin}
        onDovetPluginChange={setLiveDovetPlugin}
        onPluginToolsChanged={handlePluginToolsChanged}
        onIncomingDovetOsmatItem={handleIncomingDovetOsmatItem}
        onRefreshMagpiePlugin={magpiePlugin.reloadConfig}
        onOpenAgentHubSidebar={openAgentHubSidebar}
      />
      <ProductToastViewport store={store} />
      </SessionReadProvider>
    </I18nProvider>
  );
}

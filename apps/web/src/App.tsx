/** Osmat workbench and stage navigation. Author: Tanner */
import { lazy, useCallback, useEffect, useRef, useState, type UIEvent } from 'react';
import { DynamicBackdrop } from './components/DynamicBackdrop';
import { bindExternalLinks, localPageUrl } from './utils/externalLinks';
import { resolveHubApiUrl } from './state/productApiClient';
import { LazyStageSlot } from './components/LazyStageSlot';
import { OsmatRemoteComposer } from './components/OsmatRemoteComposer';
import { OsmatRemoteHeader } from './components/OsmatRemoteHeader';
import { OsmatRemoteSidebar } from './components/OsmatRemoteSidebar';
import { OsmatRemoteTimeline } from './components/OsmatRemoteTimeline';
import { OsmatWelcome } from './components/OsmatWelcome';
import { LocalIntegrationPromptDialog } from './components/LocalIntegrationPromptDialog';
import { ProductToastViewport } from './components/ProductToastViewport';
import { RemoteDesktopOverlayHost } from './components/RemoteDesktopOverlayHost';
import { SettingsLoadingShell } from './components/SettingsLoadingShell';
import {
  applyOsmatTheme,
  readStoredOsmatTheme,
  resolveOsmatTheme,
  type OsmatThemeMode,
} from './components/Primitives';
import { I18nProvider, MESSAGES, type OsmatLocale } from './i18n/messages';
import { setHeaderScrolledFast } from './state/ephemeralStores';
import { applyUiPrefsToDom, dispatchOsmatNotification, useUiPreferences } from './state/uiPreferences';
import { useAndroidPushAndDeepLink } from './state/androidPushSync';
import { hasInitialRemoteDeepLink, useWebPushDeepLink } from './state/useWebPushDeepLink';
import { useAppNotifications } from './state/useAppNotifications';
import { useAgentHubStore } from './state/useAgentHubStore';
import { useDovetPluginStore } from './state/useDovetPluginStore';
import { useMagpiePluginStore } from './state/useMagpiePluginStore';
import { useProductStore } from './state/useProductStore';
import { useRemoteDesktopStore } from './state/useRemoteDesktopStore';
import { resolveMobileComposerFolded } from './utils/chatViewportStage';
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
import {
  subscribeDesktopNotificationClick,
  takePendingDesktopNotificationTarget,
  type DesktopNotificationTarget,
} from './utils/tauriNotificationBridge';
import { resolveEffectivePrimaryStage, useDisabledPluginStageReset } from './utils/pluginStageGuard';
import { MOBILE_LAYOUT_QUERY, useMobileGesturesAndViewport } from './utils/useMobileGesturesAndViewport';
import { resolveWorkspaceDocumentTitle, useDocumentMetadata } from './utils/useDocumentMetadata';
import {
  isSettingsChunkReady,
  preloadAgentHubMain,
  preloadCommandPalette,
  preloadContextSidebar,
  preloadDovetStage,
  preloadKeyboardShortcuts,
  preloadMagpieStage,
  preloadSettingsPage,
  scheduleIdlePreloads,
} from './utils/viewPreloader';
import type { SettingsCategoryId, SettingsExternalNavTarget } from './components/OsmatSettingsPage';

const AgentHubMainStage = lazy(() => preloadAgentHubMain().then((m) => ({ default: m.AgentHubMainStage })));
const DovetStage = lazy(() => preloadDovetStage().then((m) => ({ default: m.DovetStage })));
const MagpieStage = lazy(() => preloadMagpieStage().then((m) => ({ default: m.MagpieStage })));
const OsmatContextSidebar = lazy(() => preloadContextSidebar().then((m) => ({ default: m.OsmatContextSidebar })));
const CommandPaletteModal = lazy(() => preloadCommandPalette().then((m) => ({ default: m.CommandPaletteModal })));
const CheckpointsModal = lazy(() => preloadCommandPalette().then((m) => ({ default: m.CheckpointsModal })));
const KeyboardShortcutsModal = lazy(() => preloadKeyboardShortcuts().then((m) => ({ default: m.KeyboardShortcutsModal })));
const OsmatSettingsPage = lazy(() => preloadSettingsPage().then((m) => ({ default: m.OsmatSettingsPage })));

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
  const settingsNavSeqRef = useRef(0);

  const openModelSettingsRef = useRef<() => void>(() => {});
  const store = useProductStore({
    onOpenModelSettings: () => openModelSettingsRef.current(),
    initialLocalSessionId: initialStage.lastLocalSessionId,
  });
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
  const magpiePlugin = useMagpiePluginStore({
    connectionMode: store.connectionMode,
    primaryBaseUrl: store.settings.upstreamBaseUrl,
    onToast: store.pushToast,
    onToolsChanged: () => { void store.refreshCompiledPrompt(true); },
  });
  const dovetPlugin = useDovetPluginStore({
    connectionMode: store.connectionMode,
    isDovetStageActive: primaryStage === 'dovet',
    onToast: store.pushToast,
    onToolsChanged: () => { void store.refreshCompiledPrompt(true); },
    onIncomingOsmatItem: (item) => {
      if (!prefsRef.current.notifications.notifyReplies) return;
      const body = item.type === 'file' ? (item.name || '新文件') : (item.text || '').slice(0, 80);
      void dispatchOsmatNotification(
        `Dovet · ${item.senderName || item.sender}`,
        body,
        prefsRef.current.notifications,
      );
    },
  });
  const remoteDesktop = useRemoteDesktopStore();
  const effectivePrimaryStage = resolveEffectivePrimaryStage(primaryStage, {
    magpieEnabled: magpiePlugin.config.enabled, dovetEnabled: dovetPlugin.config.enabled,
  });
  useDisabledPluginStageReset({ primaryStage, setPrimaryStage, stageTrail, magpiePlugin, dovetPlugin });

  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia(MOBILE_LAYOUT_QUERY).matches,
  );
  const [isCompactOverlay, setIsCompactOverlay] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 1120px)').matches : false,
  );
  const isArtifactEmbed =
    typeof window !== 'undefined' &&
    (window.location.origin === 'null' || window.location.pathname.startsWith('/a/'));
  const [composerFolded, setComposerFolded] = useState<boolean>(false);
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState<boolean>(false);
  const [settingsWarmed, setSettingsWarmed] = useState<boolean>(isSettingsChunkReady);
  const [dovetStageMounted, setDovetStageMounted] = useState<boolean>(() => initialStage.stage === 'dovet');
  const [magpieStageMounted, setMagpieStageMounted] = useState<boolean>(() => initialStage.stage === 'magpie');
  const lastScrollTopRef = useRef<number>(0);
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
  });
  useEffect(() => bindExternalLinks(() => store.pushToast(
    prefs.locale === 'en' ? 'Could not open this link.' : '无法打开此链接，请检查默认应用',
  )), [prefs.locale, store.pushToast]);

  useEffect(() => {
    return scheduleIdlePreloads({
      magpieEnabled: magpiePlugin.config.enabled,
      includeMobilePanels: isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile),
      onSettingsWarmed: () => setSettingsWarmed(true),
    });
  }, [isMobile, magpiePlugin.config.enabled, store.connectionMode, store.hostCapabilities.platform]);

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
    if (primaryStage === 'dovet') setDovetStageMounted(true);
    if (primaryStage === 'magpie') setMagpieStageMounted(true);
  }, [primaryStage]);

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
      remoteSessionTitle: agentHub.activeSession?.title,
      localSessionTitle: store.activeSession?.title,
      connectionMode: store.connectionMode,
    }),
  });

  const openSettingsAt = useCallback(
    (category: SettingsCategoryId, subView?: string) => {
      settingsNavSeqRef.current += 1;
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

  const switchPrimaryStage = useCallback(
    (nextStage: PrimaryStageId, opts?: { clearRemote?: boolean }) => {
      triggerTactileFeedback('tick');
      if (nextStage === 'local' && !opts?.clearRemote && backStage()) return;
      if (nextStage === 'local') stageTrail.current = [];
      else if (nextStage !== primaryStage) {
        stageTrail.current = stageTrail.current.filter(entry => entry.stage !== nextStage);
        stageTrail.current.push({ stage: primaryStage, plugin: store.settingsOpen ? nextStage : undefined });
      }
      if (nextStage === 'dovet') setDovetStageMounted(true);
      if (nextStage === 'magpie') setMagpieStageMounted(true);
      setPrimaryStage(nextStage);
      if (opts?.clearRemote && nextStage === 'local') {
        agentHub.clearRemoteTarget();
      }
      if (isMobile) store.setDrawerOpen(false);
    },
    [agentHub, isMobile, store, primaryStage],
  );

  const openRemoteSessionWithTransition = useCallback(
    (runnerId: string, hubSessionId: string) => {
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
        openSettingsAt('plugins', 'runner');
      } else if (qPage === 'prompts' || qPage === 'review' || qPage === 'files') {
        store.openContextSidebar(qPage);
      } else if (qPage === 'devices' || qPage === 'processes') {
        if (isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile)) {
          store.openContextSidebar('devices');
        } else {
          store.openContextSidebar('overview');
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

  const openRemoteRef = useRef(openRemoteSessionWithTransition);
  openRemoteRef.current = openRemoteSessionWithTransition;
  const openLocalRef = useRef(openLocalSessionWithTransition);
  openLocalRef.current = openLocalSessionWithTransition;

  useEffect(() => {
    if (!inTauriHost) return;
    let cancelled = false;
    const handleTarget = (target: DesktopNotificationTarget) => {
      if (target.runnerId && target.hubSessionId) {
        openRemoteRef.current(target.runnerId, target.hubSessionId);
      } else if (target.sessionId) {
        openLocalRef.current(target.sessionId);
      }
    };
    const unsubscribe = subscribeDesktopNotificationClick(handleTarget);
    void takePendingDesktopNotificationTarget().then((pending) => {
      if (!cancelled && pending) handleTarget(pending);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [inTauriHost]);

  useEffect(() => {
    setComposerFolded(false);
    headerLatchRef.current.reset(false);
    setHeaderScrolledFast(false);
    lastScrollTopRef.current = 0;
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

  const handleChatScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget;
      const curTop = el.scrollTop;
      const nextScrolled = headerLatchRef.current.update(curTop);
      setHeaderScrolledFast(nextScrolled);
      if (!isMobile || effectivePrimaryStage !== 'local' || !store.activeSession || el.classList.contains('ah-stage-scroll')) return;
      const prevTop = lastScrollTopRef.current;
      lastScrollTopRef.current = curTop;

      const nextFolded = resolveMobileComposerFolded({
        folded: composerFolded,
        prevTop,
        curTop,
        distToBottom: el.scrollHeight - curTop - el.clientHeight,
        promptFocused: document.activeElement?.id === 'osmat-remote-prompt',
      });
      if (nextFolded !== composerFolded) setComposerFolded(nextFolded);
    },
    [composerFolded, isMobile, effectivePrimaryStage, store.activeSession],
  );

  const storeRef = useRef(store);
  storeRef.current = store;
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
  const { setFindInChatOpen } = store;
  useEffect(() => { setFindInChatOpen(false); }, [activeKey, setFindInChatOpen]);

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
  });

  useTauriDesktopLifecycle(
    `${primaryStage}:${store.activeSessionId}:${store.sidebarCollapsed}:${store.rightSidebarOpen}:${store.settingsOpen}:${settingsWarmed}:${prefs.chat.zoomPct}`,
  );

  const rightDocked = store.rightSidebarOpen && !isMobile && !isCompactOverlay;
  const showDovetStage = !showRemoteSession && effectivePrimaryStage === 'dovet';
  const showMagpieStage = !showRemoteSession && effectivePrimaryStage === 'magpie';
  const isLocalStageVisible = !showRemoteSession && !showDovetStage && !showMagpieStage && !store.settingsOpen;
  const handleBringDovetToChat = useCallback((label: string, text: string) => {
    store.addQuote(label, text);
    switchPrimaryStage('local', { clearRemote: true });
  }, [store, switchPrimaryStage]);

  const chatVisible = effectivePrimaryStage === 'local' && !store.settingsOpen && !store.commandPaletteOpen &&
    !store.checkpointsModalOpen && !shortcutsModalOpen && !remoteDesktop.activeDesktopTarget && !remoteDesktop.detailTarget &&
    !(isMobile && (store.drawerOpen || store.rightSidebarOpen));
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

  const msg = MESSAGES[prefs.locale];

  return (
    <I18nProvider locale={prefs.locale} setLocale={setLocale}>
      <a href="#osmat-main-content" className="skip-link visually-hidden">
        {prefs.locale === 'en' ? 'Skip to main workspace' : '跳转到主工作区'}
      </a>
      <DynamicBackdrop prefs={prefs} customMediaObjectUrl={customMediaObjectUrl} />

      <div
        className="remote-console"
        data-embed={isArtifactEmbed ? 'artifact' : undefined}
        data-right-docked={rightDocked ? 'true' : undefined}
        data-settings-open={store.settingsOpen ? 'true' : undefined}
        data-stage={showRemoteSession ? 'agenthub' : showMagpieStage ? 'magpie' : showDovetStage ? 'dovet' : 'local'}
        inert={store.settingsOpen || undefined}
      >
        <OsmatRemoteSidebar
          store={store}
          agentHub={agentHub}
          primaryStage={effectivePrimaryStage}
          onSwitchStage={switchPrimaryStage}
          onOpenRemoteSession={openRemoteSessionWithTransition}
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
            primaryStage={effectivePrimaryStage}
            onSwitchStage={switchPrimaryStage}
            onOpenRemoteSession={openRemoteSessionWithTransition}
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
                      isMobile={isMobile} chatPrefs={prefs.chat} onScroll={handleChatScroll}
                      findInChatOpen={store.findInChatOpen} findInChatQuery={store.findInChatQuery}
                      onFindInChatOpenChange={store.setFindInChatOpen} onFindInChatQueryChange={store.setFindInChatQuery}
                    />
                  </LazyStageSlot>
                </div>
              ) : null}

              {dovetStageMounted && dovetPlugin.config.enabled ? (
                <div
                  className={`osmat-stage-pane${showDovetStage ? '' : ' is-cached-hidden'}`}
                  aria-hidden={!showDovetStage ? true : undefined}
                  inert={!showDovetStage || undefined}
                >
                  <LazyStageSlot scope="dovet-stage" locale={prefs.locale} loadingLabel={msg.lazyLoadingDovet} onDismiss={() => { backStage(); }}>
                    <DovetStage
                      key={dovetPlugin.serviceRevision}
                      store={store}
                      dovetPlugin={dovetPlugin}
                      isMobile={isMobile}
                      onOpenSettings={() => store.setSettingsOpen(true)}
                      onBringToChat={handleBringDovetToChat}
                    />
                  </LazyStageSlot>
                </div>
              ) : null}

              {magpieStageMounted && magpiePlugin.config.enabled ? (
                <div
                  className={`osmat-stage-pane${showMagpieStage ? '' : ' is-cached-hidden'}`}
                  aria-hidden={!showMagpieStage ? true : undefined}
                  inert={!showMagpieStage || undefined}
                >
                  <LazyStageSlot scope="magpie-stage" locale={prefs.locale} loadingLabel={msg.lazyLoadingMagpie} onDismiss={() => { backStage(); }}>
                    <MagpieStage
                      store={store} magpiePlugin={magpiePlugin} visible={showMagpieStage}
                      onBackToChat={backStage} onScroll={handleChatScroll}
                    />
                  </LazyStageSlot>
                </div>
              ) : null}

              <div
                className={`osmat-stage-pane${!showRemoteSession && !showDovetStage && !showMagpieStage ? '' : ' is-cached-hidden'}`}
                aria-hidden={showRemoteSession || showDovetStage || showMagpieStage ? true : undefined}
                inert={(showRemoteSession || showDovetStage || showMagpieStage) || undefined}
              >
                <div className="remote-session-view">
                  <div className={`remote-scroll-area${store.activeSession === null ? ' is-welcome-centered' : ''}`} onScroll={handleChatScroll}>
                    {store.activeSession === null ? (
                      <OsmatWelcome
                        store={store}
                        agentHub={agentHub}
                        isMobile={isMobile}
                        onOpenRemoteSession={openRemoteSessionWithTransition}
                        onOpenWorkstationSettings={() => openSettingsAt('plugins')}
                        onOpenModelSettings={() => openSettingsAt('connection', 'model')}
                        composerSlot={
                          <OsmatRemoteComposer
                            store={store}
                            agentHub={agentHub}
                            magpiePlugin={magpiePlugin}
                            dovetPlugin={dovetPlugin}
                            onOpenDovetStage={() => switchPrimaryStage('dovet')}
                            onOpenGatewaySettings={() => (store.connectionMode === 'platform-gateway' ? openSettingsAt('plugins') : openSettingsAt('connection', 'agenthub'))}
                            onOpenRemoteSession={openRemoteSessionWithTransition}
                            isMobile={isMobile}
                            stageVisible={isLocalStageVisible}
                            folded={false}
                            runningSend={prefs.chat.runningSend}
                          />
                        }
                      />
                    ) : (
                      <OsmatRemoteTimeline key={store.activeSession.sessionId} store={store} magpiePlugin={magpiePlugin} dovetPlugin={dovetPlugin} isMobile={isMobile} chatPrefs={prefs.chat} onOpenModelSettings={() => openSettingsAt('connection', 'model')} />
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
                      onOpenGatewaySettings={() => (store.connectionMode === 'platform-gateway' ? openSettingsAt('plugins') : openSettingsAt('connection', 'agenthub'))}
                      onOpenRemoteSession={openRemoteSessionWithTransition}
                      isMobile={isMobile}
                      stageVisible={isLocalStageVisible}
                      folded={composerFolded}
                      runningSend={prefs.chat.runningSend}
                      onExpandFolded={() => setComposerFolded(false)}
                    />
                  </div>
                ) : null}
              </div>
            </div>

            {store.rightSidebarOpen ? (
              <LazyStageSlot scope="context-sidebar" locale={prefs.locale} loadingLabel={msg.lazyLoadingSidebar} fallbackVariant="sidebar" onDismiss={() => store.setRightSidebarOpen(false)}>
                <OsmatContextSidebar
                  store={store}
                  agentHub={agentHub}
                  dovetPlugin={dovetPlugin}
                  remoteDesktop={remoteDesktop}
                  onOpenAgentHubRunner={() => openSettingsAt('plugins', 'runner')}
                  onOpenSettingsHost={() => openSettingsAt('plugins', 'host-status')}
                  isMobile={isMobile}
                  isOverlay={isMobile || isCompactOverlay}
                />
              </LazyStageSlot>
            ) : null}
          </div>
        </main>

        {store.commandPaletteOpen ? (
          <LazyStageSlot scope="command-palette" locale={prefs.locale} loadingLabel={msg.lazyLoadingCommandPalette} fallbackVariant="modal" onDismiss={() => store.setCommandPaletteOpen(false)}>
            <CommandPaletteModal
              store={store}
              localChatId={localChatId}
              hasActiveChat={hasActiveChat}
              agentHub={agentHub}
              isMobile={isMobile}
              themeMode={themeMode}
              onSwitchStage={switchPrimaryStage}
              onOpenAgentHubSidebar={openAgentHubSidebar}
              onOpenSettingsUsage={() => openSettingsAt('usage')}
              onOpenSettingsRunner={() => openSettingsAt('plugins', 'runner')}
              onOpenRemoteSession={openRemoteSessionWithTransition}
              onToggleQuickTheme={toggleQuickTheme}
              onOpenShortcuts={() => setShortcutsModalOpen(true)}
            />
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
          <KeyboardShortcutsModal open={shortcutsModalOpen} onClose={() => setShortcutsModalOpen(false)} dovetEnabled={dovetPlugin.config.enabled} hasActiveChat={hasActiveChat} />
        </LazyStageSlot>
      ) : null}

      {settingsWarmed || store.settingsOpen ? (
        <LazyStageSlot
          scope="settings-page"
          locale={prefs.locale}
          fallbackVariant={store.settingsOpen ? 'modal' : 'stage'}
          fallback={<SettingsLoadingShell open={store.settingsOpen} isMobile={isMobile} locale={prefs.locale} />}
          onDismiss={() => store.setSettingsOpen(false)}
          dismissLabel={msg.errorBoundaryClose}
        >
          <OsmatSettingsPage
            open={store.settingsOpen}
            store={store}
            agentHub={agentHub}
            magpiePlugin={magpiePlugin}
            dovetPlugin={dovetPlugin}
            remoteDesktop={remoteDesktop}
            onOpenDovetStage={() => switchPrimaryStage('dovet')}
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
          />
        </LazyStageSlot>
      ) : null}
      {store.connectionMode !== 'platform-gateway' ? (
        <LocalIntegrationPromptDialog store={store} onRefreshMagpiePlugin={magpiePlugin.reloadConfig} />
      ) : null}
      <RemoteDesktopOverlayHost
        remoteDesktop={remoteDesktop}
        agentHub={agentHub}
        isMobile={isMobile}
        onToast={store.pushToast}
        onViewTasks={openAgentHubSidebar}
      />
      <ProductToastViewport store={store} />
    </I18nProvider>
  );
}

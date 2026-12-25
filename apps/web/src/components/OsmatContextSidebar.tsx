/**
 * Osmat v2.4.0 — Bilingual Hermes-Twin Right Sidebar & Mobile BottomSheet (`OsmatContextSidebar.tsx`).
 * Author: Tanner
 */
import type { FileCheckpointRecord } from '@osmat/protocol';
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import '../styles/context-sidebar.css';
import { useI18n } from '../i18n/messages';
import { workspaceLeafLabel } from '../lib/agenthubSessionTree';
import { extractNativeFallbackToolDiffs } from '../lib/reviewPanelHelpers';
import { extractSessionDiffsFromItems, type ParsedDiffStats } from '../lib/universalDiffParser';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  clampRightSidebarWidth,
} from '../state/useProductStoreAux';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore, RightSidebarTabId } from '../types/product';
import { HostTelemetryModal } from './HostTelemetryModal';
import { consumeTopOverlayBack } from './Primitives';
import { useBottomSheetPhysics } from '../utils/useBottomSheetPhysics';
import { SidebarResizer } from './SidebarResizer';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadContextPanel } from '../utils/viewPreloader';
import {
  IconArrowLeft,
  IconCheck,
  IconCheckSquare,
  IconChevronRight,
  IconClose,
  IconFileText,
  IconLayers,
  IconSwarm,
  IconMonitor,
  IconPhone,
  IconRefresh,
  IconSpark,
  IconTopology,
} from './Icons';

const ContextTeamPanel = lazy(() =>
  (preloadContextPanel('team') as Promise<typeof import('./ContextTeamPanel')>).then((m) => ({ default: m.ContextTeamPanel })),
);
const ContextBoardPanel = lazy(() =>
  (preloadContextPanel('board') as Promise<typeof import('./ContextBoardPanel')>).then((m) => ({ default: m.ContextBoardPanel })),
);
const ContextCollabPanel = lazy(() =>
  (preloadContextPanel('collab') as Promise<typeof import('./ContextCollabPanel')>).then((m) => ({ default: m.ContextCollabPanel })),
);
const ContextReviewPanel = lazy(() =>
  (preloadContextPanel('review') as Promise<typeof import('./ContextFilesAndReview')>).then((m) => ({ default: m.ContextReviewPanel })),
);
const ContextWorkspaceFilesPanel = lazy(() =>
  (preloadContextPanel('files') as Promise<typeof import('./ContextFilesAndReview')>).then((m) => ({ default: m.ContextWorkspaceFilesPanel })),
);
const DevicesAndNodesPage = lazy(() =>
  (preloadContextPanel('devices') as Promise<typeof import('./DevicesAndNodesPage')>).then((m) => ({ default: m.DevicesAndNodesPage })),
);
const PromptSkillsMemoryPage = lazy(() =>
  (preloadContextPanel('prompts') as Promise<typeof import('./PromptSkillsMemoryPage')>).then((m) => ({ default: m.PromptSkillsMemoryPage })),
);

const EMPTY_DIFFS: readonly ParsedDiffStats[] = [];
const EMPTY_CHECKPOINTS: readonly FileCheckpointRecord[] = [];

function ContextPanelSkeleton() {
  return (
    <div className="ctx-panel-stack" role="status" aria-busy="true" aria-label="Loading panel">
      <div className="osmat-skeleton-card" style={{ height: 42 }} />
      <div className="osmat-skeleton-card" style={{ height: 120 }} />
      <div className="osmat-skeleton-card" style={{ height: 96 }} />
    </div>
  );
}

export function OsmatContextSidebar({
  store,
  agentHub,
  dovetPlugin,
  remoteDesktop,
  onOpenAgentHubRunner,
  onOpenSettingsHost,
  isMobile,
  isOverlay = false,
}: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  dovetPlugin?: DovetPluginStore;
  remoteDesktop?: RemoteDesktopStore;
  onOpenAgentHubRunner?: () => void;
  onOpenSettingsHost?: () => void;
  isMobile: boolean;
  isOverlay?: boolean;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const asideRef = useRef<HTMLElement | null>(null);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlyArray<RightSidebarTabId>>([]);
  const [hostModalOpen, setHostModalOpen] = useState<boolean>(false);
  const [filesRefresh, setFilesRefresh] = useState(0);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const rightWidth = clampRightSidebarWidth(store.rightSidebarWidth ?? RIGHT_SIDEBAR_DEFAULT_WIDTH);

  useEffect(() => {
    if (!store.rightSidebarOpen) return;
    const current = store.rightSidebarTab;
    if (current !== 'overview') {
      void preloadContextPanel(current);
      setVisitedTabs((prev) => (prev.includes(current) ? prev : [...prev, current]));
    }
  }, [store.rightSidebarOpen, store.rightSidebarTab]);

  const { dragBind } = useBottomSheetPhysics({
    open: store.rightSidebarOpen && isMobile,
    enabled: isMobile,
    panelRef: asideRef,
    onDismiss: () => store.setRightSidebarOpen(false),
    dismissThresholdPx: 68,
  });

  const tab: RightSidebarTabId =
    isPlatformGateway && (store.rightSidebarTab === 'collab' || store.rightSidebarTab === 'prompts' || store.rightSidebarTab === 'devices')
      ? 'overview'
      : store.rightSidebarTab;
  const needsReviewDiffs = store.rightSidebarOpen && (tab === 'overview' || tab === 'review');

  const activeRemoteSession = agentHub?.activeSession ?? null;
  const hasActiveRemote = Boolean(activeRemoteSession);
  const activeRemoteItems = agentHub?.activeItems;
  const remoteSessionDiffs = useMemo<readonly ParsedDiffStats[]>(
    () =>
      needsReviewDiffs && hasActiveRemote && activeRemoteItems
        ? extractSessionDiffsFromItems(activeRemoteItems)
        : EMPTY_DIFFS,
    [activeRemoteItems, hasActiveRemote, needsReviewDiffs],
  );
  const sessionCheckpoints = useMemo<readonly FileCheckpointRecord[]>(
    () => {
      if (!needsReviewDiffs || hasActiveRemote) return EMPTY_CHECKPOINTS;
      return store.activeSession
        ? store.checkpoints.filter((c) => c.sessionId === store.activeSession!.sessionId)
        : store.checkpoints;
    },
    [hasActiveRemote, needsReviewDiffs, store.activeSession, store.checkpoints],
  );
  const nativeFallbackToolDiffs = useMemo<readonly ParsedDiffStats[]>(
    () =>
      needsReviewDiffs && !hasActiveRemote && store.activeSession
        ? extractNativeFallbackToolDiffs(store.activeSession.entries, sessionCheckpoints)
        : EMPTY_DIFFS,
    [hasActiveRemote, needsReviewDiffs, sessionCheckpoints, store.activeSession],
  );
  const nativeReviewCount =
    needsReviewDiffs && !hasActiveRemote
      ? sessionCheckpoints.length + nativeFallbackToolDiffs.length
      : 0;

  if (!store.rightSidebarOpen) return null;

  const isDrilled = tab !== 'overview';
  const tabTitles: Record<RightSidebarTabId, string> = {
    overview: t.auxTitle,
    collab: t.tabCollab,
    team: t.tabTeam,
    board: t.tabBoard,
    review: t.tabReview,
    files: t.tabFiles,
    prompts: t.tabPrompts,
    devices: t.tabDevices,
  };

  const reviewCount = activeRemoteSession ? remoteSessionDiffs.length : nativeReviewCount;
  const activeTodos =
    store.streamingRun && store.streamingRun.todos.length > 0
      ? store.streamingRun.todos
      : (store.activeSession?.todos ?? []);
  const activeRemoteRunner =
    activeRemoteSession && agentHub
      ? (agentHub.activeRunner ?? agentHub.runners.find((r) => r.id === activeRemoteSession.runnerId) ?? null)
      : null;
  const rawWs = (store.selectedWorkspacePath || store.activeSession?.workspacePath || '').trim();
  const currentWsName = activeRemoteSession
    ? workspaceLeafLabel(activeRemoteSession.workspacePath, activeRemoteRunner?.workspaceLabels)
    : ((rawWs && rawWs !== '.' ? rawWs.split(/[/\\]/).filter(Boolean).pop() : '') ||
      (store.activeSession?.workspaceLabel && store.activeSession.workspaceLabel !== '.' ? store.activeSession.workspaceLabel : '') ||
      '');

  const onlineRunners = (agentHub?.runners ?? []).filter((r) => r.online);
  const hostEntryMeta = (() => {
    const localRunner = agentHub?.runners.find((r) => r.localDirect === true);
    if (localRunner?.deviceName) return localRunner.deviceName;
    if (onlineRunners.length > 1) {
      return isEn ? `${onlineRunners.length} online` : `${onlineRunners.length} 台在线`;
    }
    if (onlineRunners[0]?.deviceName) return onlineRunners[0].deviceName;
    if (!showMobileOnly && !isPlatformGateway && store.connectionMode !== 'android-standalone') {
      return isEn ? 'Local PC' : '本机';
    }
    return '';
  })();
  const hostEntryOnline = Boolean(
    onlineRunners.length > 0 || (!showMobileOnly && !isPlatformGateway && store.connectionMode !== 'android-standalone'),
  );

  const dockedResizable = !isMobile && !isOverlay;
  const dockedStyle: CSSProperties | undefined = dockedResizable
    ? { width: rightWidth }
    : undefined;

  return (
    <>
      {isMobile || isOverlay ? (
        <div
          className="remote-drawer-backdrop open"
          aria-hidden="true"
          onClick={() => store.setRightSidebarOpen(false)}
        />
      ) : null}

      <aside
        ref={asideRef}
        id="osmat-context-sidebar"
        tabIndex={-1}
        className={`osmat-context-sidebar${isMobile ? ' is-mobile-sheet' : ''}${isMobile && isDrilled ? ' is-wide' : ''}`}
        style={dockedStyle}
        aria-label={t.auxTitle}
      >
        {dockedResizable && store.setRightSidebarWidth && (
          <SidebarResizer side="right" width={rightWidth} onResize={store.setRightSidebarWidth} />
        )}
        {isMobile ? (
          <div className="ctx-sheet-handle-bar" {...dragBind}>
            <span className="ht-sheet-handle" aria-hidden="true" />
          </div>
        ) : null}

        <div className="ctx-sidebar-header" {...(isMobile ? dragBind : {})}>
          {isDrilled ? (
            <button
              type="button"
              className="ctx-back-btn"
              onClick={() => { if (tab !== 'files' || !consumeTopOverlayBack()) store.setRightSidebarTab('overview'); }}
            >
              <IconArrowLeft size={15} />
              <strong>{tabTitles[tab]}</strong>
            </button>
          ) : (
            <strong className="ctx-header-title">{t.auxTitle}</strong>
          )}

          <div className="ctx-header-actions">
            {isDrilled ? (
              <button
                type="button"
                className="remote-header-icon-btn"
                aria-label={isEn ? 'Refresh' : '刷新'}
                onClick={() => {
                  if (tab === 'files') {
                    setFilesRefresh(value => value + 1);
                    return;
                  }
                  void store.refreshAgentHub(true);
                  void store.refreshCompiledPrompt(false);
                }}
              >
                <IconRefresh size={14} />
              </button>
            ) : null}
            <button
              type="button"
              className="ht-sheet-close"
              aria-label={t.closeAuxPanel}
              onClick={() => store.setRightSidebarOpen(false)}
            >
              <IconClose size={15} />
            </button>
          </div>
        </div>

        <div className="ctx-sidebar-body">
          {tab === 'overview' ? (
            <>
              <nav className="ctx-nav-menu" aria-label={t.auxTitle}>
                {!isPlatformGateway ? (
                  <button type="button" className="ctx-nav-row" {...intentPreloadHandlers(() => preloadContextPanel('collab'))} onClick={() => store.setRightSidebarTab('collab')}>
                    <span className="ctx-nav-left">
                      <span className="ctx-nav-tile"><IconTopology size={15} /></span>
                      <span>{t.tabCollab}</span>
                    </span>
                    <span className="ctx-nav-right">
                      <IconChevronRight size={14} />
                    </span>
                  </button>
                ) : null}

                {store.connectionMode === 'server-hub' && !activeRemoteSession ? (
                  <button type="button" className="ctx-nav-row" {...intentPreloadHandlers(() => preloadContextPanel('team'))} onClick={() => store.setRightSidebarTab('team')}>
                    <span className="ctx-nav-left">
                      <span className="ctx-nav-tile"><IconSwarm size={15} /></span>
                      <span>{t.tabTeam}</span>
                    </span>
                    <span className="ctx-nav-right">
                      <IconChevronRight size={14} />
                    </span>
                  </button>
                ) : null}

                {store.connectionMode === 'server-hub' && !activeRemoteSession ? (
                  <button type="button" className="ctx-nav-row" {...intentPreloadHandlers(() => preloadContextPanel('board'))} onClick={() => store.setRightSidebarTab('board')}>
                    <span className="ctx-nav-left">
                      <span className="ctx-nav-tile"><IconCheckSquare size={15} /></span>
                      <span>{t.tabBoard}</span>
                    </span>
                    <span className="ctx-nav-right">
                      <IconChevronRight size={14} />
                    </span>
                  </button>
                ) : null}

                {!isPlatformGateway || activeRemoteSession ? (
                  <button type="button" className="ctx-nav-row" {...intentPreloadHandlers(() => preloadContextPanel('files'))} onClick={() => store.setRightSidebarTab('files')}>
                    <span className="ctx-nav-left">
                      <span className="ctx-nav-tile"><IconFileText size={15} /></span>
                      <span>{t.tabFiles}</span>
                    </span>
                    <span className="ctx-nav-right">
                      {currentWsName ? <span className="ctx-muted-meta" title={currentWsName}>{currentWsName}</span> : null}
                      <IconChevronRight size={14} />
                    </span>
                  </button>
                ) : null}

                <button type="button" className="ctx-nav-row" {...intentPreloadHandlers(() => preloadContextPanel('review'))} onClick={() => store.setRightSidebarTab('review')}>
                  <span className="ctx-nav-left">
                    <span className="ctx-nav-tile"><IconLayers size={15} /></span>
                    <span>{t.tabReview}</span>
                  </span>
                  <span className="ctx-nav-right">
                    {reviewCount > 0 ? (
                      <span className="sidebar-count-badge tabular">{reviewCount}</span>
                    ) : null}
                    <IconChevronRight size={14} />
                  </span>
                </button>

                {!isPlatformGateway ? (
                  <button type="button" className="ctx-nav-row" {...intentPreloadHandlers(() => preloadContextPanel('prompts'))} onClick={() => store.setRightSidebarTab('prompts')}>
                    <span className="ctx-nav-left">
                      <span className="ctx-nav-tile"><IconSpark size={15} /></span>
                      <span>{t.tabPrompts}</span>
                    </span>
                    <span className="ctx-nav-right">
                      <IconChevronRight size={14} />
                    </span>
                  </button>
                ) : null}

                <button type="button" className="ctx-nav-row" onClick={() => setHostModalOpen(true)}>
                  <span className="ctx-nav-left">
                    <span className="ctx-nav-tile"><IconMonitor size={15} /></span>
                    <span>{isPlatformGateway || showMobileOnly ? (isEn ? 'Workstations & Remote' : '工作站与远控') : (isEn ? 'Host Status' : '本机电脑状态')}</span>
                  </span>
                  <span className="ctx-nav-right">
                    <span className={`remote-status-dot ${hostEntryOnline ? 'online' : ''}`} aria-hidden="true" />
                    {hostEntryMeta ? <span className="ctx-muted-meta" title={hostEntryMeta}>{hostEntryMeta}</span> : null}
                    <IconChevronRight size={14} />
                  </span>
                </button>

                {showMobileOnly && !isPlatformGateway ? (
                  <button type="button" className="ctx-nav-row" {...intentPreloadHandlers(() => preloadContextPanel('devices'))} onClick={() => store.setRightSidebarTab('devices')}>
                    <span className="ctx-nav-left">
                      <span className="ctx-nav-tile"><IconPhone size={15} /></span>
                      <span>{t.tabDevices}</span>
                    </span>
                    <span className="ctx-nav-right">
                      <IconChevronRight size={14} />
                    </span>
                  </button>
                ) : null}
              </nav>

              {activeTodos.length > 0 ? (
                <>
                  <div className="ctx-divider" />
                  <section className="ctx-overview-section" aria-label={t.currentSteps}>
                    <div className="ctx-section-head">
                      <span className="ctx-section-title">{t.currentSteps}</span>
                      <span className="ctx-muted-meta tabular">
                        {activeTodos.filter((item) => item.status === 'completed').length}/{activeTodos.length}
                      </span>
                    </div>
                    <div className="ctx-todo-mini-list">
                      {activeTodos.map((item) => (
                        <div key={item.id} className="ctx-todo-mini-row">
                          {item.status === 'completed' ? (
                            <span style={{ color: 'var(--remote-green)', display: 'inline-flex' }}><IconCheck size={14} /></span>
                          ) : item.status === 'in_progress' ? (
                            <span className="sidebar-live-dot" />
                          ) : (
                            <span className="ctx-todo-dot" />
                          )}
                          <span className={item.status === 'completed' ? 'is-done' : ''}>{item.title}</span>
                        </div>
                      ))}
                    </div>
                  </section>
                </>
              ) : null}
            </>
          ) : null}

          {visitedTabs.map((mountedTab) => {
            if (mountedTab === 'overview') return null;
            const active = tab === mountedTab;
            return (
              <div
                key={mountedTab}
                className={`ctx-cached-tab${active ? '' : ' is-cached-hidden'}`}
                aria-hidden={!active ? true : undefined}
                inert={!active || undefined}
              >
                <Suspense fallback={<ContextPanelSkeleton />}>
                  {mountedTab === 'collab' ? <ContextCollabPanel store={store} /> : null}
                  {mountedTab === 'team' ? <ContextTeamPanel store={store} active={active} /> : null}
                  {mountedTab === 'board' ? <ContextBoardPanel store={store} active={active} /> : null}
                  {mountedTab === 'review' ? (
                    <ContextReviewPanel
                      store={store}
                      agentHub={agentHub}
                      active={active}
                      remoteSessionDiffs={remoteSessionDiffs}
                      nativeFallbackToolDiffs={nativeFallbackToolDiffs}
                    />
                  ) : null}
                  {mountedTab === 'files' ? (
                    <ContextWorkspaceFilesPanel
                      key={activeRemoteSession ? `${activeRemoteSession.runnerId}:${activeRemoteSession.hubSessionId}` : rawWs}
                      store={store}
                      remote={activeRemoteSession}
                      workspaceName={currentWsName}
                      refresh={filesRefresh}
                      dovetPlugin={activeRemoteSession ? undefined : dovetPlugin}
                    />
                  ) : null}
                  {mountedTab === 'prompts' ? <div className="ctx-embedded-page"><PromptSkillsMemoryPage store={store} isMobile={isMobile} /></div> : null}
                  {mountedTab === 'devices' ? <div className="ctx-embedded-page"><DevicesAndNodesPage store={store} agentHub={agentHub} /></div> : null}
                </Suspense>
              </div>
            );
          })}
        </div>
      </aside>
      <HostTelemetryModal
        open={hostModalOpen}
        onClose={() => setHostModalOpen(false)}
        store={store}
        agentHub={agentHub}
        remoteDesktop={remoteDesktop}
        onOpenAgentHubRunner={onOpenAgentHubRunner}
        onOpenSettingsHost={onOpenSettingsHost}
      />
    </>
  );
}

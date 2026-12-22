/**
 * Osmat v2.4.0 — Bilingual Hermes-Twin Right Sidebar & Mobile BottomSheet (`OsmatContextSidebar.tsx`).
 * Author: Tanner
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { workspaceLeafLabel } from '../lib/agenthubSessionTree';
import { extractSessionDiffsFromItems } from '../lib/universalDiffParser';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  RIGHT_SIDEBAR_MAX_WIDTH,
  RIGHT_SIDEBAR_MIN_WIDTH,
  clampRightSidebarWidth,
} from '../state/useProductStoreAux';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore, RightSidebarTabId } from '../types/product';
import { HostTelemetryModal } from './HostTelemetryModal';
import { consumeTopOverlayBack } from './Primitives';
import { useBottomSheetPhysics } from '../utils/useBottomSheetPhysics';
import { getActiveCssZoom, isMobilePlatformContext } from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadContextPanel } from '../utils/viewPreloader';
import {
  IconArrowLeft,
  IconCheck,
  IconChevronRight,
  IconClose,
  IconFileText,
  IconLayers,
  IconMonitor,
  IconPhone,
  IconRefresh,
  IconSpark,
  IconTopology,
} from './Icons';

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
const TerminalAndPrivilegePage = lazy(() =>
  (preloadContextPanel('terminal') as Promise<typeof import('./TerminalAndPrivilegePage')>).then((m) => ({ default: m.TerminalAndPrivilegePage })),
);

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
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlyArray<RightSidebarTabId>>([]);
  const [hostModalOpen, setHostModalOpen] = useState<boolean>(false);
  const [filesRefresh, setFilesRefresh] = useState(0);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const rightWidth = clampRightSidebarWidth(store.rightSidebarWidth ?? RIGHT_SIDEBAR_DEFAULT_WIDTH);

  useEffect(() => () => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  const handleResizerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      resizeCleanupRef.current?.();
      const targetEl = event.currentTarget;
      const pointerId = event.pointerId;
      try { targetEl.setPointerCapture(pointerId); } catch { /* ignore */ }
      document.body.classList.add('is-resizing-sidebar');
      const startWidth = rightWidth;
      let latestWidth = startWidth;
      let rafId: number | null = null;
      const onMove = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const zoom = getActiveCssZoom();
        const maxViewportWidth = Math.max(RIGHT_SIDEBAR_MIN_WIDTH, Math.floor((window.innerWidth * 0.56) / zoom));
        const rawWidth = Math.round((window.innerWidth - ev.clientX) / zoom);
        latestWidth = Math.min(Math.min(RIGHT_SIDEBAR_MAX_WIDTH, maxViewportWidth), Math.max(RIGHT_SIDEBAR_MIN_WIDTH, rawWidth));
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          const el = asideRef.current;
          if (el) {
            const px = `${latestWidth}px`;
            el.style.width = px;
            el.style.flexBasis = px;
          }
        });
      };
      const cleanup = () => {
        if (rafId !== null) { window.cancelAnimationFrame(rafId); rafId = null; }
        document.body.classList.remove('is-resizing-sidebar');
        try { if (targetEl.hasPointerCapture(pointerId)) targetEl.releasePointerCapture(pointerId); } catch { /* ignore */ }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        resizeCleanupRef.current = null;
      };
      const onUp = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
        store.setRightSidebarWidth?.(latestWidth);
      };
      const onCancel = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
        const el = asideRef.current;
        if (el) {
          const px = `${startWidth}px`;
          el.style.width = px;
          el.style.flexBasis = px;
        }
      };
      resizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [rightWidth, store.setRightSidebarWidth],
  );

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

  const activeRemoteSession = agentHub?.activeSession ?? null;
  const activeRemoteItems = agentHub?.activeItems;
  const remoteDiffCount = useMemo(
    () =>
      store.rightSidebarOpen && activeRemoteSession && activeRemoteItems
        ? extractSessionDiffsFromItems(activeRemoteItems).length
        : 0,
    [activeRemoteItems, activeRemoteSession, store.rightSidebarOpen],
  );

  if (!store.rightSidebarOpen) return null;

  const tab: RightSidebarTabId =
    (showMobileOnly && store.rightSidebarTab === 'terminal') ||
    (isPlatformGateway && (store.rightSidebarTab === 'collab' || store.rightSidebarTab === 'prompts' || store.rightSidebarTab === 'devices' || store.rightSidebarTab === 'terminal'))
      ? 'overview'
      : store.rightSidebarTab;
  const isDrilled = tab !== 'overview';
  const tabTitles: Record<RightSidebarTabId, string> = {
    overview: t.auxTitle,
    collab: t.tabCollab,
    review: t.tabReview,
    files: t.tabFiles,
    terminal: t.tabTerminal,
    prompts: t.tabPrompts,
    devices: t.tabDevices,
  };

  const sessionCheckpoints = store.activeSession
    ? store.checkpoints.filter((c) => c.sessionId === store.activeSession!.sessionId)
    : store.checkpoints;
  const reviewCount = activeRemoteSession ? remoteDiffCount : sessionCheckpoints.length;
  const activeTodos =
    store.streamingRun && store.streamingRun.todos.length > 0
      ? store.streamingRun.todos
      : (store.activeSession?.todos ?? []);
  const activeRemoteRunner =
    activeRemoteSession && agentHub
      ? (agentHub.activeRunner ?? agentHub.runners.find((r) => r.id === activeRemoteSession.runnerId) ?? null)
      : null;
  const rawWs = (store.selectedWorkspacePath || store.activeSession?.workspacePath || store.hostCapabilities.workspaceRoot || '').trim();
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
    ? { width: `${rightWidth}px`, flexBasis: `${rightWidth}px` }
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
        {dockedResizable ? (
          <div
            className="context-sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={isEn ? 'Resize context sidebar' : '调整右侧栏宽度'}
            aria-valuemin={RIGHT_SIDEBAR_MIN_WIDTH}
            aria-valuemax={RIGHT_SIDEBAR_MAX_WIDTH}
            aria-valuenow={rightWidth}
            tabIndex={0}
            onPointerDown={handleResizerPointerDown}
            onDoubleClick={() => store.setRightSidebarWidth?.(RIGHT_SIDEBAR_DEFAULT_WIDTH)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') { e.preventDefault(); store.setRightSidebarWidth?.(rightWidth + 16); }
              else if (e.key === 'ArrowRight') { e.preventDefault(); store.setRightSidebarWidth?.(rightWidth - 16); }
            }}
          />
        ) : null}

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
                  {mountedTab === 'review' ? <ContextReviewPanel store={store} agentHub={agentHub} /> : null}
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
                  {mountedTab === 'terminal' && !showMobileOnly ? <div className="ctx-embedded-page"><TerminalAndPrivilegePage store={store} /></div> : null}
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

import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import '../styles/context-sidebar.css';
import { useI18n } from '../i18n/messages';
import { workspaceLeafLabel } from '../lib/agenthubSessionTree';
import { aggregateSessionDiffsCached, createDiffAggregationCache, type DiffAggregationMemoState } from '../lib/diffAggregationCache';
import { extractNativeFallbackToolDiffs } from '../lib/reviewPanelHelpers';
import { RIGHT_SIDEBAR_DEFAULT_WIDTH, clampRightSidebarWidth } from '../state/useProductStoreAux';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { useBottomSheetPhysics } from '../utils/useBottomSheetPhysics';
import { preloadContextPanel } from '../utils/viewPreloader';
import { DetailTitleSlot } from './DetailTitle';
import { ContextHostTelemetryCard } from './ContextHostTelemetryCard';
import { ContextSubagentsPanel } from './ContextSubagentsPanel';
import { IconArrowLeft, IconCheck, IconRefresh, IconSliders } from './Icons';
import { consumeTopOverlayBack } from './Primitives';
import { SidebarResizer } from './SidebarResizer';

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
const PromptSnippetsPanel = lazy(() =>
  import('./PromptSnippetsPanel').then((m) => ({ default: m.PromptSnippetsPanel })),
);

export function OsmatContextSidebar({
  store, agentHub, dovetPlugin, remoteDesktop, onOpenAgentHubRunner, onOpenSettingsHost, onBindWorkstation, isMobile, isOverlay = false, setSidechatHost, onOpenRemoteSession,
}: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  dovetPlugin?: DovetPluginStore;
  remoteDesktop?: RemoteDesktopStore;
  onOpenAgentHubRunner?: () => void;
  onOpenSettingsHost?: () => void;
  onBindWorkstation?: () => void;
  isMobile: boolean;
  isOverlay?: boolean;
  setSidechatHost?: (host: HTMLDivElement | null) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const asideRef = useRef<HTMLElement | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
  const [refresh, setRefresh] = useState(0);
  const remote = agentHub?.activeSession ?? null;
  const requested = store.rightSidebarTab;
  const localOnly = requested === 'collab' || requested === 'team' || requested === 'board';
  const blocked = (localOnly && (store.connectionMode !== 'server-hub' || remote)) ||
    (store.connectionMode === 'platform-gateway' && (requested === 'prompts' || requested === 'devices')) ||
    (requested === 'steps' && remote);
  const tab = blocked ? 'review' : requested;
  const docked = !isMobile && !isOverlay;
  const drawer = tab === 'sidechat' || tab === 'subagents' || tab === 'host';
  const sheet = isMobile && !drawer;
  const drawerOpen = drawer && store.rightSidebarOpen;
  useLayoutEffect(() => {
    const panel = asideRef.current;
    if (!drawerOpen || !panel) return;
    const active = document.activeElement;
    const trigger = active instanceof HTMLButtonElement && !panel.contains(active)
      ? active : document.querySelector<HTMLButtonElement>('.session-actions > button');
    return () => {
      if (!trigger || !panel.contains(document.activeElement)) return;
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body || panel.isConnected) return;
        const target = trigger.closest('[inert]') && trigger.closest('#osmat-remote-sidebar')
          ? document.querySelector<HTMLButtonElement>('.mobile-menu-btn') : trigger;
        if (target?.isConnected && !target.disabled && !target.closest('[inert]')) target.focus({ preventScroll: true });
      });
    };
  }, [drawerOpen]);
  useEffect(() => {
    if (drawerOpen) asideRef.current?.focus({ preventScroll: true });
  }, [drawerOpen, tab]);
  const close = () => store.setRightSidebarOpen(false);
  const { dragBind } = useBottomSheetPhysics({
    open: store.rightSidebarOpen && !docked && !drawer, enabled: sheet, panelRef: asideRef, onDismiss: close,
  });
  const needsReview = store.rightSidebarOpen && tab === 'review';
  const remoteDiffCache = useRef<DiffAggregationMemoState | null>(null);
  const nativeDiffCache = useRef<DiffAggregationMemoState | null>(null);
  const activeItems = agentHub?.activeItems;
  const hasRemote = Boolean(remote);
  const remoteDiffs = useMemo(() => {
    if (!needsReview || !hasRemote || !activeItems) return [];
    remoteDiffCache.current ??= createDiffAggregationCache();
    return aggregateSessionDiffsCached(activeItems, remoteDiffCache.current);
  }, [activeItems, hasRemote, needsReview]);
  const checkpoints = useMemo(() => !needsReview || hasRemote || !store.activeSession ? [] :
    store.checkpoints.filter(item => item.sessionId === store.activeSession!.sessionId),
  [hasRemote, needsReview, store.activeSession?.sessionId, store.checkpoints]);
  const nativeDiffs = useMemo(() => {
    if (!needsReview || hasRemote || !store.activeSession) return [];
    nativeDiffCache.current ??= createDiffAggregationCache();
    return extractNativeFallbackToolDiffs(store.activeSession.entries, checkpoints, nativeDiffCache.current);
  }, [hasRemote, needsReview, checkpoints, store.activeSession?.entries]);

  if (!store.rightSidebarOpen) return null;

  const title = {
    collab: t.tabCollab, team: t.tabTeam, board: t.tabBoard, review: t.tabReview, files: t.tabFiles,
    prompts: t.tabPrompts, devices: t.tabDevices, steps: t.currentSteps,
    host: isEn ? 'Workstation status' : '工作站状态',
    snippets: isEn ? 'Prompt Library' : '提示词库',
    sidechat: isEn ? 'Sidechat' : '侧聊', subagents: isEn ? 'Subagents' : '子代理',
  }[tab];
  const openSettingsHostLabel = isEn ? 'Open in Settings' : '在设置中管理';
  const reviewCount = remote ? remoteDiffs.length : checkpoints.length + nativeDiffs.length;
  const run = store.streamingRun?.sessionId === store.activeSession?.sessionId ? store.streamingRun : null;
  const todos = run?.todos?.length ? run.todos : store.activeSession?.todos ?? [];
  const workspace = (store.selectedWorkspacePath || store.activeSession?.workspacePath || '').trim();
  const runner = agentHub?.activeRunner ?? agentHub?.runners.find(item => item.id === remote?.runnerId);
  const workspaceName = remote ? workspaceLeafLabel(remote.workspacePath, runner?.workspaceLabels)
    : workspace && workspace !== '.' ? workspace.split(/[/\\]/).filter(Boolean).pop() : store.activeSession?.workspaceLabel;
  const width = clampRightSidebarWidth(store.rightSidebarWidth ?? RIGHT_SIDEBAR_DEFAULT_WIDTH);
  return (
    <>
      {!docked && <div className="remote-drawer-backdrop open" aria-hidden="true" onClick={close} />}
      <aside ref={asideRef} id="osmat-context-sidebar" tabIndex={-1} aria-labelledby="context-tool-title"
        role={docked ? undefined : 'dialog'} aria-modal={isMobile ? true : undefined}
        className={`osmat-context-sidebar${sheet ? ' is-mobile-sheet' : isMobile ? ' is-chat-drawer' : ''}`} style={docked ? { width } : undefined}>
        {docked && store.setRightSidebarWidth && <SidebarResizer side="right" width={width} onResize={store.setRightSidebarWidth} />}
        {sheet && <div className="ctx-sheet-handle-bar" {...dragBind}><span className="ht-sheet-handle" aria-hidden="true" /></div>}
        <div className="ctx-sidebar-header" {...(sheet ? dragBind : {})}>
          <button type="button" className="remote-icon-btn" aria-label={isEn ? 'Back' : '返回'}
            onClick={() => { if (!consumeTopOverlayBack()) close(); }}><IconArrowLeft size={18} /></button>
          <strong id="context-tool-title" ref={setTitleSlot} className="ctx-header-title detail-title-slot"><span>{title}</span></strong>
          {tab === 'review' && reviewCount > 0 && <span className="sidebar-count-badge tabular">{reviewCount}</span>}
          {tab === 'steps' && <span className="ctx-muted-meta tabular">{todos.filter(item => item.status === 'completed').length}/{todos.length}</span>}
          {(tab === 'files' || tab === 'collab' || tab === 'prompts' || tab === 'host' || tab === 'team' || tab === 'board') && <button type="button" className="remote-icon-btn" aria-label={isEn ? 'Refresh' : '刷新'}
            onClick={() => {
              if (tab === 'prompts') void store.refreshCompiledPrompt(false);
              else setRefresh(value => value + 1);
            }}><IconRefresh size={16} /></button>}
          {tab === 'host' && onOpenSettingsHost && <button type="button" className="remote-icon-btn"
            aria-label={openSettingsHostLabel} title={openSettingsHostLabel}
            onClick={() => { close(); onOpenSettingsHost(); }}><IconSliders size={16} /></button>}
        </div>
        <div className="ctx-sidebar-body" key={tab}>
          <Suspense fallback={<div className="osmat-skeleton-card" role="status" aria-label={title} style={{ height: 120 }} />}>
            {tab === 'host' && <ContextHostTelemetryCard
              store={store} agentHub={agentHub} remoteDesktop={remoteDesktop}
              variant="drawer" refreshSignal={refresh}
              onBeforeNavigate={close} onBindWorkstation={onBindWorkstation}
              onOpenAgentHubRunner={onOpenAgentHubRunner ? () => { close(); onOpenAgentHubRunner(); } : undefined}
            />}
            {tab === 'sidechat' && <div ref={setSidechatHost} className="sidechat" />}
            {tab === 'subagents' && agentHub && <ContextSubagentsPanel hub={agentHub} parentKey={store.subagentParentKey} isEn={isEn}
              onOpenSession={onOpenRemoteSession && ((runner, session) => { close(); onOpenRemoteSession(runner, session); })}
              key={JSON.stringify([agentHub.endpointKey, agentHub.draftScope?.account, store.subagentParentKey ?? [remote?.runnerId, remote?.hubSessionId]])} />}
            {tab === 'collab' && <ContextCollabPanel store={store} active refresh={refresh} />}
            {tab === 'team' && <ContextTeamPanel store={store} active refresh={refresh} />}
            {tab === 'board' && <ContextBoardPanel store={store} active refresh={refresh} />}
            {tab === 'review' && <ContextReviewPanel store={store} agentHub={agentHub} active
              remoteSessionDiffs={remoteDiffs} nativeFallbackToolDiffs={nativeDiffs} />}
            {tab === 'files' && <ContextWorkspaceFilesPanel key={remote ? `${remote.runnerId}:${remote.hubSessionId}` : workspace}
              store={store} active remote={remote} workspaceName={workspaceName ?? ''} refresh={refresh} dovetPlugin={remote ? undefined : dovetPlugin} />}
            {(tab === 'prompts' || tab === 'snippets') && <DetailTitleSlot.Provider value={titleSlot}>
              <div className="ctx-embedded-page">
                {tab === 'snippets' ? <PromptSnippetsPanel store={store} isEn={isEn} /> : <PromptSkillsMemoryPage store={store} isMobile={isMobile} />}
              </div>
            </DetailTitleSlot.Provider>}
            {tab === 'devices' && <div className="ctx-embedded-page"><DevicesAndNodesPage store={store} agentHub={agentHub} /></div>}
            {tab === 'steps' && <div className="ctx-todo-mini-list">
              {todos.map(item => <div className="ctx-todo-mini-row" key={item.id}>
                {item.status === 'completed' ? <IconCheck size={14} /> :
                  <span className={item.status === 'in_progress' ? 'sidebar-live-dot' : 'ctx-todo-dot'} />}
                <span className={item.status === 'completed' ? 'is-done' : ''}>{item.title}</span>
              </div>)}
            </div>}
          </Suspense>
        </div>
      </aside>
    </>
  );
}

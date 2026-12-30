/**
 * Osmat v2.5.0 — Fixed App-Shell Header with First-Class Primary Stage Switcher (`OsmatRemoteHeader.tsx`).
 * Surfaces built-in AgentHub directly in the top bar with live online runner count & pending approval badge,
 * eliminating mode errors between Local Osmat Chat and Remote AgentHub Workstations.
 * Author: Tanner
 */
import { memo, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { formatShortcutLabel } from '../constants/keyboardShortcuts';
import { useI18n } from '../i18n/messages';
import { useResolvedHostPluginRegistry, type HostPluginRegistry } from '../plugins';
import { buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import { getAgentBrandMeta, isRemoteSessionRunning, sameProviderSessionId } from '../lib/agenthubSessionTree';
import { humanizeToolStatusLabel } from '../lib/liveTurnProgress';
import { toolActivity } from '../lib/turnActivity';
import { useStreamingReply } from '../state/ephemeralStores';
import { SessionUnreadDot } from '../state/sessionReadState';
import { programLabel } from './TurnProgressIndicator';
import { reconnectLabel } from '../lib/remoteTurnRetry';
import type { SessionExportAction } from '../lib/sessionExport';
import { bindHeaderScrolledHost } from '../state/ephemeralStores';
import { getNativeApprovalsList, selectPrimaryNativeApproval } from '../state/nativeApprovalStore';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { jumpToUrgentIntervention } from '../utils/interventionFocus';
import { intentPreloadHandlers } from '../utils/viewPreloader';
import { handleDesktopDragMouseDown } from '../utils/tauriHostBridge';
import { DesktopWindowControls } from './DesktopWindowControls';
import {
  IconArrowLeft,
  IconChat,
  IconLayers,
  IconMenu,
  IconMoon,
  IconPlugins,
  IconPlus,
  IconSearch,
  IconSidebarLeft,
  IconSun,
} from './Icons';
import { useRealElapsedLabel, useStabilizedStatusLabel } from './LiveTurnProgress';
import { resolveOsmatTheme, type OsmatThemeMode } from './Primitives';
import { SessionExportMenu } from './SessionExportMenu';
import { SessionActionsMenu } from './SessionActionsMenu';
import { supportsSidechat } from './LazyStageSlot';

export interface OsmatRemoteHeaderProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  pluginRegistry?: HostPluginRegistry;
  primaryStage: PrimaryStageId;
  onSwitchStage: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onOpenDesktop?: RemoteDesktopStore['openRemoteDesktop'];
  onManageRemote: () => void;
  isMobile: boolean;
  inTauriHost: boolean;
  themeMode: OsmatThemeMode;
  scrolled?: boolean;
  showInAppBanner?: boolean;
  inert?: boolean;
  onToggleQuickTheme: () => void;
}

export const OsmatRemoteHeader = memo(function OsmatRemoteHeader({
  store,
  agentHub,
  magpiePlugin,
  dovetPlugin,
  pluginRegistry,
  primaryStage,
  onSwitchStage,
  onOpenRemoteSession,
  onOpenDesktop,
  onManageRemote,
  isMobile,
  inTauriHost,
  themeMode,
  scrolled = false,
  showInAppBanner = true,
  inert = false,
  onToggleQuickTheme,
}: OsmatRemoteHeaderProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [renaming, setRenaming] = useState<boolean>(false);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const lastCompEndRef = useRef<number | null>(null);
  const cancellingRenameRef = useRef<boolean>(false);

  const registry = useResolvedHostPluginRegistry({
    pluginRegistry,
    connectionMode: store.connectionMode,
    store,
    magpiePlugin,
    dovetPlugin,
  });
  const headerPlugins = registry.resolveSlots('header');
  const activeStagePlugin =
    primaryStage !== 'local'
      ? registry.resolveSlots('stage').find((plugin) => plugin.id === primaryStage)
      : undefined;
  const inPluginStage = Boolean(activeStagePlugin);
  const remoteSession = !inPluginStage ? agentHub?.activeSession ?? null : null;
  const activeSession = remoteSession || inPluginStage ? null : store.activeSession;
  const hasActiveChat = Boolean(activeSession || remoteSession);
  const canSidechat = hasActiveChat && supportsSidechat(store.connectionMode);
  const chatKey = JSON.stringify([store.connectionMode, store.gatewayBaseUrl, agentHub?.endpointKey, store.settings?.agentHubAuthFingerprint,
    remoteSession?.runnerId, remoteSession?.hubSessionId, activeSession?.sessionId]);
  const sidechatOpen = store.rightSidebarOpen && store.rightSidebarTab === 'sidechat';
  const openSidechat = () => sidechatOpen ? store.setRightSidebarOpen(false) : store.openContextSidebar('sidechat');
  useEffect(() => {
    if (!canSidechat && sidechatOpen) store.setRightSidebarOpen(false);
  }, [canSidechat, sidechatOpen, store.setRightSidebarOpen]);
  const sessionCheckpointCount = activeSession
    ? store.checkpoints.filter((c) => c.sessionId === activeSession.sessionId).length
    : 0;
  const resolvedTheme = resolveOsmatTheme(themeMode);
  const nativeApprovals = getNativeApprovalsList(store);
  const primaryNativeApproval = selectPrimaryNativeApproval(nativeApprovals, store.activeSession?.sessionId);
  const suppressRemoteBannerForMobileNative = isMobile && Boolean(primaryNativeApproval);
  const remotePendingCount = (agentHub?.allPendingApprovals.length ?? 0) + (agentHub?.allPendingQuestions.length ?? 0);
  const totalBadgeCount = nativeApprovals.length + remotePendingCount;
  const bannerRemoteApproval = !suppressRemoteBannerForMobileNative
    ? agentHub?.allPendingApprovals.find(
        (a) =>
          !remoteSession ||
          a.hubSessionId !== remoteSession.hubSessionId ||
          (a.runnerId && a.runnerId !== remoteSession.runnerId),
      ) ?? null
    : null;
  const bannerRemoteQuestion = !suppressRemoteBannerForMobileNative && !bannerRemoteApproval
    ? agentHub?.allPendingQuestions.find(
        (q) =>
          !remoteSession ||
          q.hubSessionId !== remoteSession.hubSessionId ||
          (q.runnerId && q.runnerId !== remoteSession.runnerId),
      ) ?? null
    : null;

  const liveRunForSession =
    activeSession && store.streamingRun?.sessionId === activeSession.sessionId
      ? store.streamingRun
      : null;

  const replying = useStreamingReply(liveRunForSession?.sessionId);
  const rawLiveRunStatusText = (() => {
    if (!liveRunForSession) return '';
    const todos = liveRunForSession.todos;
    if (todos.length > 0) {
      const done = todos.filter((item) => item.status === 'completed').length;
      return isEn
        ? `Step ${Math.min(todos.length, done + 1)} / ${todos.length}`
        : `正在执行第 ${Math.min(todos.length, done + 1)} / ${todos.length} 步`;
    }
    const runningTool = liveRunForSession.activeTools.findLast((item) => item.status === 'running');
    if (runningTool) return programLabel(toolActivity(runningTool), isEn) ?? humanizeToolStatusLabel(runningTool.name, isEn);
    if (replying) return isEn ? 'Writing a reply' : '正在回复';
    return isEn ? 'Thinking…' : '正在思考…';
  })();
  const liveRunStatusText = useStabilizedStatusLabel(
    rawLiveRunStatusText,
    Boolean(liveRunForSession),
    liveRunForSession?.runId ?? '',
  );
  const liveRunElapsed = useRealElapsedLabel(liveRunForSession?.startedAtMs ?? null, Boolean(liveRunForSession));

  const startInlineRename = () => {
    if (!activeSession) return;
    cancellingRenameRef.current = false;
    setRenameDraft(activeSession.title);
    setRenaming(true);
  };

  const commitInlineRename = () => {
    if (cancellingRenameRef.current) {
      cancellingRenameRef.current = false;
      setRenaming(false);
      return;
    }
    setRenaming(false);
    if (!activeSession) return;
    const clean = renameDraft.trim();
    if (clean && clean !== activeSession.title) {
      void store.renameSession(activeSession.sessionId, clean);
    }
  };

  const handleRenameKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
      if (
        native.isComposing ||
        native.keyCode === 229 ||
        (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50)
      ) {
        return;
      }
      commitInlineRename();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancellingRenameRef.current = true;
      setRenaming(false);
    }
  };

  const isRemoteRunning = isRemoteSessionRunning(remoteSession);
  const reconnecting = isRemoteRunning && agentHub && reconnectLabel(agentHub, isEn);
  const remoteHostName = remoteSession
    ? (buildRunnerDeviceLabelMap(agentHub?.runners ?? [], isEn, agentHub?.verifiedLocalRunnerId).get(remoteSession.runnerId) || remoteSession.runnerId)
    : '';
  const newChat = () => {
    onSwitchStage('local', { clearRemote: true });
    store.openWelcome();
  };
  const parentId = remoteSession?.parentProviderSessionId;
  const parent = parentId && agentHub?.sessions.find(item =>
    item.runnerId === remoteSession?.runnerId && sameProviderSessionId(item.providerSessionId, parentId));
  const parentRunner = parentId ? agentHub?.runners.find(item => item.id === remoteSession?.runnerId) : undefined;
  const openParent = parentId && agentHub && remoteSession && (parent || parentRunner?.online) ? async () => {
    if (parent) return onOpenRemoteSession(parent.runnerId, parent.hubSessionId);
    if (!parentRunner) return;
    const candidate = parentRunner.candidates.find(item => sameProviderSessionId(item.providerSessionId, parentId));
    const hubId = await agentHub.resumeCandidate(parentRunner, {
      providerSessionId: parentId, provider: remoteSession.agent, workspacePath: remoteSession.workspacePath,
      title: '', ...candidate, resumable: false,
    });
    if (hubId) onOpenRemoteSession(parentRunner.id, hubId);
  } : undefined;

  const handleHeaderExport = (action: SessionExportAction) => {
    if (activeSession) {
      if (store.exportSession) {
        void store.exportSession(activeSession.sessionId, action);
      } else if (action === 'markdown') {
        void store.exportSessionMarkdown(activeSession.sessionId);
      }
      return;
    }
    if (remoteSession && agentHub) {
      const runner = agentHub.runners.find((r) => r.id === remoteSession.runnerId);
      void import('../lib/sessionExport').then(({ runRemoteSessionExport }) =>
        runRemoteSessionExport(action, {
          session: remoteSession,
          runnerId: remoteSession.runnerId,
          runnerOnline: Boolean(runner?.online ?? remoteSession.online),
          runners: agentHub.runners,
          sessions: agentHub.sessions,
          verifiedLocalRunnerId: agentHub.verifiedLocalRunnerId,
          activeTarget: agentHub.activeTarget,
          activeItems: agentHub.activeItems,
          activePlanSteps: agentHub.activePlanSteps,
          streamConnected: agentHub.streamState === 'connected',
          pushToast: store.pushToast,
          isEn,
        }),
      );
    }
  };

  return (
    <>
      <header
        ref={bindHeaderScrolledHost}
        data-scrolled={scrolled ? 'true' : undefined}
        inert={inert || undefined}
        onMouseDown={inTauriHost ? handleDesktopDragMouseDown : undefined}
      >
        <div className="remote-header-left">
          {inPluginStage || openParent ? (
            <button
              type="button"
              className="remote-icon-btn header-back-btn"
              onClick={openParent ?? (() => onSwitchStage('local', { clearRemote: false }))}
              aria-label={openParent ? (isEn ? 'Back to parent' : '返回主会话') : (isEn ? 'Back to Chat' : '返回对话')}
            >
              <IconArrowLeft size={18} />
            </button>
          ) : isMobile ? (
            <button
              type="button"
              className="remote-icon-btn mobile-menu-btn"
              aria-controls="osmat-remote-sidebar"
              aria-expanded={store.drawerOpen}
              aria-label={t.openMenu}
              onClick={() => store.setDrawerOpen(true)}
            >
              <IconMenu size={18} />
              {totalBadgeCount === 0 && <SessionUnreadDot isEn={isEn} />}
              {totalBadgeCount > 0 ? (
                <span className="remote-mobile-menu-badge tabular" aria-hidden="true">{totalBadgeCount}</span>
              ) : null}
            </button>
          ) : store.sidebarCollapsed ? (
            <button
              type="button"
              className="remote-icon-btn expand-btn"
              aria-label={t.expandSidebar}
              title={t.expandSidebar}
              onClick={store.toggleSidebarCollapsed}
            >
              <IconSidebarLeft size={17} direction="expand" />
            </button>
          ) : null}

          {/* Context Title / Remote Session Title (AgentHub RemoteHeader parity — clean 2-line hierarchy) */}
          <div className="remote-header-title-wrap">
            {remoteSession ? (
              <>
                <h1 className="header-remote-h1">
                  <span className="header-title-ellipsis" title={remoteSession.title}>{remoteSession.title}</span>
                </h1>
                <p className="header-remote-sub">
                  {isMobile && isRemoteRunning ? null : (
                    <span className="header-remote-host" title={remoteHostName}>
                      {remoteHostName} · {getAgentBrandMeta(remoteSession.agent).label}
                    </span>
                  )}
                  {isRemoteRunning ? (
                    <>
                      {!isMobile ? <span className="header-remote-sep" aria-hidden="true">·</span> : null}
                      <span className={reconnecting ? 'header-remote-state' : 'header-remote-state osmat-text-shimmer is-inline'}>
                        {reconnecting ? (isEn ? 'Waiting for connection' : '等待连接') : (isEn ? 'Working' : '正在工作')}
                      </span>
                    </>
                  ) : !remoteSession.online ? (
                    <>
                      <span className="header-remote-sep" aria-hidden="true">·</span>
                      <span className="header-remote-state">{isEn ? 'Offline' : '离线'}</span>
                    </>
                  ) : null}
                </p>
              </>
            ) : activeStagePlugin ? (
              <h1>
                {isEn
                  ? (activeStagePlugin.header?.stageTitleEn ?? activeStagePlugin.header?.stageTitle ?? activeStagePlugin.manifest.name)
                  : (activeStagePlugin.header?.stageTitle ?? activeStagePlugin.manifest.name)}
              </h1>
            ) : activeSession ? (
              <>
                {renaming ? (
                  <input
                    type="text"
                    className="inline-rename-input"
                    style={{ maxWidth: 420 }}
                    aria-label={t.rename}
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
                    onKeyDown={handleRenameKeyDown}
                    onBlur={commitInlineRename}
                  />
                ) : (
                  <h1>
                    <button
                      type="button"
                      className="header-title-btn"
                      onClick={startInlineRename}
                      title={t.rename}
                    >
                      <span className="header-title-ellipsis">{activeSession.title}</span>
                    </button>
                  </h1>
                )}
                {liveRunStatusText ? (
                  <p className="header-remote-sub">
                    <span className="osmat-text-shimmer is-inline">{liveRunStatusText}</span>
                    {liveRunElapsed ? (
                      <>
                        <span className="header-remote-sep" aria-hidden="true">·</span>
                        <span className="header-remote-state tabular">{liveRunElapsed}</span>
                      </>
                    ) : null}
                  </p>
                ) : null}
              </>
            ) : !isMobile ? (
              <h1 className="header-subtle-title">{t.newChatTitle}</h1>
            ) : null}
          </div>
        </div>

        <div className="remote-main-header-actions">
          {headerPlugins.map((plugin) => {
            const header = plugin.header;
            if (!header) return null;
            const isActive = primaryStage === plugin.id;
            const preloadProps = header.preload ? intentPreloadHandlers(header.preload) : {};
            return (
              <button
                key={plugin.id}
                type="button"
                className={`mp-header-icon-btn${isActive ? ' active' : ''}`}
                aria-label={isEn ? (header.ariaLabelEn ?? header.ariaLabel) : header.ariaLabel}
                aria-current={isActive ? 'page' : undefined}
                title={isEn ? (header.titleEn ?? header.title) : header.title}
                {...preloadProps}
                onClick={() => onSwitchStage(isActive ? 'local' : plugin.id)}
              >
                {header.icon ?? plugin.icon ?? <IconPlugins size={16} />}
                {header.statusDot ? (
                  <span
                    className={`mp-header-status-dot${header.statusDot === 'urgent' ? ' is-urgent' : ''}`}
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            );
          })}

          {!isMobile && hasActiveChat ? (
            <>
              {activeSession && sessionCheckpointCount > 0 ? (
                <button
                  type="button"
                  className={`header-action-pill ${store.rightSidebarOpen && store.rightSidebarTab === 'review' ? 'active' : ''}`}
                  onClick={() => store.openContextSidebar('review')}
                  aria-label={isEn ? `Review ${sessionCheckpointCount} file changes` : `查看 ${sessionCheckpointCount} 处文件变更`}
                  title={isEn ? 'Open file change checkpoints & rollback' : '打开文件变更检查点与一键回滚'}
                >
                  <IconLayers size={14} />
                  <span className="tabular">{isEn ? `Review ${sessionCheckpointCount}` : `变更 ${sessionCheckpointCount}`}</span>
                </button>
              ) : null}

              <button
                type="button"
                className={`header-action-pill ${store.findInChatOpen ? 'active' : ''}`}
                onClick={() => store.setFindInChatOpen(!store.findInChatOpen)}
                aria-label={t.findInChat}
                aria-pressed={store.findInChatOpen}
                title={`${t.findInChat} (${formatShortcutLabel(['Mod', 'F'])})`}
              >
                <IconSearch size={14} />
                <span>{t.findInChat}</span>
              </button>

              {canSidechat && (
                <button type="button" className={`header-action-pill${sidechatOpen ? ' active' : ''}`}
                  aria-expanded={sidechatOpen} aria-controls="osmat-context-sidebar" onClick={openSidechat}>
                  <IconChat size={15} /><span>{isEn ? 'Sidechat' : '侧聊'}</span>
                </button>
              )}
              <SessionExportMenu variant="pill" onSelectAction={handleHeaderExport} />
            </>
          ) : null}

          {!isMobile && <div className="header-glass-group">
            <button
              type="button"
              className="remote-icon-btn"
              aria-label={resolvedTheme === 'dark' ? t.switchToLight : t.switchToDark}
              title={resolvedTheme === 'dark' ? t.switchToLight : t.switchToDark}
              onClick={onToggleQuickTheme}
            >
              {resolvedTheme === 'dark' ? <IconSun size={16} /> : <IconMoon size={16} />}
            </button>

            {store.sidebarCollapsed ? (
              <button
                type="button"
                className="remote-icon-btn"
                aria-label={t.newChat}
                title={t.newChat}
                onClick={newChat}
              >
                <IconPlus size={16} />
              </button>
            ) : null}
          </div>}
          <SessionActionsMenu
            key={chatKey}
            store={store}
            agentHub={agentHub}
            activeRemoteSession={remoteSession}
            isMobile={isMobile}
            hasActiveChat={hasActiveChat}
            dark={resolvedTheme === 'dark'}
            onNew={newChat}
            onTheme={onToggleQuickTheme}
            onFind={() => store.setFindInChatOpen(!store.findInChatOpen)}
            onExport={handleHeaderExport}
            onSidechat={canSidechat ? openSidechat : undefined}
            onOpenDesktop={onOpenDesktop}
            onManageRemote={onManageRemote}
          />

          <DesktopWindowControls inTauriHost={inTauriHost} />
        </div>
      </header>

      {showInAppBanner && isMobile && !store.drawerOpen && primaryNativeApproval ? (
        <div className="remote-mobile-attention-banner" role="region" aria-label={t.awaitingConfirm} inert={inert || undefined}>
          <span className="remote-mobile-attention-dot" aria-hidden="true" />
          <span className="remote-mobile-attention-text">
            {t.confirmPromptPrefix}{primaryNativeApproval.title}
          </span>
          <button
            type="button"
            className="remote-mobile-attention-btn"
            onClick={() =>
              jumpToUrgentIntervention(
                { kind: 'native-approval', item: primaryNativeApproval },
                {
                  openLocalSession: (targetSid) => {
                    const needsSwitch =
                      primaryStage !== 'local' ||
                      Boolean(remoteSession) ||
                      (Boolean(targetSid) && targetSid !== store.activeSession?.sessionId);
                    if (needsSwitch) {
                      onSwitchStage('local', { clearRemote: true });
                      if (targetSid) store.selectSession(targetSid);
                    }
                  },
                },
              )
            }
          >
            {isEn ? 'Review' : '查看审批'}
          </button>
        </div>
      ) : showInAppBanner && !store.drawerOpen && bannerRemoteApproval && agentHub ? (
        <div
          className="remote-mobile-attention-banner is-urgent"
          role="region"
          aria-label={isEn ? 'Workstation approval pending' : '电脑工作站待审批'}
          inert={inert || undefined}
        >
          <span className="remote-mobile-attention-dot" aria-hidden="true" />
          <span className="remote-mobile-attention-text">
            {isEn ? 'Workstation approval: ' : '电脑工作站待审批：'}
            {bannerRemoteApproval.toolName ||
              bannerRemoteApproval.sessionTitle ||
              agentHub.runners.find((r) => r.id === bannerRemoteApproval.runnerId)?.deviceName ||
              bannerRemoteApproval.runnerId}
          </span>
          <button
            type="button"
            className="remote-mobile-attention-btn"
            onClick={() =>
              jumpToUrgentIntervention(
                { kind: 'approval', item: bannerRemoteApproval },
                { openRemoteSession: onOpenRemoteSession },
              )
            }
          >
            {isEn ? 'Review' : '前往审批'}
          </button>
        </div>
      ) : showInAppBanner && !store.drawerOpen && bannerRemoteQuestion && agentHub ? (
        <div
          className="remote-mobile-attention-banner is-urgent"
          role="region"
          aria-label={isEn ? 'Workstation question pending' : '电脑工作站待回复提问'}
          inert={inert || undefined}
        >
          <span className="remote-mobile-attention-dot" aria-hidden="true" />
          <span className="remote-mobile-attention-text">
            {isEn ? 'Workstation question: ' : '电脑工作站待回复：'}
            {bannerRemoteQuestion.header ||
              bannerRemoteQuestion.prompt ||
              bannerRemoteQuestion.sessionTitle ||
              agentHub.runners.find((r) => r.id === bannerRemoteQuestion.runnerId)?.deviceName ||
              bannerRemoteQuestion.runnerId}
          </span>
          <button
            type="button"
            className="remote-mobile-attention-btn"
            onClick={() =>
              jumpToUrgentIntervention(
                { kind: 'question', item: bannerRemoteQuestion },
                { openRemoteSession: onOpenRemoteSession },
              )
            }
          >
            {isEn ? 'Answer' : '前往回复'}
          </button>
        </div>
      ) : null}
    </>
  );
});

/**
 * Osmat v2.5.0 — Fixed App-Shell Header with First-Class Primary Stage Switcher (`OsmatRemoteHeader.tsx`).
 * Surfaces built-in AgentHub directly in the top bar with live online runner count & pending approval badge,
 * eliminating mode errors between Local Osmat Chat and Remote AgentHub Workstations.
 * Author: Tanner
 */
import { memo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { formatShortcutLabel } from '../constants/keyboardShortcuts';
import { useI18n } from '../i18n/messages';
import { buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import { getAgentBrandMeta, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { humanizeToolStatusLabel } from '../lib/liveTurnProgress';
import { reconnectLabel } from '../lib/remoteTurnRetry';
import { runRemoteSessionExport, type SessionExportAction } from '../lib/sessionExport';
import { bindHeaderScrolledHost } from '../state/ephemeralStores';
import { approvalAttemptKey, questionAttemptKey } from '../state/agentHubFsm';
import { getNativeApprovalsList, selectPrimaryNativeApproval } from '../state/nativeApprovalStore';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { scheduleRemoteInterventionFocus } from '../utils/interventionFocus';
import { intentPreloadHandlers, preloadAllContextPanels, preloadDovetStage, preloadMagpieStage } from '../utils/viewPreloader';
import {
  handleDesktopDragMouseDown,
  isMobilePlatformContext,
} from '../utils/tauriHostBridge';
import { DesktopWindowControls } from './DesktopWindowControls';
import {
  IconArrowLeft,
  IconDovet,
  IconLayers,
  IconMagpie,
  IconMenu,
  IconMoon,
  IconPlus,
  IconSearch,
  IconSidebarLeft,
  IconSidebarRight,
  IconSun,
} from './Icons';
import { useRealElapsedLabel, useStabilizedStatusLabel } from './LiveTurnProgress';
import { resolveOsmatTheme, type OsmatThemeMode } from './Primitives';
import { SessionExportMenu } from './SessionExportMenu';

export interface OsmatRemoteHeaderProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  primaryStage: PrimaryStageId;
  onSwitchStage: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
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
  primaryStage,
  onSwitchStage,
  onOpenRemoteSession,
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

  const inDovet = primaryStage === 'dovet' && Boolean(dovetPlugin?.config.enabled);
  const inMagpie = primaryStage === 'magpie' && Boolean(magpiePlugin?.config.enabled);
  const remoteSession = !inDovet && !inMagpie ? agentHub?.activeSession ?? null : null;
  const activeSession = remoteSession || inDovet || inMagpie ? null : store.activeSession;
  const hasActiveChat = Boolean(activeSession || remoteSession);
  const sessionCheckpointCount = activeSession
    ? store.checkpoints.filter((c) => c.sessionId === activeSession.sessionId).length
    : 0;
  const resolvedTheme = resolveOsmatTheme(themeMode);
  const nativeApprovals = getNativeApprovalsList(store);
  const primaryNativeApproval = selectPrimaryNativeApproval(nativeApprovals, store.activeSession?.sessionId);
  const remotePendingCount = (agentHub?.allPendingApprovals.length ?? 0) + (agentHub?.allPendingQuestions.length ?? 0);
  const totalBadgeCount = nativeApprovals.length + remotePendingCount;
  const bannerRemoteApproval = !primaryNativeApproval
    ? agentHub?.allPendingApprovals.find(
        (a) =>
          !remoteSession ||
          a.hubSessionId !== remoteSession.hubSessionId ||
          (a.runnerId && a.runnerId !== remoteSession.runnerId),
      ) ?? null
    : null;
  const bannerRemoteQuestion = !primaryNativeApproval && !bannerRemoteApproval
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

  const rawLiveRunStatusText = (() => {
    if (!liveRunForSession) return '';
    const todos = liveRunForSession.todos;
    if (todos.length > 0) {
      const done = todos.filter((item) => item.status === 'completed').length;
      return isEn
        ? `Step ${Math.min(todos.length, done + 1)} / ${todos.length}`
        : `正在执行第 ${Math.min(todos.length, done + 1)} / ${todos.length} 步`;
    }
    const runningTool = liveRunForSession.activeTools.find((item) => item.status === 'running');
    if (runningTool) return humanizeToolStatusLabel(runningTool.name, isEn);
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
  const showHeaderNewChat = isMobile || store.sidebarCollapsed;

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
      void runRemoteSessionExport(action, {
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
      });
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
          {isMobile ? (
            <button
              type="button"
              className="remote-icon-btn mobile-menu-btn"
              aria-controls="osmat-remote-sidebar"
              aria-expanded={store.drawerOpen}
              aria-label={t.openMenu}
              onClick={() => store.setDrawerOpen(true)}
            >
              <IconMenu size={18} />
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

          {/* Compact back pill only for dedicated sub-pages (Magpie / Dovet) */}
          {inMagpie || inDovet ? (
            <button
              type="button"
              className="header-back-crumb"
              onClick={() => onSwitchStage('local', { clearRemote: false })}
              aria-label={isEn ? 'Back to Chat' : '返回对话'}
            >
              <IconArrowLeft size={14} />
              <span>{isEn ? 'Back' : '返回'}</span>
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
            ) : inMagpie ? (
              <h1>{isEn ? 'Magpie Gateway' : 'Magpie 控制台'}</h1>
            ) : inDovet ? (
              <h1>{isEn ? 'Dovet Transfer' : 'Dovet 跨端互传'}</h1>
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
          {dovetPlugin?.config.enabled ? (
            <button
              type="button"
              className={`mp-header-icon-btn${inDovet ? ' active' : ''}`}
              aria-label={isEn ? 'Open Dovet Transfer' : '打开 Dovet 跨端互传'}
              aria-current={inDovet ? 'page' : undefined}
              title={isEn ? 'Dovet Transfer (Alt+3)' : 'Dovet 跨端互传 (Alt+3)'}
              {...intentPreloadHandlers(preloadDovetStage)}
              onClick={() => onSwitchStage(inDovet ? 'local' : 'dovet')}
            >
              <IconDovet size={16} />
              {dovetPlugin.totalUnread > 0 ? (
                <span className="mp-header-status-dot is-urgent" aria-hidden="true" />
              ) : null}
            </button>
          ) : null}

          {magpiePlugin?.config.enabled ? (
            <button
              type="button"
              className={`mp-header-icon-btn${inMagpie ? ' active' : ''}`}
              aria-label={isEn ? 'Open Magpie Console' : '打开 Magpie 控制台'}
              aria-current={inMagpie ? 'page' : undefined}
              title={isEn ? 'Magpie Gateway Console' : 'Magpie 网关控制台'}
              {...intentPreloadHandlers(preloadMagpieStage)}
              onClick={() => onSwitchStage(inMagpie ? 'local' : 'magpie')}
            >
              <IconMagpie size={17} />
              {magpiePlugin.statusline?.ok && !magpiePlugin.statuslineError && !magpiePlugin.dashboardError ? (
                <span className="mp-header-status-dot" aria-hidden="true" />
              ) : null}
            </button>
          ) : null}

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

              <SessionExportMenu variant="pill" onSelectAction={handleHeaderExport} />
            </>
          ) : null}

          <div className="header-glass-group">
            <button
              type="button"
              className="remote-icon-btn"
              aria-label={resolvedTheme === 'dark' ? t.switchToLight : t.switchToDark}
              title={resolvedTheme === 'dark' ? t.switchToLight : t.switchToDark}
              onClick={onToggleQuickTheme}
            >
              {resolvedTheme === 'dark' ? <IconSun size={16} /> : <IconMoon size={16} />}
            </button>

            {isMobile && hasActiveChat ? (
              <>
                <button
                  type="button"
                  className={`remote-icon-btn ${store.findInChatOpen ? 'active' : ''}`}
                  aria-label={t.findInChat}
                  aria-pressed={store.findInChatOpen}
                  title={t.findInChat}
                  onClick={() => store.setFindInChatOpen(!store.findInChatOpen)}
                >
                  <IconSearch size={16} />
                </button>
                <SessionExportMenu variant="icon" onSelectAction={handleHeaderExport} />
              </>
            ) : null}

            {showHeaderNewChat ? (
              <button
                type="button"
                className="remote-icon-btn"
                aria-label={t.newChat}
                title={t.newChat}
                onClick={() => {
                  onSwitchStage('local', { clearRemote: true });
                  store.openWelcome();
                }}
              >
                <IconPlus size={16} />
              </button>
            ) : null}

            <button
              type="button"
              className={`remote-icon-btn ${store.rightSidebarOpen ? 'active' : ''}`}
              {...intentPreloadHandlers(() => preloadAllContextPanels(isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile)))}
              aria-controls="osmat-context-sidebar"
              aria-expanded={store.rightSidebarOpen}
              aria-label={store.rightSidebarOpen ? t.closeAuxPanel : t.openAuxPanel}
              title={`${store.rightSidebarOpen ? t.closeAuxPanel : t.openAuxPanel} (Ctrl+I)`}
              onClick={() => store.setRightSidebarOpen(!store.rightSidebarOpen)}
            >
              <IconSidebarRight size={16} />
            </button>
          </div>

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
            onClick={() => {
              const targetSid = primaryNativeApproval.sessionId;
              const needsSwitch =
                primaryStage !== 'local' ||
                Boolean(remoteSession) ||
                (Boolean(targetSid) && targetSid !== store.activeSession?.sessionId);
              if (needsSwitch) {
                onSwitchStage('local', { clearRemote: true });
                if (targetSid) store.selectSession(targetSid);
              }
              const focusBanner = () => {
                const el = document.getElementById('osmat-approval-banner');
                if (el) {
                  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  el.focus();
                }
              };
              if (needsSwitch) {
                window.requestAnimationFrame(() => window.requestAnimationFrame(focusBanner));
              } else {
                focusBanner();
              }
            }}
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
            onClick={() => {
              onOpenRemoteSession(bannerRemoteApproval.runnerId, bannerRemoteApproval.hubSessionId);
              scheduleRemoteInterventionFocus('approval', approvalAttemptKey(bannerRemoteApproval.runnerId, bannerRemoteApproval));
            }}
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
            onClick={() => {
              onOpenRemoteSession(bannerRemoteQuestion.runnerId, bannerRemoteQuestion.hubSessionId);
              scheduleRemoteInterventionFocus('question', questionAttemptKey(bannerRemoteQuestion.runnerId, bannerRemoteQuestion));
            }}
          >
            {isEn ? 'Answer' : '前往回复'}
          </button>
        </div>
      ) : null}
    </>
  );
});

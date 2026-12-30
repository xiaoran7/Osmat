import { memo, useCallback, useEffect, useRef } from 'react';
import { useI18n } from '../i18n/messages';
import {
  getNativeApprovalsList,
  nativeApprovalKey,
  selectSessionNativeApproval,
  setReviewedNativeApprovalKey,
  useReviewedNativeApprovalKey,
} from '../state/nativeApprovalStore';
import { useSidebarStoreSlice } from '../state/sidebarStoreSlice';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { formatGatewayPhaseLabel, formatLocalizedConnectionLabel } from '../utils/copyLabels';
import { jumpToUrgentIntervention } from '../utils/interventionFocus';
import { handleDesktopDragMouseDown, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadSettingsPage } from '../utils/viewPreloader';
import { BrandLogo } from './BrandLogo';
import { IconClose, IconPlus, IconShieldKey, IconSidebarLeft, IconSliders } from './Icons';
import { SidebarResizer } from './SidebarResizer';
import { SidebarAgentHubPanel } from './SidebarAgentHubPanel';

export interface OsmatRemoteSidebarProps {
  store: OsmatProductStore;
  agentHub: AgentHubGlobalStore;
  primaryStage?: PrimaryStageId;
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onOpenAuthSettings?: () => void;
  onForkSession?: (sessionId: string) => void;
  isMobile: boolean;
}

const clampWidth = (width: number) => Math.max(248, Math.min(400, Math.round(width)));

export const OsmatRemoteSidebar = memo(function OsmatRemoteSidebar({
  store, agentHub, primaryStage = 'local', onSwitchStage, onOpenRemoteSession, onOpenAuthSettings, onForkSession, isMobile,
}: OsmatRemoteSidebarProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const sidebarRef = useRef<HTMLElement>(null);
  const wasMobileDrawerOpenRef = useRef(false);
  const mobileDrawerOpen = isMobile && store.drawerOpen;
  const hidden = isMobile ? !store.drawerOpen : store.sidebarCollapsed;
  const width = hidden ? 0 : clampWidth(store.sidebarWidth);

  useEffect(() => {
    if (mobileDrawerOpen) {
      wasMobileDrawerOpenRef.current = true;
      const aside = sidebarRef.current;
      if (!aside || typeof document === 'undefined') return;
      const active = document.activeElement;
      if (active && aside.contains(active)) return;
      const firstFocusable = aside.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      (firstFocusable ?? aside).focus({ preventScroll: true });
      return;
    }
    if (!wasMobileDrawerOpenRef.current) return;
    wasMobileDrawerOpenRef.current = false;
    if (!isMobile || store.settingsOpen || store.commandPaletteOpen || typeof document === 'undefined') return;
    const active = document.activeElement;
    if (active && active !== document.body && !sidebarRef.current?.contains(active)) return;
    const menuBtn = document.querySelector<HTMLElement>('.mobile-menu-btn');
    if (menuBtn && !menuBtn.hasAttribute('disabled') && !menuBtn.closest?.('[inert]')) {
      menuBtn.focus({ preventScroll: true });
    }
  }, [mobileDrawerOpen, isMobile, store.settingsOpen, store.commandPaletteOpen]);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const isConfiguredServerHub = store.connectionMode === 'server-hub' && Boolean(agentHub.configured && agentHub.gatewayPhase);
  const isGatewayLive = agentHub.gatewayPhase === 'live';
  const online = isPlatformGateway || isConfiguredServerHub
    ? isGatewayLive
    : (store.connectionMode !== 'browser-local' || store.magpieConnected);
  const connection = isPlatformGateway
    ? (isGatewayLive
      ? (agentHub.onlineRunners.length > 0
        ? (isEn ? `${agentHub.onlineRunners.length} online` : `${agentHub.onlineRunners.length} 台工作站在线`)
        : formatLocalizedConnectionLabel(store, locale, t))
      : formatGatewayPhaseLabel(agentHub.gatewayPhase, locale))
    : isConfiguredServerHub && !isGatewayLive
      ? formatGatewayPhaseLabel(agentHub.gatewayPhase, locale)
      : formatLocalizedConnectionLabel(store, locale, t);
  const approvals = getNativeApprovalsList(store);
  const reviewedApprovalKey = useReviewedNativeApprovalKey();
  const activeDisplayedApproval = selectSessionNativeApproval(
    approvals,
    store.activeSession?.sessionId,
    store.pendingApproval,
    reviewedApprovalKey,
  );
  const activeDisplayedApprovalKey = activeDisplayedApproval ? nativeApprovalKey(activeDisplayedApproval) : '';
  const sessionTitles = approvals.length > 0
    ? new Map((store.sessions ?? []).map((s) => [s.sessionId, s.title?.trim() ?? '']))
    : null;
  const distinctApprovalSessions = approvals.length > 1
    ? new Set(approvals.map((a) => a.sessionId).filter(Boolean)).size
    : approvals.length;
  const viewingRemoteOrOtherStage = primaryStage !== 'local' || Boolean(agentHub.activeTarget);
  const { productSlice, agentHubSlice } = useSidebarStoreSlice(store, agentHub);
  const navDepsRef = useRef({ store, agentHub, onSwitchStage, onOpenAuthSettings, onOpenRemoteSession, isMobile });
  navDepsRef.current = { store, agentHub, onSwitchStage, onOpenAuthSettings, onOpenRemoteSession, isMobile };

  const openRemote = useCallback((runnerId: string, hubSessionId: string) => {
    navDepsRef.current.onOpenRemoteSession?.(runnerId, hubSessionId);
  }, []);

  const openAuthSettings = useCallback(() => {
    navDepsRef.current.onOpenAuthSettings?.();
  }, []);

  const openLocal = useCallback((sessionId?: string) => {
    const { store: s, agentHub: ah, onSwitchStage: switchStage, isMobile: mobile } = navDepsRef.current;
    setReviewedNativeApprovalKey(null);
    if (switchStage) switchStage('local', { clearRemote: true });
    else ah.clearRemoteTarget();
    if (sessionId) s.selectSession(sessionId);
    else s.openWelcome();
    if (mobile) s.setDrawerOpen(false);
  }, []);

  const openLocalEntry = useCallback((sessionId: string, entryId?: string, query?: string) => {
    const { store: s, agentHub: ah, onSwitchStage: switchStage, isMobile: mobile } = navDepsRef.current;
    if (switchStage) switchStage('local', { clearRemote: true });
    else ah.clearRemoteTarget();
    if (s.jumpToSessionEntry) void s.jumpToSessionEntry(sessionId, entryId, query);
    else s.selectSession(sessionId);
    if (mobile) s.setDrawerOpen(false);
  }, []);

  return (
    <>
      {isMobile ? (
        <div className={`remote-drawer-backdrop ${store.drawerOpen ? 'open' : ''}`} aria-hidden="true"
          onClick={() => store.setDrawerOpen(false)} />
      ) : null}
      <aside ref={sidebarRef} id="osmat-remote-sidebar" aria-label={t.defaultChatGroup}
        tabIndex={isMobile ? -1 : undefined}
        className={`remote-sidebar${isMobile ? ` is-drawer${hidden ? '' : ' drawer-open'}` : hidden ? ' collapsed' : ''}`}
        aria-hidden={hidden || undefined} inert={hidden || undefined}
        style={isMobile ? undefined : { width }}>
        <div className="remote-sidebar-header" onMouseDown={isTauriDesktopHost() ? handleDesktopDragMouseDown : undefined}>
          <button type="button" className="remote-brand" onClick={() => openLocal()} title="Osmat">
            <BrandLogo size={26} variant="mark" /><strong>Osmat</strong>
          </button>
          <div className="remote-header-actions">
            <button type="button" className="remote-header-icon-btn" aria-label={isMobile ? t.closeMenu : t.collapseSidebar}
              title={isMobile ? t.closeMenu : `${t.collapseSidebar} (Ctrl+B)`}
              onClick={() => isMobile ? store.setDrawerOpen(false) : store.toggleSidebarCollapsed()}>
              {isMobile ? <IconClose size={16} /> : <IconSidebarLeft size={16} direction="collapse" />}
            </button>
          </div>
        </div>
        <div className="sidebar-quick-actions">
          <button type="button" className={`sidebar-new-chat-btn ${primaryStage === 'local' && !agentHub.activeTarget && !store.activeSession ? 'active' : ''}`}
            onClick={() => openLocal()}>
            <IconPlus size={16} /><span>{t.newChat}</span>
          </button>
        </div>
        {approvals.length > 0 ? (
          <section className="remote-attention-queue" aria-label={t.awaitingConfirm}>
            <div className="remote-attention-header">
              <span className="remote-attention-title"><IconShieldKey size={14} />{t.awaitingConfirm}</span>
              {approvals.length > 1 ? (
                <span className="remote-attention-count">{approvals.length}</span>
              ) : (
                <span className="pill pill-danger">{approvals[0]!.toolName}</span>
              )}
            </div>
            {approvals.map((approval) => {
              const approvalKey = nativeApprovalKey(approval);
              const rawSessionTitle = approval.sessionId ? (sessionTitles?.get(approval.sessionId) ?? '') : '';
              const sessionLabel = rawSessionTitle && rawSessionTitle !== approval.title
                ? rawSessionTitle
                : (distinctApprovalSessions > 1 && approval.sessionId ? approval.sessionId : '');
              const showReview = Boolean(
                approval.sessionId && (
                  viewingRemoteOrOtherStage
                  || approval.sessionId !== store.activeSession?.sessionId
                  || approvalKey !== activeDisplayedApprovalKey
                ),
              );
              return (
              <div
                key={approvalKey}
                className="remote-attention-item"
                aria-busy={Boolean(approval.submitting)}
              >
                <div className="remote-attention-item-head">
                  <div className="remote-attention-item-title">{approval.title}</div>
                  {approvals.length > 1 ? <span className="pill pill-danger">{approval.toolName}</span> : null}
                </div>
                {sessionLabel ? (
                  <div className="remote-attention-item-session" title={sessionLabel}>{sessionLabel}</div>
                ) : null}
                <div className="remote-attention-item-desc">{approval.detail}</div>
                {approval.failed ? (
                  <span className="ah-opt-failed" role="alert">
                    {isEn ? 'No confirmation. Check your connection and try again.' : '未收到确认，检查连接后可重试'}
                  </span>
                ) : null}
                <div className="remote-attention-actions">
                  {showReview ? (
                    <button
                      type="button"
                      className="remote-attention-decline"
                      onClick={() =>
                        jumpToUrgentIntervention(
                          { kind: 'native-approval', item: approval },
                          { openLocalSession: openLocal },
                        )
                      }
                    >
                      {isEn ? 'Review' : '查看审批'}
                    </button>
                  ) : null}
                  <button type="button" className="remote-attention-decline" disabled={!!approval.submitting}
                    onClick={() => void store.resolvePendingApproval(false, false, approvalKey)}>
                    {approval.submitting === 'decline' ? (isEn ? 'Declining…' : '拒绝中…') : t.decline}
                  </button>
                  <button type="button" className="remote-attention-approve" disabled={!!approval.submitting}
                    onClick={() => void store.resolvePendingApproval(true, false, approvalKey)}>
                    {approval.submitting === 'allow' || approval.submitting === 'session' ? (isEn ? 'Allowing…' : '允许中…') : t.allowExec}
                  </button>
                </div>
              </div>
              );
            })}
          </section>
        ) : null}
        <SidebarAgentHubPanel
          key={agentHub.endpointKey ?? 'none'}
          productSlice={productSlice}
          agentHubSlice={agentHubSlice}
          openContextSidebar={store.openContextSidebar}
          onSearch={store.setCommandPaletteOpen}
          isMobile={isMobile}
          hidden={hidden}
          onOpenLocalSession={openLocal}
          onOpenLocalSessionEntry={openLocalEntry}
          onOpenRemoteSession={onOpenRemoteSession ? openRemote : undefined}
          onOpenAuthSettings={onOpenAuthSettings ? openAuthSettings : undefined}
          onForkSession={onForkSession}
        />
        <div className="remote-sidebar-footer">
          <div className="sidebar-footer-row">
            <button type="button" className="sidebar-quiet-status"
              onClick={() => void ((isPlatformGateway || isConfiguredServerHub) ? agentHub.refreshSnapshot({ forceHello: true }) : store.refreshBootstrap())}
              title={connection}>
              <span className={`remote-status-dot ${online ? 'online' : ''}`} /><span>{connection}</span>
            </button>
            <button type="button" className="sidebar-settings-btn" aria-label={t.settings}
              {...intentPreloadHandlers(preloadSettingsPage)}
              onClick={() => { if (isMobile) store.setDrawerOpen(false); store.setSettingsOpen(true); }}>
              <IconSliders size={15} /><span>{t.settings}</span>
            </button>
          </div>
        </div>
        {!isMobile && !hidden && <SidebarResizer side="left" width={width} onResize={store.setSidebarWidth} />}
      </aside>
    </>
  );
});

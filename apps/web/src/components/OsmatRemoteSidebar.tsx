import { memo, useRef, type PointerEvent } from 'react';
import { useI18n } from '../i18n/messages';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { formatLocalizedConnectionLabel } from '../utils/copyLabels';
import { getActiveCssZoom, handleDesktopDragMouseDown, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadCommandPalette, preloadSettingsPage } from '../utils/viewPreloader';
import { BrandLogo } from './BrandLogo';
import { IconClose, IconPlus, IconSearch, IconShieldKey, IconSidebarLeft, IconSliders } from './Icons';
import { SidebarAgentHubPanel } from './SidebarAgentHubPanel';

export interface OsmatRemoteSidebarProps {
  store: OsmatProductStore;
  agentHub: AgentHubGlobalStore;
  primaryStage?: PrimaryStageId;
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  isMobile: boolean;
}

const clampWidth = (width: number) => Math.max(248, Math.min(400, Math.round(width)));

export const OsmatRemoteSidebar = memo(function OsmatRemoteSidebar({
  store, agentHub, primaryStage = 'local', onSwitchStage, onOpenRemoteSession, isMobile,
}: OsmatRemoteSidebarProps) {
  const { locale, t } = useI18n();
  const sidebar = useRef<HTMLElement | null>(null);
  const hidden = isMobile ? !store.drawerOpen : store.sidebarCollapsed;
  const width = hidden ? 0 : clampWidth(store.sidebarWidth);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const online = isPlatformGateway
    ? (agentHub.streamState === 'connected' || agentHub.onlineRunners.length > 0)
    : (store.connectionMode !== 'browser-local' || store.magpieConnected);
  const connection = isPlatformGateway
    ? (agentHub.onlineRunners.length > 0
      ? (locale === 'en' ? `${agentHub.onlineRunners.length} online` : `${agentHub.onlineRunners.length} 台工作站在线`)
      : formatLocalizedConnectionLabel(store, locale, t))
    : formatLocalizedConnectionLabel(store, locale, t);
  const approval = store.pendingApproval;
  const openLocal = (sessionId?: string) => {
    if (onSwitchStage) onSwitchStage('local', { clearRemote: true });
    else agentHub.clearRemoteTarget();
    if (sessionId) store.selectSession(sessionId);
    else store.openWelcome();
    if (isMobile) store.setDrawerOpen(false);
  };
  const resize = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !sidebar.current) return;
    const next = `${clampWidth(event.clientX / getActiveCssZoom())}px`;
    Object.assign(sidebar.current.style, { width: next, minWidth: next, maxWidth: next });
  };

  return (
    <>
      {isMobile ? (
        <div className={`remote-drawer-backdrop ${store.drawerOpen ? 'open' : ''}`} aria-hidden="true"
          onClick={() => store.setDrawerOpen(false)} />
      ) : null}
      <aside ref={sidebar} id="osmat-remote-sidebar" aria-label={t.defaultChatGroup}
        className={`remote-sidebar${isMobile ? ` is-drawer${hidden ? '' : ' drawer-open'}` : hidden ? ' collapsed' : ''}`}
        aria-hidden={hidden || undefined} inert={hidden || undefined}
        style={isMobile ? undefined : { width }}>
        <div className="remote-sidebar-header" onMouseDown={isTauriDesktopHost() ? handleDesktopDragMouseDown : undefined}>
          <button type="button" className="remote-brand" onClick={() => openLocal()} title="Osmat">
            <BrandLogo size={26} variant="mark" /><strong>Osmat</strong>
          </button>
          <div className="remote-header-actions">
            <button type="button" className="remote-header-icon-btn" aria-label={t.searchShortcut} title={t.searchShortcut}
              {...intentPreloadHandlers(preloadCommandPalette)}
              onClick={() => { if (isMobile) store.setDrawerOpen(false); store.setCommandPaletteOpen(true); }}>
              <IconSearch size={16} strokeWidth="1.8" />
            </button>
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
        {approval ? (
          <section className="remote-attention-queue" aria-label={t.awaitingConfirm}>
            <div className="remote-attention-header">
              <span className="remote-attention-title"><IconShieldKey size={14} />{t.awaitingConfirm}</span>
              <span className="pill pill-danger">{approval.toolName}</span>
            </div>
            <div className="remote-attention-item">
              <div className="remote-attention-item-title">{approval.title}</div>
              <div className="remote-attention-item-desc">{approval.detail}</div>
              <div className="remote-attention-actions">
                {approval.sessionId && approval.sessionId !== store.activeSession?.sessionId ? (
                  <button type="button" className="remote-attention-decline"
                    onClick={() => openLocal(approval.sessionId)}>{locale === 'en' ? 'Review' : '查看审批'}</button>
                ) : null}
                <button type="button" className="remote-attention-decline" disabled={!!approval.submitting}
                  onClick={() => void store.resolvePendingApproval(false)}>{t.decline}</button>
                <button type="button" className="remote-attention-approve" disabled={!!approval.submitting}
                  onClick={() => void store.resolvePendingApproval(true)}>{t.allowExec}</button>
              </div>
            </div>
          </section>
        ) : null}
        <SidebarAgentHubPanel store={store} agentHub={agentHub} isMobile={isMobile}
          onOpenLocalSession={openLocal} onOpenRemoteSession={onOpenRemoteSession} />
        <div className="remote-sidebar-footer">
          <div className="sidebar-footer-row">
            <button type="button" className="sidebar-quiet-status"
              onClick={() => void (isPlatformGateway ? agentHub.refreshSnapshot({ forceHello: true }) : store.refreshBootstrap())}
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
      </aside>
      {!isMobile && !hidden ? (
        <div role="separator" tabIndex={0} aria-orientation="vertical"
          aria-label={locale === 'en' ? 'Resize sidebar' : '调整侧栏宽度'} aria-valuemin={248} aria-valuemax={400}
          aria-valuenow={store.sidebarWidth} className="remote-sidebar-resizer"
          title={locale === 'en' ? 'Drag to resize, double-click to reset' : '拖动调整宽度，双击恢复默认宽度'}
          onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerMove={resize}
          onPointerUp={event => store.setSidebarWidth(clampWidth(event.clientX / getActiveCssZoom()))}
          onPointerCancel={() => { if (sidebar.current) Object.assign(sidebar.current.style, { width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px` }); }}
          onDoubleClick={() => store.setSidebarWidth(280)}
          onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
            event.preventDefault();
            store.setSidebarWidth(clampWidth(width + (event.key === 'ArrowLeft' ? -16 : 16)));
          }} />
      ) : null}
    </>
  );
});

/**
 * Osmat v2.4.0 — Clean Left Conversation Sidebar (`OsmatRemoteSidebar.tsx`).
 * Bilingual (`zh` / `en`) + Acrylic-aware progressive layout.
 * Author: Tanner
 */
import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react';
import type { PersistentChatSession } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore, SessionFilterKind } from '../types/product';
import type { PrimaryStageId, SidebarTabId } from '../utils/experienceContinuity';
import { formatLocalizedConnectionLabel } from '../utils/copyLabels';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { getActiveCssZoom, handleDesktopDragMouseDown, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadCommandPalette, preloadSettingsPage } from '../utils/viewPreloader';
import { BrandLogo } from './BrandLogo';
import {
  IconChat, IconCheck, IconCheckSquare, IconChevronRight, IconClose, IconDownload, IconFolder, IconMonitor, IconPlus, IconSearch,
  IconShieldKey, IconSidebarLeft, IconSliders,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';
import { SidebarAgentHubPanel } from './SidebarAgentHubPanel';

export interface OsmatRemoteSidebarProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  dovetPlugin?: DovetPluginStore;
  primaryStage?: PrimaryStageId;
  sidebarTab?: SidebarTabId;
  onSidebarTabChange?: (next: SidebarTabId) => void;
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  isMobile: boolean;
}

function isImeComposing(evt: ReactKeyboardEvent, lastCompEnd: number | null): boolean {
  const native = evt.nativeEvent as KeyboardEvent & { keyCode?: number };
  return (
    native.isComposing ||
    native.keyCode === 229 ||
    (lastCompEnd !== null && Math.abs(evt.timeStamp - lastCompEnd) < 50)
  );
}

export const OsmatRemoteSidebar = memo(function OsmatRemoteSidebar({
  store,
  agentHub,
  dovetPlugin: _dovetPlugin,
  primaryStage = 'local',
  sidebarTab: sidebarTabProp,
  onSidebarTabChange,
  onSwitchStage,
  onOpenRemoteSession,
  isMobile,
}: OsmatRemoteSidebarProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [internalSidebarTab, setInternalSidebarTab] = useState<SidebarTabId>('osmat');
  const activeSidebarTab: SidebarTabId = sidebarTabProp ?? internalSidebarTab;
  const selectSidebarTab = useCallback(
    (next: SidebarTabId) => {
      triggerTactileFeedback('tick');
      if (onSidebarTabChange) onSidebarTabChange(next);
      else setInternalSidebarTab(next);
    },
    [onSidebarTabChange],
  );
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [localBatchMode, setLocalBatchMode] = useState<boolean>(false);
  const [localBatchIds, setLocalBatchIds] = useState<ReadonlySet<string>>(() => new Set());
  const lastCompEndRef = useRef<number | null>(null);
  const cancellingRenameRef = useRef<boolean>(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const filterOptions: ReadonlyArray<{ id: SessionFilterKind; label: string }> = useMemo(
    () => [
      { id: 'all', label: t.filterAll },
      { id: 'pinned', label: t.filterPinned },
      { id: 'archived', label: t.filterArchived },
    ],
    [t.filterAll, t.filterArchived, t.filterPinned],
  );

  const localizedConnectionLabel = useMemo(
    () => formatLocalizedConnectionLabel(store, locale, t),
    [locale, store.androidStatus, store.connectionLabel, store.connectionMode, store.gatewayBaseUrl, t],
  );

  const filteredSessions = useMemo(() => {
    const q = store.sessionSearchQuery.trim().toLowerCase();
    return store.sessions.filter((s) => {
      if (store.sessionFilter === 'archived' && !s.archived) return false;
      if (store.sessionFilter !== 'archived' && s.archived) return false;
      if (store.sessionFilter === 'pinned' && !s.pinned) return false;
      if (!q) return true;
      return `${s.title} ${s.workspaceLabel} ${s.agentId ?? ''}`.toLowerCase().includes(q);
    });
  }, [store.sessions, store.sessionFilter, store.sessionSearchQuery]);

  const pinnedSessions = useMemo(
    () => (store.sessionFilter === 'archived' ? [] : filteredSessions.filter((s) => s.pinned)),
    [filteredSessions, store.sessionFilter],
  );

  const workspaceGroups = useMemo(() => {
    const regular = store.sessionFilter === 'archived' ? filteredSessions : filteredSessions.filter((s) => !s.pinned);
    const map = new Map<string, PersistentChatSession[]>();
    for (const sess of regular) {
      const rawLabel = (sess.workspaceLabel ?? '').trim();
      const key = rawLabel && rawLabel !== '.' ? rawLabel : t.defaultChatGroup;
      const arr = map.get(key) ?? [];
      arr.push(sess);
      map.set(key, arr);
    }
    return Array.from(map.entries()).map(([label, items]) => ({ label, items }));
  }, [filteredSessions, store.sessionFilter, t.defaultChatGroup]);

  useEffect(() => {
    if (!openMenuId) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuWrapRef.current && e.target instanceof Node && menuWrapRef.current.contains(e.target)) return;
      setOpenMenuId(null);
    };
    const unregisterBack = registerOverlayBackHandler(() => setOpenMenuId(null));
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      unregisterBack();
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [openMenuId]);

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
      const startWidth = store.sidebarWidth;
      let latestWidth = startWidth;
      let rafId: number | null = null;
      const onMove = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        latestWidth = Math.min(400, Math.max(248, Math.round(ev.clientX / getActiveCssZoom())));
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          const el = asideRef.current;
          if (el) {
            const px = `${latestWidth}px`;
            el.style.width = px;
            el.style.minWidth = px;
            el.style.maxWidth = px;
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
        store.setSidebarWidth(latestWidth);
      };
      const onCancel = (ev: globalThis.PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        cleanup();
        const el = asideRef.current;
        if (el) {
          const px = `${startWidth}px`;
          el.style.width = px;
          el.style.minWidth = px;
          el.style.maxWidth = px;
        }
      };
      resizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [store.sidebarWidth, store.setSidebarWidth],
  );

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      store.setSidebarWidth(Math.max(248, store.sidebarWidth - 16));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      store.setSidebarWidth(Math.min(400, store.sidebarWidth + 16));
    }
  };

  const commitRename = (sessionId: string) => {
    if (cancellingRenameRef.current) {
      cancellingRenameRef.current = false;
      setRenamingId(null);
      return;
    }
    const clean = renameDraft.trim();
    setRenamingId(null);
    if (clean) void store.renameSession(sessionId, clean);
  };

  const renderSessionRow = (sess: PersistentChatSession) => {
    const selected = !localBatchMode && !agentHub?.activeTarget && sess.sessionId === store.activeSessionId;
    const isChecked = localBatchMode && localBatchIds.has(sess.sessionId);
    const isRenaming = !localBatchMode && renamingId === sess.sessionId;
    const menuOpen = !localBatchMode && openMenuId === sess.sessionId;
    const externalAgent = sess.agentId && sess.agentId !== 'osmat' ? sess.agentId : '';

    return (
      <div
        key={sess.sessionId}
        ref={menuOpen ? menuWrapRef : undefined}
        className={`session-row ${selected ? 'selected' : ''}${isChecked ? ' is-batch-checked' : ''}`}
      >
        {isRenaming ? (
          <input
            type="text"
            className="inline-rename-input"
            aria-label={t.rename}
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (!isImeComposing(e, lastCompEndRef.current)) commitRename(sess.sessionId);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancellingRenameRef.current = true;
                setRenamingId(null);
              }
            }}
            onBlur={() => commitRename(sess.sessionId)}
          />
        ) : (
          <button
            type="button"
            className="remote-session-main"
            aria-pressed={localBatchMode ? isChecked : undefined}
            onClick={() => {
              if (localBatchMode) {
                triggerTactileFeedback('tick');
                setLocalBatchIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(sess.sessionId)) next.delete(sess.sessionId);
                  else next.add(sess.sessionId);
                  return next;
                });
                return;
              }
              if (onSwitchStage) onSwitchStage('local', { clearRemote: true });
              else agentHub?.clearRemoteTarget();
              store.selectSession(sess.sessionId);
              if (isMobile) store.setDrawerOpen(false);
            }}
          >
            {localBatchMode ? (
              <span className="local-batch-row-inner">
                <span className={`ah-tree-check${isChecked ? ' is-checked' : ''}`} aria-hidden="true">
                  {isChecked ? <IconCheck size={11} /> : null}
                </span>
                <span className="remote-session-title">{sess.title}</span>
              </span>
            ) : (
              <span className="remote-session-title">{sess.title}</span>
            )}
            {!localBatchMode && (sess.pinned || externalAgent) ? (
              <span className="remote-session-meta">
                {sess.pinned ? <span className="remote-session-badge">{t.filterPinned}</span> : null}
                {externalAgent ? <span className="remote-session-pill-tag">{externalAgent}</span> : null}
              </span>
            ) : null}
          </button>
        )}

        {!isRenaming && !localBatchMode ? (
          <button
            type="button"
            className="session-more-btn"
            data-open={menuOpen ? 'true' : 'false'}
            aria-label={`${sess.title}`}
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              setOpenMenuId((prev) => (prev === sess.sessionId ? null : sess.sessionId));
            }}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" />
            </svg>
          </button>
        ) : null}

        {menuOpen ? (
          <div className="session-menu-popover" role="menu">
            <button type="button" role="menuitem" className="session-menu-item" onClick={() => { cancellingRenameRef.current = false; setOpenMenuId(null); setRenamingId(sess.sessionId); setRenameDraft(sess.title); }}>
              <span>{t.rename}</span>
            </button>
            <button type="button" role="menuitem" className="session-menu-item" onClick={() => { setOpenMenuId(null); void store.togglePinSession(sess.sessionId); }}>
              <span>{sess.pinned ? t.unpinChat : t.pinChat}</span>
            </button>
            <button type="button" role="menuitem" className="session-menu-item" onClick={() => { setOpenMenuId(null); void store.exportSessionMarkdown(sess.sessionId); }}>
              <IconDownload size={14} /><span>{t.exportMd}</span>
            </button>
            <button type="button" role="menuitem" className="session-menu-item" onClick={() => { setOpenMenuId(null); void store.archiveSession(sess.sessionId, !sess.archived); }}>
              <span>{sess.archived ? t.unarchiveChat : t.archiveChat}</span>
            </button>
            <button type="button" role="menuitem" className="session-menu-item danger" onClick={() => { setOpenMenuId(null); void store.deleteSession(sess.sessionId); }}>
              <span>{t.deleteChat}</span>
            </button>
          </div>
        ) : null}
      </div>
    );
  };

  const hiddenFromA11y = (isMobile && !store.drawerOpen) || (!isMobile && store.sidebarCollapsed);
  const inertSidebar = hiddenFromA11y;
  const sidebarClass = isMobile
    ? `remote-sidebar ${store.drawerOpen ? 'drawer-open' : ''}`
    : `remote-sidebar ${store.sidebarCollapsed ? 'collapsed' : ''}`;
  const desktopSize = store.sidebarCollapsed ? '0px' : `${Math.max(248, store.sidebarWidth)}px`;
  const isOnline = store.connectionMode !== 'browser-local' || store.magpieConnected;
  const inTauriHost = isTauriDesktopHost();
  const inAgentHubSidebar = Boolean(agentHub) && activeSidebarTab === 'agenthub';
  const onlineCount = agentHub?.onlineRunners.length ?? 0;
  const remotePendingCount = (agentHub?.allPendingApprovals.length ?? 0) + (agentHub?.allPendingQuestions.length ?? 0);

  return (
    <>
      {isMobile ? (
        <div
          className={`remote-drawer-backdrop ${store.drawerOpen ? 'open' : ''}`}
          aria-hidden="true"
          onClick={() => store.setDrawerOpen(false)}
        />
      ) : null}
      <aside
        ref={asideRef}
        id="osmat-remote-sidebar"
        className={sidebarClass}
        aria-label={t.defaultChatGroup}
        aria-hidden={hiddenFromA11y ? true : undefined}
        style={isMobile ? undefined : { width: desktopSize, minWidth: desktopSize, maxWidth: desktopSize }}
        inert={inertSidebar || undefined}
      >
        <div
          className="remote-sidebar-header"
          onMouseDown={inTauriHost ? handleDesktopDragMouseDown : undefined}
        >
          <button
            type="button"
            className="remote-brand"
            onClick={() => {
              if (onSwitchStage) onSwitchStage('local', { clearRemote: true });
              else agentHub?.clearRemoteTarget();
              store.openWelcome();
              if (isMobile) store.setDrawerOpen(false);
            }}
            title="Osmat"
          >
            <BrandLogo size={26} variant="mark" />
            <strong>Osmat</strong>
          </button>

          <div className="remote-header-actions">
            <button
              type="button"
              className="remote-header-icon-btn"
              aria-label={t.searchShortcut}
              title={t.searchShortcut}
              {...intentPreloadHandlers(preloadCommandPalette)}
              onClick={() => { if (isMobile) store.setDrawerOpen(false); store.setCommandPaletteOpen(true); }}
            >
              <IconSearch size={16} strokeWidth="1.8" />
            </button>

            <button
              type="button"
              className="remote-header-icon-btn"
              aria-label={isMobile ? t.closeMenu : t.collapseSidebar}
              title={isMobile ? t.closeMenu : `${t.collapseSidebar} (Ctrl+B)`}
              onClick={() => (isMobile ? store.setDrawerOpen(false) : store.toggleSidebarCollapsed())}
            >
              {isMobile ? (
                <IconClose size={16} />
              ) : (
                <IconSidebarLeft size={16} direction="collapse" />
              )}
            </button>
          </div>
        </div>

        {/* Unified New Chat entry: handles both Local Osmat and AgentHub workstation targets */}
        <div className="sidebar-quick-actions">
          <button
            type="button"
            className={`sidebar-new-chat-btn ${primaryStage === 'local' && !agentHub?.activeTarget && store.activeSession === null ? 'active' : ''}`}
            onClick={() => {
              triggerTactileFeedback('tick');
              if (onSwitchStage) onSwitchStage('local', { clearRemote: true });
              else agentHub?.clearRemoteTarget();
              store.openWelcome();
              if (isMobile) store.setDrawerOpen(false);
            }}
          >
            <IconPlus size={16} />
            <span>{t.newChat}</span>
          </button>
        </div>

        {/* Sidebar-only Mode Switcher (`Osmat | AgentHub`): never alters the active main stage */}
        <div
          className="stage-switcher is-sidebar-switcher"
          role="tablist"
          aria-label={isEn ? 'Sidebar list switcher' : '侧边栏列表切换'}
        >
          <button
            type="button"
            role="tab"
            className={`stage-switch-btn${!inAgentHubSidebar ? ' active' : ''}`}
            aria-selected={!inAgentHubSidebar}
            title={isEn ? 'Osmat local sessions (Alt+1)' : 'Osmat 本机会话列表 (Alt+1)'}
            onClick={() => selectSidebarTab('osmat')}
          >
            <IconChat size={14} className="optical-icon" />
            <span>Osmat</span>
          </button>
          <button
            type="button"
            role="tab"
            className={`stage-switch-btn${inAgentHubSidebar ? ' active' : ''}`}
            aria-selected={inAgentHubSidebar}
            title={isEn ? 'AgentHub workstation sessions (Alt+2)' : 'AgentHub 工作站会话列表 (Alt+2)'}
            onClick={() => selectSidebarTab('agenthub')}
          >
            <IconMonitor size={14} className="optical-icon" />
            <span>AgentHub</span>
            {remotePendingCount > 0 ? (
              <span className="stage-switch-badge is-urgent tabular" aria-label={`${remotePendingCount} 待审批`}>
                {remotePendingCount}
              </span>
            ) : onlineCount > 0 ? (
              <span className="stage-switch-badge is-online tabular" title={`${onlineCount} 台工作站在线`}>
                <span className="stage-live-dot" aria-hidden="true" />
                {onlineCount}
              </span>
            ) : null}
          </button>
        </div>

        {inAgentHubSidebar && agentHub ? (
          <SidebarAgentHubPanel
            store={store}
            agentHub={agentHub}
            isMobile={isMobile}
            onOpenRemoteSession={onOpenRemoteSession}
          />
        ) : (
          <>

            {store.pendingApproval !== null ? (
              <section className="remote-attention-queue" aria-label={t.awaitingConfirm}>
                <div className="remote-attention-header">
                  <span className="remote-attention-title"><IconShieldKey size={14} /><span>{t.awaitingConfirm}</span></span>
                  <span className="pill pill-danger">{store.pendingApproval.toolName}</span>
                </div>
                <div className="remote-attention-item">
                  <div className="remote-attention-item-title">{store.pendingApproval.title}</div>
                  <div className="remote-attention-item-desc">{store.pendingApproval.detail}</div>
                  <div className="remote-attention-actions">
                    <button type="button" className="remote-attention-decline" disabled={!!store.pendingApproval.submitting} onClick={() => void store.resolvePendingApproval(false)}>{t.decline}</button>
                    <button type="button" className="remote-attention-approve" disabled={!!store.pendingApproval.submitting} onClick={() => void store.resolvePendingApproval(true)}>{t.allowExec}</button>
                  </div>
                </div>
              </section>
            ) : null}

            {store.sessions.length > 0 ? (
              <div className="sidebar-filter-stack">
                <div className="sidebar-filter-row">
                  <div className="sidebar-filter-pills" role="group" aria-label={t.defaultChatGroup}>
                    {filterOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`sidebar-filter-pill ${store.sessionFilter === opt.id ? 'active' : ''}`}
                        onClick={() => {
                          store.setSessionFilter(opt.id);
                          setLocalBatchIds(new Set());
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={`ah-sb-batch-toggle${localBatchMode ? ' active' : ''}`}
                    disabled={filteredSessions.length === 0 && !localBatchMode}
                    title={isEn ? 'Batch archive sessions' : '批量归档会话'}
                    onClick={() => {
                      setLocalBatchMode((p) => !p);
                      setLocalBatchIds(new Set());
                    }}
                  >
                    <IconCheckSquare size={12} />
                    <span>{localBatchMode ? (isEn ? 'Done' : '完成') : (isEn ? 'Batch' : '批量')}</span>
                  </button>
                </div>
                {localBatchMode ? (
                  <div className="ah-sb-batch-bar">
                    <button
                      type="button"
                      className="ah-sb-batch-link"
                      disabled={filteredSessions.length === 0}
                      onClick={() => {
                        if (filteredSessions.length > 0 && localBatchIds.size === filteredSessions.length) {
                          setLocalBatchIds(new Set());
                        } else {
                          setLocalBatchIds(new Set(filteredSessions.map((s) => s.sessionId)));
                        }
                      }}
                    >
                      {filteredSessions.length > 0 && localBatchIds.size === filteredSessions.length
                        ? (isEn ? 'Clear' : '取消全选')
                        : (isEn ? `Select all (${filteredSessions.length})` : `全选 (${filteredSessions.length})`)}
                    </button>
                    <button
                      type="button"
                      className="ah-sb-batch-apply"
                      disabled={localBatchIds.size === 0}
                      onClick={async () => {
                        const validIds = new Set(filteredSessions.map((s) => s.sessionId));
                        const targetArchived = store.sessionFilter !== 'archived';
                        const ids = Array.from(localBatchIds).filter((id) => validIds.has(id));
                        setLocalBatchIds(new Set());
                        setLocalBatchMode(false);
                        if (ids.length === 0) return;
                        for (const id of ids) {
                          await store.archiveSession(id, targetArchived);
                        }
                        store.pushToast(
                          targetArchived
                            ? (isEn ? `Archived ${ids.length} session(s)` : `已批量归档 ${ids.length} 个会话`)
                            : (isEn ? `Restored ${ids.length} session(s)` : `已批量恢复 ${ids.length} 个会话`),
                        );
                      }}
                    >
                      {store.sessionFilter === 'archived'
                        ? (isEn ? `Restore (${localBatchIds.size})` : `恢复已选 (${localBatchIds.size})`)
                        : (isEn ? `Archive (${localBatchIds.size})` : `归档已选 (${localBatchIds.size})`)}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <nav className="remote-session-tree" aria-label={t.defaultChatGroup}>
              {store.sessions.length === 0 ? (
                <div className="remote-workspace-empty-hint" style={{ padding: '14px 10px', lineHeight: 1.6 }}>
                  {t.emptySessions}
                </div>
              ) : filteredSessions.length === 0 ? (
                <div className="remote-workspace-empty-hint" style={{ padding: '14px 10px' }}>
                  {t.noFilteredSessions}
                </div>
              ) : (
                <>
                  {pinnedSessions.length > 0 ? (
                    <div className="remote-workspace-group">
                      <div className="sidebar-section-heading">{t.pinnedGroup}</div>
                      {pinnedSessions.map(renderSessionRow)}
                    </div>
                  ) : null}

                  {workspaceGroups.map((group) => {
                    const isCollapsed = Boolean(collapsedGroups[group.label]);
                    const showFolderHeader = workspaceGroups.length > 1 || group.label !== t.defaultChatGroup;
                    return (
                      <div key={group.label} className="remote-workspace-group">
                        {showFolderHeader ? (
                          <button
                            type="button"
                            className="sidebar-folder-header"
                            aria-expanded={!isCollapsed}
                            onClick={() =>
                              setCollapsedGroups((prev) => ({ ...prev, [group.label]: !prev[group.label] }))
                            }
                          >
                            <span className="sidebar-folder-left">
                              <IconFolder size={14} strokeWidth="1.8" />
                              <span>{group.label}</span>
                            </span>
                            <span className="sidebar-folder-right">
                              <small className="tabular">{group.items.length}</small>
                              <span style={{ display: 'inline-flex', transform: isCollapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.16s ease' }}>
                                <IconChevronRight size={13} />
                              </span>
                            </span>
                          </button>
                        ) : null}
                        {!isCollapsed ? group.items.map(renderSessionRow) : null}
                      </div>
                    );
                  })}
                </>
              )}
            </nav>
          </>
        )}

        <div className="remote-sidebar-footer">
          <div className="sidebar-footer-row">
            <button
              type="button"
              className="sidebar-quiet-status"
              onClick={() => void store.refreshBootstrap()}
              title={localizedConnectionLabel}
            >
              <span className={`remote-status-dot ${isOnline ? 'online' : ''}`} />
              <span>{localizedConnectionLabel}</span>
            </button>

            <button
              type="button"
              className="sidebar-settings-btn"
              aria-label={t.settings}
              {...intentPreloadHandlers(preloadSettingsPage)}
              onClick={() => { if (isMobile) store.setDrawerOpen(false); store.setSettingsOpen(true); }}
            >
              <IconSliders size={15} />
              <span>{t.settings}</span>
            </button>
          </div>
        </div>
      </aside>

      {!isMobile && !store.sidebarCollapsed ? (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuemin={248}
          aria-valuemax={400}
          aria-valuenow={store.sidebarWidth}
          className="remote-sidebar-resizer"
          title="拖动调整宽度，双击恢复默认 280px"
          onPointerDown={handleResizerPointerDown}
          onDoubleClick={() => store.setSidebarWidth(280)}
          onKeyDown={handleResizerKeyDown}
        />
      ) : null}
    </>
  );
});

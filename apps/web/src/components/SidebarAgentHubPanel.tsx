import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import {
  buildAgentHubSidebarModel,
  type AgentHubSidebarItem,
} from '../lib/agenthubSessionTree';
import { formatAgentHubBannerError } from '../lib/agenthubWorkspaceFormat';
import { combineConversations, filterConversations, LOCAL_DEVICE, resolveDeviceFilter, type Conversation } from '../lib/conversationList';
import { LocalSessionActions, SessionRenameInput } from './LocalSessionActions';
import { syncMirroredArchives, useArchivedRemoteSessions } from '../state/archivedSessionsStore';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { preloadAgentHubMain } from '../utils/viewPreloader';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import {
  IconArchive,
  IconCheck,
  IconCheckSquare,
  IconClose,
  IconMonitor,
  IconRestore,
  IconSearch,
  IconShieldKey,
} from './Icons';

const PAGE_SIZE = 24;
const EXPAND_ALL_AFTER_CLICKS = 2;

export function shouldOfferExpandAllOnly(expandClicks: number, remaining: number, pageSize = PAGE_SIZE): boolean {
  return remaining > 0 && (expandClicks >= EXPAND_ALL_AFTER_CLICKS || remaining <= pageSize);
}

export interface SidebarAgentHubPanelProps {
  store: OsmatProductStore;
  agentHub: AgentHubGlobalStore;
  isMobile?: boolean;
  onOpenLocalSession?: (sessionId: string) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}

export const SidebarAgentHubPanel = memo(function SidebarAgentHubPanel({
  store,
  agentHub,
  isMobile = false,
  onOpenLocalSession,
  onOpenRemoteSession,
}: SidebarAgentHubPanelProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [selectedRunnerId, setSelectedRunnerId] = useState('all');
  const [selectedAgentId, setSelectedAgentId] = useState<string>('all');
  const searchQuery = store.sessionSearchQuery ?? '';
  const setSearchQuery = store.setSessionSearchQuery;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const resetPagination = () => {
    setVisibleCount(PAGE_SIZE);
    setExpandClicks(0);
  };
  const showArchived = store.sessionFilter === 'archived';
  const showPinned = store.sessionFilter === 'pinned';
  const [batchMode, setBatchMode] = useState<boolean>(false);
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());

  const archiveStore = useArchivedRemoteSessions();

  const sortedRunners = useMemo(
    () =>
      [...agentHub.runners].sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return (a.deviceName || a.id).localeCompare(b.deviceName || b.id);
      }),
    [agentHub.runners],
  );

  const remote = useMemo(
    () =>
      buildAgentHubSidebarModel({
        runners: sortedRunners,
        sessions: agentHub.sessions,
        selectedRunnerId: 'all',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession: agentHub.pendingCountForSession,
        activeTarget: agentHub.activeTarget,
        isEn,
      }),
    [agentHub.activeTarget, agentHub.pendingCountForSession, agentHub.sessions, isEn, sortedRunners],
  );
  const localRunner = sortedRunners.find(runner => runner.localDirect);
  const lastLocalRunnerIdRef = useRef<string | undefined>(undefined);
  if (localRunner?.id) lastLocalRunnerIdRef.current = localRunner.id;
  const conversations = useMemo(() => combineConversations(store.sessions ?? [], remote.items, localRunner,
    store.streamingRun?.sessionId, store.pendingApproval?.sessionId, isEn),
  [store.sessions, remote.items, localRunner, store.streamingRun?.sessionId, store.pendingApproval?.sessionId, isEn]);
  useEffect(() => {
    if (store.sessionsUnavailable !== false) return;
    syncMirroredArchives(conversations, archiveStore.archivedKeys, store.archiveSession);
  }, [conversations, archiveStore.archivedKeys, store.archiveSession, store.sessionsUnavailable]);
  const hasSeparateLocal = !localRunner && Boolean(store.sessions?.length);
  const deviceCount = sortedRunners.length + Number(hasSeparateLocal);
  const device = resolveDeviceFilter({
    selectedRunnerId,
    runners: sortedRunners,
    hasSeparateLocal,
    lastLocalRunnerId: lastLocalRunnerIdRef.current,
  });
  useEffect(() => {
    if (selectedRunnerId === LOCAL_DEVICE && localRunner?.id) {
      setSelectedRunnerId(localRunner.id);
    }
  }, [localRunner?.id, selectedRunnerId]);
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const warmTimerRef = useRef<number | null>(null);
  useEffect(() => () => { if (warmTimerRef.current !== null) window.clearTimeout(warmTimerRef.current); }, []);
  const cancelWarm = useCallback(() => {
    if (warmTimerRef.current !== null) { window.clearTimeout(warmTimerRef.current); warmTimerRef.current = null; }
  }, []);
  const scheduleWarm = useCallback((item: Conversation, immediate = false) => {
    if (item.kind === 'local' || !item.canOpen) return;
    const run = () => {
      void preloadAgentHubMain().catch(() => {});
      if (item.hubSessionId) agentHub.warmRemoteSession?.(item.runnerId, item.hubSessionId);
    };
    cancelWarm();
    if (immediate) run();
    else warmTimerRef.current = window.setTimeout(run, 70);
  }, [agentHub, cancelWarm]);
  const model = useMemo(() => filterConversations(conversations, device, selectedAgentId, deferredSearchQuery, isEn),
    [conversations, device, selectedAgentId, deferredSearchQuery, isEn]);
  const { activeItemsList, archivedItemsList, pinnedItems } = useMemo(() => {
    const active: Conversation[] = [];
    const archived: Conversation[] = [];
    for (const item of model.items) {
      if (item.kind === 'local' ? item.session.archived : archiveStore.isArchived(item)) archived.push(item);
      else active.push(item);
    }
    return { activeItemsList: active, archivedItemsList: archived, pinnedItems: active.filter(item => item.kind === 'local' && item.session.pinned) };
  }, [archiveStore, model.items]);

  const displayedPool = showArchived ? archivedItemsList : showPinned ? pinnedItems : activeItemsList;

  const deviceOptions = useMemo<CdsSelectOption[]>(() => {
    const opts: CdsSelectOption[] = [];
    if (deviceCount > 1 || device !== 'all') {
      const anyOnline = agentHub.onlineRunners.length > 0;
      opts.push({
        value: 'all',
        label: isEn ? 'All devices' : '全部设备',
        badge: `${agentHub.onlineRunners.length}/${sortedRunners.length}`,
        icon: <span className={`remote-status-dot ${anyOnline ? 'online' : ''}`} />,
      });
    }
    if (hasSeparateLocal) opts.push({ value: LOCAL_DEVICE, label: isEn ? 'This device' : '本机', icon: <IconMonitor size={14} /> });
    for (const r of sortedRunners) {
      const name = r.deviceName || r.id;
      const stateLabel = r.online ? (isEn ? 'Online' : '在线') : (isEn ? 'Offline' : '离线');
      opts.push({
        value: r.id,
        label: name,
        badge: stateLabel,
        icon: <span className={`remote-status-dot ${r.online ? 'online' : ''}`} />,
      });
    }
    if (device !== 'all' && !opts.some(opt => opt.value === device)) {
      opts.push({
        value: device,
        label: device === LOCAL_DEVICE ? (isEn ? 'This device' : '本机') : device,
        badge: device === LOCAL_DEVICE ? undefined : (isEn ? 'Offline' : '离线'),
        icon: device === LOCAL_DEVICE ? <IconMonitor size={14} /> : <span className="remote-status-dot" />,
      });
    }
    return opts;
  }, [agentHub.onlineRunners.length, device, isEn, sortedRunners, hasSeparateLocal, deviceCount]);

  const agentSelectOptions = useMemo<CdsSelectOption[]>(
    () =>
      model.agentOptions.map((opt) => ({
        value: opt.id,
        label: opt.label,
        badge: String(opt.count),
        icon: opt.id === 'all' ? undefined : <AgentHubBrandIcon agent={opt.id} size={14} />,
      })),
    [model.agentOptions],
  );

  const bannerError = useMemo(
    () => (agentHub.error ? formatAgentHubBannerError(agentHub.error, isEn) : null),
    [agentHub.error, isEn],
  );

  const toggleBatchKey = (key: string) => {
    setBatchSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleOpenItem = async (item: Conversation) => {
    if (batchMode) {
      triggerTactileFeedback('tick');
      toggleBatchKey(item.key);
      return;
    }
    if (!item.canOpen) return;
    triggerTactileFeedback('tick');
    if (item.kind === 'local') {
      if (onOpenLocalSession) onOpenLocalSession(item.session.sessionId);
      else store.selectSession(item.session.sessionId);
      return;
    }
    if (item.kind === 'bound' && item.hubSessionId) {
      if (onOpenRemoteSession) onOpenRemoteSession(item.runnerId, item.hubSessionId);
      else agentHub.selectRemoteSession(item.runnerId, item.hubSessionId);
      if (isMobile) store.setDrawerOpen(false);
      return;
    }
    if (item.kind === 'candidate' && item.candidate) {
      const runner = agentHub.runners.find((r) => r.id === item.runnerId);
      if (!runner) return;
      if (isMobile) store.setDrawerOpen(false);
      await agentHub.resumeCandidate(runner, item.candidate, {
        onOptimisticOpen: (rid, hid) => {
          if (onOpenRemoteSession) onOpenRemoteSession(rid, hid);
          else agentHub.selectRemoteSession(rid, hid);
        },
      });
    }
  };

  const archiveLocation = archiveStore.localOnly ? (isEn ? ' on this device' : '（本机）') : '';
  const handleToggleSingleArchive = (item: AgentHubSidebarItem) => {
    triggerTactileFeedback('tick');
    if (showArchived) {
      archiveStore.unarchiveOne(item);
      store.pushToast((isEn ? 'Session restored' : '已恢复会话') + archiveLocation);
    } else {
      archiveStore.archiveOne(item);
      store.pushToast((isEn ? 'Session archived' : '已归档会话') + archiveLocation);
    }
  };

  const handleApplyBatchArchive = async () => {
    const picked = displayedPool.filter((it) => batchSelectedKeys.has(it.key));
    if (picked.length === 0) return;
    triggerTactileFeedback('confirm');
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
    const remoteItems = picked.filter(item => item.kind !== 'local');
    const count = showArchived ? archiveStore.unarchiveMany(remoteItems) : archiveStore.archiveMany(remoteItems);
    if (count) store.pushToast((showArchived
      ? (isEn ? `Restored ${count} conversations` : `已恢复 ${count} 个对话`)
      : (isEn ? `Archived ${count} conversations` : `已归档 ${count} 个对话`)) + archiveLocation);
    for (const item of picked) {
      if (item.kind === 'local') await store.archiveSession(item.session.sessionId, !showArchived);
    }
  };

  const visibleItems = displayedPool.slice(0, visibleCount);
  const remaining = Math.max(0, displayedPool.length - visibleItems.length);
  const firstPendingApproval = agentHub.allPendingApprovals?.[0] ?? null;
  const showDeviceTagOnRow = device === 'all' && deviceCount > 1;
  const selectedBatchCount = visibleItems.reduce((acc, it) => acc + (batchSelectedKeys.has(it.key) ? 1 : 0), 0);
  const allVisibleSelected = visibleItems.length > 0 && selectedBatchCount === visibleItems.length;

  return (
    <div className="ah-sb-panel">
      {/* 1. Full-Width Symmetrical Filter Controls */}
      <div className="ah-sb-controls">
        {deviceCount > 1 || device !== 'all' ? (
          <div className="ah-sb-device-bar">
            <div className="ah-sb-device-select">
              <CdsSelect
                label={isEn ? 'Filter by device' : '按设备筛选'}
                variant="compact"
                value={device}
                options={deviceOptions}
                onChange={(val) => {
                  setSelectedRunnerId(val);
                  setSelectedAgentId('all');
                  resetPagination();
                  setBatchSelectedKeys(new Set());
                }}
              />
            </div>
          </div>
        ) : null}

        {model.agentOptions.length > 2 || selectedAgentId !== 'all' ? (
          <div className="ah-sb-agent-select">
            <CdsSelect
              label={isEn ? 'Filter by Agent' : '按 Agent 筛选'}
              variant="compact"
              value={selectedAgentId}
              options={agentSelectOptions}
              onChange={(val) => {
                setSelectedAgentId(val);
                resetPagination();
                setBatchSelectedKeys(new Set());
              }}
            />
          </div>
        ) : null}

        <div className="ah-sb-search-box">
          <span className="ah-sb-lead-slot" aria-hidden="true">
            <IconSearch size={13} className="ah-sb-search-icon" />
          </span>
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              resetPagination();
              setBatchSelectedKeys(new Set());
            }}
            placeholder={isEn ? 'Filter sessions, agent, folder…' : '筛选会话、Agent 或目录…'}
            aria-label={isEn ? 'Search conversations' : '搜索对话'}
          />
          {searchQuery ? (
            <button
              type="button"
              className="remote-search-clear"
              aria-label={isEn ? 'Clear search' : '清空搜索'}
              onClick={() => { setSearchQuery(''); resetPagination(); setBatchSelectedKeys(new Set()); }}
            >
              <IconClose size={11} />
            </button>
          ) : null}
        </div>

        {/* Archive Filter & Batch Archive Bar */}
        <div className="ah-sb-archive-bar">
          <div className="ah-sb-archive-tabs" role="tablist" aria-label={isEn ? 'Session archive view' : '会话归档视图'}>
            <button
              type="button"
              role="tab"
              aria-selected={!showArchived && !showPinned}
              className={`ah-sb-archive-tab${!showArchived && !showPinned ? ' active' : ''}`}
              onClick={() => {
                store.setSessionFilter('all');
                setBatchSelectedKeys(new Set());
                resetPagination();
              }}
            >
              <span>{t.filterAll}</span>
              <span className="tabular">{activeItemsList.length}</span>
            </button>
            {pinnedItems.length || showPinned ? (
              <button type="button" role="tab" aria-selected={showPinned}
                className={`ah-sb-archive-tab${showPinned ? ' active' : ''}`}
                onClick={() => { store.setSessionFilter('pinned'); resetPagination(); setBatchSelectedKeys(new Set()); }}>
                <span>{t.filterPinned}</span>
              </button>
            ) : null}
            <button
              type="button"
              role="tab"
              aria-selected={showArchived}
              className={`ah-sb-archive-tab${showArchived ? ' active' : ''}`}
              onClick={() => {
                store.setSessionFilter('archived');
                setBatchSelectedKeys(new Set());
                resetPagination();
              }}
            >
              <span>{t.filterArchived}</span>
            </button>
          </div>

          <button
            type="button"
            className={`ah-sb-batch-toggle${batchMode ? ' active' : ''}`}
            disabled={displayedPool.length === 0 && !batchMode}
            title={isEn ? 'Batch archive or restore sessions' : '批量归档或恢复会话（不改动磁盘文件）'}
            onClick={() => {
              triggerTactileFeedback('tick');
              setBatchMode((prev) => !prev);
              setBatchSelectedKeys(new Set());
            }}
          >
            <IconCheckSquare size={12} />
            <span>{batchMode ? (isEn ? 'Done' : '完成') : (isEn ? 'Batch' : '批量')}</span>
          </button>
        </div>

        {batchMode ? (
          <div className="ah-sb-batch-bar">
            <button
              type="button"
              className="ah-sb-batch-link"
              onClick={() => {
                if (allVisibleSelected) {
                  setBatchSelectedKeys(new Set());
                } else {
                  setBatchSelectedKeys(new Set(visibleItems.map((it) => it.key)));
                }
              }}
            >
              {allVisibleSelected
                ? (isEn ? 'Clear' : '取消全选')
                : (isEn ? `Select visible (${visibleItems.length})` : `全选当前 (${visibleItems.length})`)}
            </button>
            <button
              type="button"
              className="ah-sb-batch-apply"
              disabled={selectedBatchCount === 0}
              onClick={handleApplyBatchArchive}
            >
              {showArchived
                ? (isEn ? `Restore (${selectedBatchCount})` : `恢复已选 (${selectedBatchCount})`)
                : (isEn ? `Archive (${selectedBatchCount})` : `归档已选 (${selectedBatchCount})`)}
            </button>
          </div>
        ) : null}
      </div>

      {/* 2. Urgent Pending Approval Strip */}
      {firstPendingApproval ? (
        <div className="ah-sb-attention-strip" role="region" aria-label={isEn ? 'Pending approval' : '待审批'}>
          <div className="ah-sb-attention-top">
            <span className="ah-sb-attention-label">
              <IconShieldKey size={12} />
              <span>{isEn ? `${agentHub.allPendingApprovals.length} pending approval` : `${agentHub.allPendingApprovals.length} 项待审批`}</span>
            </span>
            <button
              type="button"
              className="ah-sb-attention-jump"
              onClick={() => {
                if (onOpenRemoteSession) onOpenRemoteSession(firstPendingApproval.runnerId, firstPendingApproval.hubSessionId);
                else agentHub.selectRemoteSession(firstPendingApproval.runnerId, firstPendingApproval.hubSessionId);
                if (isMobile) store.setDrawerOpen(false);
              }}
            >
              {isEn ? 'Review' : '去处理'}
            </button>
          </div>
          <div className="ah-sb-attention-desc">
            {firstPendingApproval.toolName ||
              firstPendingApproval.sessionTitle ||
              agentHub.runners.find((r) => r.id === firstPendingApproval.runnerId)?.deviceName ||
              firstPendingApproval.runnerId}
          </div>
        </div>
      ) : null}

      {/* 3. Scrollable Session Tree */}
      <nav className="remote-session-tree ah-sb-tree" aria-label={isEn ? 'Conversations' : '对话列表'}>
        {store.sessionsUnavailable ? (
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => void store.refreshBootstrap()}>
            {t.retrySessions}
          </button>
        ) : null}
        {(agentHub.loading || localRunner?.discoveryPending) && conversations.length === 0 ? (
          <div className="ah-sb-loading-hint">
            <span className="remote-session-shimmer-label">
              {isEn ? 'Loading workstation sessions…' : '正在同步工作站会话…'}
            </span>
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="remote-workspace-empty-hint" style={{ padding: '14px 8px', lineHeight: 1.6 }}>
            {conversations.length === 0 ? t.emptySessions : t.noFilteredSessions}
          </div>
        ) : (
          <div className="ah-sb-list">
            {visibleItems.map((item) => {
              const activeSess = agentHub.activeSession;
              const source = item.kind === 'local' ? item.mirror : item;
              const isSelected = !batchMode && (agentHub.activeTarget
                ? source?.runnerId === agentHub.activeTarget.runnerId &&
                  (source.hubSessionId === agentHub.activeTarget.hubSessionId ||
                    (!!source.providerSessionId && activeSess?.providerSessionId?.toLowerCase() === source.providerSessionId.toLowerCase()))
                : item.kind === 'local' && item.session.sessionId === store.activeSessionId);
              const isChecked = batchMode && batchSelectedKeys.has(item.key);
              const reconnecting = isSelected && item.status.dotClass === 'running' && agentHub.activeRetry?.sinceMs !== undefined;
              const isRunning = !showArchived && !reconnecting && item.status.dotClass === 'running';
              const isLiveItem = !showArchived && (item.status.dotClass === 'running' || item.status.dotClass === 'waiting');
              const pinned = item.kind === 'local' && item.session.pinned;
              const showMetaRow = pinned || reconnecting ||
                item.status.badgeKind === 'waiting' ||
                item.status.badgeKind === 'reconnecting' ||
                showDeviceTagOnRow;
              return (
                <div key={item.kind !== 'local' && item.providerSessionId
                  ? [item.runnerId, item.providerSessionId.toLowerCase()].join('/') : item.key} className="ah-tree-slot">
                  <div
                    className={`ah-tree-row${isSelected ? ' selected' : ''}${isChecked ? ' is-batch-checked' : ''}${isLiveItem ? ' is-live-active' : ''}${item.pendingCount > 0 ? ' has-pending' : ''}`}
                  >
                    {item.kind === 'local' && renamingId === item.session.sessionId ? (
                      <SessionRenameInput session={item.session} store={store} onClose={() => setRenamingId(null)} />
                    ) : (
                    <button
                      type="button"
                      className="ah-tree-row-main"
                      aria-current={isSelected ? 'page' : undefined}
                      disabled={!batchMode && !item.canOpen}
                      aria-pressed={batchMode ? isChecked : undefined}
                      title={!batchMode && !item.canOpen ? (isEn ? 'Active on PC (preview unavailable)' : '电脑端运行中（暂不支持预览）') : undefined}
                      onPointerEnter={(e) => { if (e.pointerType !== 'touch') scheduleWarm(item, false); }}
                      onPointerLeave={cancelWarm}
                      onFocus={() => scheduleWarm(item, false)}
                      onBlur={cancelWarm}
                      onClick={() => void handleOpenItem(item)}
                    >
                      {batchMode ? (
                        <span className={`ah-tree-check${isChecked ? ' is-checked' : ''}`} aria-hidden="true">
                          {isChecked ? <IconCheck size={11} /> : null}
                        </span>
                      ) : (
                        <span className="ah-tree-lead" aria-hidden="true">
                          <AgentHubBrandIcon agent={item.agent} size={15} />
                        </span>
                      )}

                      <span className="ah-tree-copy">
                        <span
                          className={`ah-tree-title${isRunning ? ' is-running-shimmer' : ''}`}
                          title={`${item.title}${item.workspacePath ? ` · ${item.workspacePath}` : ''}`}
                        >
                          {item.title}
                        </span>
                        {showMetaRow ? (
                          <span className="ah-tree-meta">
                            {pinned ? <span className="ah-tree-tag">{t.filterPinned}</span> : null}
                            {item.status.badgeKind === 'waiting' ? (
                              <span className="ah-tree-badge is-waiting">{item.status.badgeLabel}</span>
                            ) : reconnecting || item.status.badgeKind === 'reconnecting' ? (
                              <span className="ah-tree-badge is-reconnecting">{reconnecting ? (isEn ? 'Reconnecting' : '重连中') : item.status.badgeLabel}</span>
                            ) : null}
                            {showDeviceTagOnRow ? (
                              <span className="ah-tree-tag">{item.runnerLabel}</span>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                      {isRunning && (
                        <span className="turn-progress-indicator" role="img" aria-label={item.status.badgeLabel} title={item.status.badgeLabel} />
                      )}
                    </button>
                    )}

                    {!batchMode && item.kind === 'local' ? (
                      <LocalSessionActions session={item.session} store={store} onRename={() => setRenamingId(item.session.sessionId)} />
                    ) : !batchMode && item.kind !== 'local' ? (
                      <div className="ah-tree-trailing">
                        {item.pendingCount > 0 ? (
                          <span className="ah-tree-pending-dot tabular" title={isEn ? 'Needs attention' : '待处理'}>
                            {item.pendingCount}
                          </span>
                        ) : null}
                        <button
                          type="button"
                          className="ah-tree-copy-btn"
                          aria-label={showArchived ? (isEn ? 'Restore session' : '恢复会话') : (isEn ? 'Archive session' : '归档会话')}
                          title={showArchived ? (isEn ? 'Restore to list' : '取消归档') : (isEn ? 'Archive (hide without deleting files)' : '归档会话（保留原文件）')}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleSingleArchive(item);
                          }}
                        >
                          {showArchived ? <IconRestore size={12} /> : <IconArchive size={12} />}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}

            {remaining > 0 ? (
              shouldOfferExpandAllOnly(expandClicks, remaining) ? (
                <button
                  type="button"
                  className="ah-sb-more-btn"
                  onClick={() => setVisibleCount(displayedPool.length)}
                >
                  {isEn ? `Expand all (${remaining})` : `全部展开 (${remaining})`}
                </button>
              ) : (
                <button
                  type="button"
                  className="ah-sb-more-btn"
                  onClick={() => {
                    setVisibleCount((c) => c + PAGE_SIZE);
                    setExpandClicks((n) => n + 1);
                  }}
                >
                  {isEn ? `Show more (${remaining})` : `展开更多 (${remaining})`}
                </button>
              )
            ) : null}
          </div>
        )}
        {bannerError ? (
          <div className="sidebar-ws-error ah-sb-error-card" role="alert">
            <span className="ah-sb-error-summary">{bannerError.summary}</span>
            {bannerError.detail && bannerError.detail !== bannerError.summary ? (
              <details className="ah-sb-error-details">
                <summary>{isEn ? 'Details' : '详情'}</summary>
                <p className="ah-sb-error-detail-text">{bannerError.detail}</p>
              </details>
            ) : null}
          </div>
        ) : null}
      </nav>
    </div>
  );
});

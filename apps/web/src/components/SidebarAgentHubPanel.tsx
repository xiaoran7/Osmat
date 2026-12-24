import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import {
  buildAgentHubSidebarModel,
  type AgentHubSidebarItem,
  type AgentHubSidebarSubItem,
} from '../lib/agenthubSessionTree';
import { canonicalSubagentLookupKeys, subItemMatchesQuery } from '../lib/agenthubSubagentTree';
import { formatAgentHubBannerError } from '../lib/agenthubWorkspaceFormat';
import {
  combineConversations,
  conversationSelectionKey,
  filterConversations,
  LOCAL_DEVICE,
  partitionConversationsByTab,
  pickVisibleBatchItems,
  resolveDeviceFilter,
  type Conversation,
} from '../lib/conversationList';
import {
  buildRemoteArchiveKeys,
  getActiveArchiveScope,
  popArchiveUndoForScope,
  pushArchiveUndo,
  syncMirroredArchives,
  useArchivedRemoteSessions,
  type ArchiveUndoEntry,
} from '../state/archivedSessionsStore';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { preloadAgentHubMain } from '../utils/viewPreloader';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import {
  IconCheckSquare,
  IconClose,
  IconMonitor,
  IconSearch,
  IconShieldKey,
} from './Icons';
import {
  supportsCrossSessionSearch,
  type SessionSearchHit,
} from '../state/sessionSearchClient';
import { SidebarSearchHits } from './SidebarSearchHits';
import { SidebarSessionRow } from './SidebarSessionRow';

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
  onOpenLocalSessionEntry?: (sessionId: string, entryId?: string, query?: string) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}

export const SidebarAgentHubPanel = memo(function SidebarAgentHubPanel({
  store,
  agentHub,
  isMobile = false,
  onOpenLocalSession,
  onOpenLocalSessionEntry,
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
  const [expandedOverrides, setExpandedOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const archiveStore = useArchivedRemoteSessions();
  const undoStackRef = useRef<ArchiveUndoEntry[]>([]);
  useEffect(() => {
    undoStackRef.current.length = 0;
    setExpandedOverrides(new Map());
  }, [archiveStore.scope]);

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
        isEn,
      }),
    [agentHub.pendingCountForSession, agentHub.sessions, isEn, sortedRunners],
  );
  const localRunner = sortedRunners.find(runner => runner.localDirect);
  const lastLocalRunnerIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (localRunner?.id) lastLocalRunnerIdRef.current = localRunner.id;
  }, [localRunner?.id]);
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
    lastLocalRunnerId: localRunner?.id ?? lastLocalRunnerIdRef.current,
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
  const warmRemoteSession = agentHub.warmRemoteSession;
  const scheduleWarm = useCallback((item: Conversation, immediate = false) => {
    if (item.kind === 'local' || !item.canOpen) return;
    const run = () => {
      void preloadAgentHubMain().catch(() => {});
      if (item.hubSessionId) warmRemoteSession?.(item.runnerId, item.hubSessionId);
    };
    cancelWarm();
    if (immediate) run();
    else warmTimerRef.current = window.setTimeout(run, 70);
  }, [warmRemoteSession, cancelWarm]);
  const isRemoteArchived = archiveStore.isArchived;
  const partitioned = useMemo(
    () => partitionConversationsByTab(conversations, isRemoteArchived),
    [conversations, isRemoteArchived],
  );
  const tabPool = showArchived ? partitioned.archived : showPinned ? partitioned.pinned : partitioned.active;
  const model = useMemo(
    () => filterConversations(tabPool, device, selectedAgentId, deferredSearchQuery, isEn),
    [tabPool, device, selectedAgentId, deferredSearchQuery, isEn],
  );
  const displayedPool = model.items;
  const activeFiltered = useMemo(
    () => (!showArchived && !showPinned
      ? model.items
      : filterConversations(partitioned.active, device, selectedAgentId, deferredSearchQuery, isEn).items),
    [showArchived, showPinned, model.items, partitioned.active, device, selectedAgentId, deferredSearchQuery, isEn],
  );
  const hasPinnedItems = useMemo(
    () => activeFiltered.some((item) => item.kind === 'local' && item.session.pinned),
    [activeFiltered],
  );
  const visibleItems = useMemo(() => displayedPool.slice(0, visibleCount), [displayedPool, visibleCount]);
  const selectedVisibleItems = useMemo(
    () => (batchMode ? pickVisibleBatchItems(visibleItems, batchSelectedKeys) : []),
    [batchMode, visibleItems, batchSelectedKeys],
  );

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

  const toggleBatchKey = useCallback((key: string) => {
    setBatchSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openDepsRef = useRef({
    batchMode,
    isMobile,
    onOpenLocalSession,
    onOpenRemoteSession,
    selectLocalSession: store.selectSession,
    setDrawerOpen: store.setDrawerOpen,
    selectRemoteSession: agentHub.selectRemoteSession,
    runners: agentHub.runners,
    resumeCandidate: agentHub.resumeCandidate,
  });
  openDepsRef.current = {
    batchMode,
    isMobile,
    onOpenLocalSession,
    onOpenRemoteSession,
    selectLocalSession: store.selectSession,
    setDrawerOpen: store.setDrawerOpen,
    selectRemoteSession: agentHub.selectRemoteSession,
    runners: agentHub.runners,
    resumeCandidate: agentHub.resumeCandidate,
  };

  const handleToggleExpandParent = useCallback((parentKey: string, nextExpanded: boolean) => {
    triggerTactileFeedback('tick');
    setExpandedOverrides((prev) => {
      const next = new Map(prev);
      next.set(parentKey, nextExpanded);
      return next;
    });
  }, []);

  const handleOpenSubagent = useCallback((sub: AgentHubSidebarSubItem) => {
    const deps = openDepsRef.current;
    if (!sub.canOpen) return;
    triggerTactileFeedback('tick');
    if (sub.kind === 'bound' && sub.hubSessionId) {
      if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(sub.runnerId, sub.hubSessionId);
      else deps.selectRemoteSession(sub.runnerId, sub.hubSessionId);
      if (deps.isMobile) deps.setDrawerOpen(false);
      return;
    }
    if (sub.candidate) {
      const runner = deps.runners.find((r) => r.id === sub.runnerId);
      if (!runner) return;
      if (deps.isMobile) deps.setDrawerOpen(false);
      void deps.resumeCandidate(runner, sub.candidate, {
        onOptimisticOpen: (rid, hid) => {
          if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(rid, hid);
          else deps.selectRemoteSession(rid, hid);
        },
      });
    }
  }, []);

  const handleOpenItem = useCallback((item: Conversation) => {
    const deps = openDepsRef.current;
    if (deps.batchMode) {
      triggerTactileFeedback('tick');
      toggleBatchKey(conversationSelectionKey(item));
      return;
    }
    if (!item.canOpen) return;
    triggerTactileFeedback('tick');
    if (item.kind === 'local') {
      if (deps.onOpenLocalSession) deps.onOpenLocalSession(item.session.sessionId);
      else deps.selectLocalSession(item.session.sessionId);
      return;
    }
    if (item.kind === 'bound' && item.hubSessionId) {
      if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(item.runnerId, item.hubSessionId);
      else deps.selectRemoteSession(item.runnerId, item.hubSessionId);
      if (deps.isMobile) deps.setDrawerOpen(false);
      return;
    }
    if (item.kind === 'candidate' && item.candidate) {
      const runner = deps.runners.find((r) => r.id === item.runnerId);
      if (!runner) return;
      if (deps.isMobile) deps.setDrawerOpen(false);
      void deps.resumeCandidate(runner, item.candidate, {
        onOptimisticOpen: (rid, hid) => {
          if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(rid, hid);
          else deps.selectRemoteSession(rid, hid);
        },
      });
    }
  }, [toggleBatchKey]);

  const archiveLocation = archiveStore.localOnly ? (isEn ? ' on this device' : '（本机）') : '';
  const undoLabel = isEn ? 'Undo' : '撤销';
  const runLatestUndo = useCallback(async () => {
    const entry = popArchiveUndoForScope(undoStackRef.current, getActiveArchiveScope());
    if (!entry) return;
    if (entry.remoteRefs.length > 0) {
      if (entry.targetArchived) archiveStore.archiveMany(entry.remoteRefs);
      else archiveStore.unarchiveMany(entry.remoteRefs);
    }
    for (let i = entry.localSessionIds.length - 1; i >= 0; i -= 1) {
      await store.archiveSession(entry.localSessionIds[i]!, entry.targetArchived, true);
    }
  }, [archiveStore, store]);

  const archiveDepsRef = useRef({
    showArchived,
    isEn,
    archiveLocation,
    undoLabel,
    runLatestUndo,
    archiveOne: archiveStore.archiveOne,
    unarchiveOne: archiveStore.unarchiveOne,
    pushToast: store.pushToast,
  });
  archiveDepsRef.current = {
    showArchived,
    isEn,
    archiveLocation,
    undoLabel,
    runLatestUndo,
    archiveOne: archiveStore.archiveOne,
    unarchiveOne: archiveStore.unarchiveOne,
    pushToast: store.pushToast,
  };

  const handleToggleSingleArchive = useCallback((item: AgentHubSidebarItem) => {
    const deps = archiveDepsRef.current;
    triggerTactileFeedback('tick');
    const capturedScope = getActiveArchiveScope();
    if (deps.showArchived) {
      if (!deps.unarchiveOne(item)) return;
      pushArchiveUndo(undoStackRef.current, {
        scope: capturedScope,
        targetArchived: true,
        remoteRefs: [item],
        localSessionIds: [],
      });
      deps.pushToast((deps.isEn ? 'Session restored' : '已恢复会话') + deps.archiveLocation, deps.undoLabel, () => {
        void deps.runLatestUndo();
      });
    } else {
      if (!deps.archiveOne(item)) return;
      pushArchiveUndo(undoStackRef.current, {
        scope: capturedScope,
        targetArchived: false,
        remoteRefs: [item],
        localSessionIds: [],
      });
      deps.pushToast((deps.isEn ? 'Session archived' : '已归档会话') + deps.archiveLocation, deps.undoLabel, () => {
        void deps.runLatestUndo();
      });
    }
  }, []);

  const handleStartRename = useCallback((sessionId: string) => setRenamingId(sessionId), []);
  const handleCloseRename = useCallback(() => setRenamingId(null), []);

  const localActions = useMemo(
    () => ({
      renameSession: store.renameSession,
      togglePinSession: store.togglePinSession,
      exportSessionMarkdown: store.exportSessionMarkdown,
      archiveSession: store.archiveSession,
      deleteSession: store.deleteSession,
    }),
    [store.renameSession, store.togglePinSession, store.exportSessionMarkdown, store.archiveSession, store.deleteSession],
  );

  const handleApplyBatchArchive = async () => {
    const picked = selectedVisibleItems;
    if (picked.length === 0) return;
    triggerTactileFeedback('confirm');
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
    const capturedScope = getActiveArchiveScope();
    const targetArchived = !showArchived;
    const remoteItems = picked.filter((item): item is AgentHubSidebarItem => item.kind !== 'local');
    const appliedRemoteRefs = remoteItems.filter((ref) =>
      buildRemoteArchiveKeys(ref).length > 0 && (targetArchived ? !archiveStore.isArchived(ref) : archiveStore.isArchived(ref)),
    );
    const remoteCount = targetArchived
      ? archiveStore.archiveMany(appliedRemoteRefs)
      : archiveStore.unarchiveMany(appliedRemoteRefs);
    const appliedLocalIds: string[] = [];
    for (const item of picked) {
      if (item.kind === 'local') {
        const ok = await store.archiveSession(item.session.sessionId, targetArchived, true);
        if (ok) {
          appliedLocalIds.push(item.session.sessionId);
          if (targetArchived && store.activeSessionId === item.session.sessionId) {
            store.selectSession('');
          }
        }
      }
    }
    const totalCount = remoteCount + appliedLocalIds.length;
    if (totalCount === 0) return;
    pushArchiveUndo(undoStackRef.current, {
      scope: capturedScope,
      targetArchived: !targetArchived,
      remoteRefs: remoteCount > 0 ? appliedRemoteRefs : [],
      localSessionIds: appliedLocalIds,
    });
    store.pushToast((showArchived
      ? (isEn ? `Restored ${totalCount} conversations` : `已恢复 ${totalCount} 个对话`)
      : (isEn ? `Archived ${totalCount} conversations` : `已归档 ${totalCount} 个对话`)) + archiveLocation, undoLabel, () => {
      void runLatestUndo();
    });
  };

  const handleSelectSearchHit = useCallback((hit: SessionSearchHit) => {
    triggerTactileFeedback('tick');
    const q = searchQuery.trim();
    if (onOpenLocalSessionEntry) {
      onOpenLocalSessionEntry(hit.sessionId, hit.entryId, q);
    } else if (store.jumpToSessionEntry) {
      agentHub.clearRemoteTarget();
      void store.jumpToSessionEntry(hit.sessionId, hit.entryId, q);
      if (isMobile) store.setDrawerOpen(false);
    } else if (onOpenLocalSession) {
      onOpenLocalSession(hit.sessionId);
    } else {
      store.selectSession(hit.sessionId);
    }
  }, [agentHub, isMobile, onOpenLocalSession, onOpenLocalSessionEntry, searchQuery, store]);

  const showCrossSessionSearch = Boolean(searchQuery.trim()) && supportsCrossSessionSearch(store.connectionMode);
  const remaining = Math.max(0, displayedPool.length - visibleItems.length);
  const firstPendingApproval = agentHub.allPendingApprovals?.[0] ?? null;
  const showDeviceTagOnRow = device === 'all' && deviceCount > 1;
  const selectedBatchCount = selectedVisibleItems.length;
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
              <span className="tabular">{activeFiltered.length}</span>
            </button>
            {hasPinnedItems || showPinned ? (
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
                  setBatchSelectedKeys(new Set(visibleItems.map(conversationSelectionKey)));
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
        ) : visibleItems.length === 0 && !showCrossSessionSearch ? (
          <div className="remote-workspace-empty-hint" style={{ padding: '14px 8px', lineHeight: 1.6 }}>
            {conversations.length === 0 ? t.emptySessions : t.noFilteredSessions}
          </div>
        ) : (
          <div className="ah-sb-list">
            {showCrossSessionSearch && visibleItems.length > 0 ? (
              <h3 className="ah-sb-search-heading">{isEn ? 'Session titles' : '会话标题'}</h3>
            ) : null}
            {(() => {
              const activeTarget = agentHub.activeTarget;
              const activeProviderKey = agentHub.activeSession?.providerSessionId?.toLowerCase();
              const activeCanonicalKeys = activeTarget && agentHub.activeSession?.providerSessionId
                ? new Set(canonicalSubagentLookupKeys(
                    activeTarget.runnerId,
                    agentHub.activeSession.providerSessionId,
                    agentHub.activeSession.agent,
                  ))
                : null;
              const searchLower = deferredSearchQuery.trim().toLowerCase();
              const hasActiveRetry = agentHub.activeRetry?.sinceMs !== undefined;
              return visibleItems.map((item) => {
                const source = item.kind === 'local' ? item.mirror : item;
                const isSelected = !batchMode && (activeTarget
                  ? source?.runnerId === activeTarget.runnerId &&
                    (source.hubSessionId === activeTarget.hubSessionId ||
                      (!!source.providerSessionId && activeProviderKey === source.providerSessionId.toLowerCase()))
                  : item.kind === 'local' && item.session.sessionId === store.activeSessionId);
                const selectionKey = conversationSelectionKey(item);
                const selectedChild = !batchMode && item.kind !== 'local' && activeTarget && item.childItems?.length
                  ? item.childItems.find((sub) =>
                      sub.runnerId === activeTarget.runnerId &&
                      (sub.hubSessionId === activeTarget.hubSessionId ||
                        (activeCanonicalKeys !== null &&
                          canonicalSubagentLookupKeys(sub.runnerId, sub.providerSessionId, item.agent, sub.rawId)
                            .some((ck) => activeCanonicalKeys.has(ck)))))
                  : undefined;
                const hasSearchMatchChild = Boolean(
                  searchLower && item.kind !== 'local' && item.childItems?.some((sub) => subItemMatchesQuery(sub, searchLower)),
                );
                const manualExpand = expandedOverrides.get(item.key);
                const isExpanded = manualExpand !== undefined
                  ? manualExpand
                  : Boolean(selectedChild || hasSearchMatchChild);
                const isChecked = batchMode && batchSelectedKeys.has(selectionKey);
                const reconnecting = isSelected && item.status.dotClass === 'running' && hasActiveRetry;
                const isRenaming = item.kind === 'local' && renamingId === item.session.sessionId;
                return (
                  <SidebarSessionRow
                    key={selectionKey}
                    item={item}
                    isSelected={isSelected}
                    isChecked={isChecked}
                    reconnecting={reconnecting}
                    isRenaming={isRenaming}
                    batchMode={batchMode}
                    showArchived={showArchived}
                    showDeviceTagOnRow={showDeviceTagOnRow}
                    isEn={isEn}
                    filterPinnedLabel={t.filterPinned}
                    localActions={localActions}
                    isExpanded={isExpanded}
                    selectedChildKey={selectedChild?.key ?? null}
                    onToggleExpand={handleToggleExpandParent}
                    onOpenSubagent={handleOpenSubagent}
                    onOpen={handleOpenItem}
                    onWarm={scheduleWarm}
                    onCancelWarm={cancelWarm}
                    onToggleArchive={handleToggleSingleArchive}
                    onStartRename={handleStartRename}
                    onCloseRename={handleCloseRename}
                  />
                );
              });
            })()}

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
            {showCrossSessionSearch ? (
              <SidebarSearchHits
                query={searchQuery}
                connectionMode={store.connectionMode}
                activeSessionId={store.activeSessionId}
                activeJumpEntryId={store.searchJumpTarget?.entryId}
                hasMetadataMatches={visibleItems.length > 0}
                isEn={isEn}
                onSelectHit={handleSelectSearchHit}
              />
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

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { buildRunnerDeviceLabelMap, uniqueRunnerDevices } from '../lib/agenthubRunnerLabels';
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
  isSidebarScopeHydrating,
  LOCAL_DEVICE,
  partitionConversationsByTab,
  pickVisibleBatchItems,
  resolveDeviceFilter,
  type Conversation,
} from '../lib/conversationList';
import {
  syncMirroredArchives,
  useArchivedRemoteSessions,
  type ArchiveUndoEntry,
} from '../state/archivedSessionsStore';
import {
  createSidebarArchiveController,
  type SidebarArchiveDeps,
} from '../state/sidebarArchiveController';
import { getNativeApprovalsList } from '../state/nativeApprovalStore';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { handleRovingTabKeyDown } from '../utils/useAccessibleOverlay';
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

export function resolveParentExpanded(
  item: Conversation,
  expandedOverrides: ReadonlyMap<string, boolean>,
  autoExpand: boolean,
): boolean {
  const manualExpand = expandedOverrides.get(conversationSelectionKey(item));
  return manualExpand !== undefined ? manualExpand : autoExpand;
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
  const searchInputRef = useRef<HTMLInputElement>(null);
  const showArchived = store.sessionFilter === 'archived';
  const showPinned = store.sessionFilter === 'pinned';
  const activeArchiveTab: 'all' | 'pinned' | 'archived' = showArchived ? 'archived' : showPinned ? 'pinned' : 'all';
  const selectArchiveTab = (next: 'all' | 'pinned' | 'archived') => {
    store.setSessionFilter(next);
    setBatchSelectedKeys(new Set());
    resetPagination();
  };
  const [batchMode, setBatchMode] = useState<boolean>(false);
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedOverrides, setExpandedOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const archiveStore = useArchivedRemoteSessions();
  const undoStackRef = useRef<ArchiveUndoEntry[]>([]);
  useEffect(() => {
    undoStackRef.current.length = 0;
    setExpandedOverrides(new Map());
  }, [archiveStore.scope, store.gatewayBaseUrl]);

  const sortedRunners = useMemo(
    () =>
      uniqueRunnerDevices(agentHub.runners, agentHub.verifiedLocalRunnerId)
        .map(runner => runner.localDirect && runner.id !== agentHub.verifiedLocalRunnerId ? { ...runner, localDirect: false } : runner)
        .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return (a.deviceName || a.id).localeCompare(b.deviceName || b.id);
      }),
    [agentHub.runners, agentHub.verifiedLocalRunnerId],
  );

  const runnerLabels = useMemo(() => buildRunnerDeviceLabelMap(sortedRunners, isEn, agentHub.verifiedLocalRunnerId),
    [sortedRunners, isEn, agentHub.verifiedLocalRunnerId]);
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
  const nativeApprovalSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of getNativeApprovalsList(store)) {
      if (item.sessionId) ids.add(item.sessionId);
    }
    return ids;
  }, [store.pendingApprovals, store.pendingApproval]);
  const conversations = useMemo(() => combineConversations(store.sessions ?? [], remote.items, localRunner,
    store.streamingRun?.sessionId, nativeApprovalSessionIds, isEn).map(item => {
      const label = runnerLabels.get(item.runnerId);
      return label && label !== item.runnerLabel ? { ...item, runnerLabel: label } : item;
    }), [store.sessions, remote.items, localRunner, store.streamingRun?.sessionId, nativeApprovalSessionIds, isEn, runnerLabels]);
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
    if (localRunner?.id && device === localRunner.id && selectedRunnerId !== localRunner.id) {
      setSelectedRunnerId(localRunner.id);
    }
  }, [device, localRunner?.id, selectedRunnerId]);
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
      const onlineDeviceCount = sortedRunners.filter(runner => runner.online).length + Number(hasSeparateLocal);
      const anyOnline = onlineDeviceCount > 0;
      opts.push({
        value: 'all',
        label: isEn ? 'All devices' : '全部设备',
        badge: `${onlineDeviceCount}/${deviceCount}`,
        icon: <span className={`remote-status-dot ${anyOnline ? 'online' : ''}`} />,
      });
    }
    if (hasSeparateLocal) opts.push({ value: LOCAL_DEVICE, label: isEn ? 'This device' : '本机', icon: <IconMonitor size={14} /> });
    for (const r of sortedRunners) {
      const name = runnerLabels.get(r.id) ?? (r.deviceName || r.id);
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
  }, [device, isEn, sortedRunners, hasSeparateLocal, deviceCount, runnerLabels]);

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
  const archiveDeps: SidebarArchiveDeps = {
    showArchived,
    isEn,
    archiveLocation,
    activeSessionId: store.activeSessionId,
    isRemoteArchived: archiveStore.isArchived,
    archiveOne: archiveStore.archiveOne,
    unarchiveOne: archiveStore.unarchiveOne,
    archiveMany: archiveStore.archiveMany,
    unarchiveMany: archiveStore.unarchiveMany,
    archiveLocalSession: store.archiveSession,
    selectSession: store.selectSession,
    pushToast: store.pushToast,
  };
  const archiveDepsRef = useRef(archiveDeps);
  archiveDepsRef.current = archiveDeps;

  const archiveControllerRef = useRef<ReturnType<typeof createSidebarArchiveController> | null>(null);
  if (!archiveControllerRef.current) {
    archiveControllerRef.current = createSidebarArchiveController(
      undoStackRef.current,
      () => archiveDepsRef.current,
    );
  }

  const handleToggleSingleArchive = useCallback((item: AgentHubSidebarItem) => {
    archiveControllerRef.current?.toggleRemoteArchive(item);
  }, []);

  const handleLocalArchiveSession = useCallback(
    (sessionId: string, archived?: boolean, fromMirror?: boolean) =>
      archiveControllerRef.current?.archiveLocalSession(sessionId, archived, fromMirror) ?? Promise.resolve(false),
    [],
  );

  const handleStartRename = useCallback((sessionId: string) => setRenamingId(sessionId), []);
  const handleCloseRename = useCallback(() => setRenamingId(null), []);

  const localActions = useMemo(
    () => ({
      renameSession: store.renameSession,
      togglePinSession: store.togglePinSession,
      exportSessionMarkdown: store.exportSessionMarkdown,
      archiveSession: handleLocalArchiveSession,
      deleteSession: store.deleteSession,
    }),
    [store.renameSession, store.togglePinSession, store.exportSessionMarkdown, handleLocalArchiveSession, store.deleteSession],
  );

  const handleApplyBatchArchive = async () => {
    const picked = selectedVisibleItems;
    if (picked.length === 0) return;
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
    await archiveControllerRef.current?.applyBatchArchive(picked);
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
  const scopeHydrating = isSidebarScopeHydrating({
    loading: agentHub.loading,
    device,
    runners: sortedRunners,
    hydratingRunnerIds: agentHub.hydratingRunnerIds,
    showArchived,
    showPinned,
  });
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
            ref={searchInputRef}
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
              onClick={() => {
                setSearchQuery('');
                resetPagination();
                setBatchSelectedKeys(new Set());
                searchInputRef.current?.focus({ preventScroll: true });
              }}
            >
              <IconClose size={11} />
            </button>
          ) : null}
        </div>

        {/* Archive Filter & Batch Archive Bar */}
        <div className="ah-sb-archive-bar">
          <div
            className="ah-sb-archive-tabs"
            role="tablist"
            aria-label={isEn ? 'Session archive view' : '会话归档视图'}
            onKeyDown={(e) => handleRovingTabKeyDown(
              e,
              hasPinnedItems || showPinned ? (['all', 'pinned', 'archived'] as const) : (['all', 'archived'] as const),
              activeArchiveTab,
              selectArchiveTab,
            )}
          >
            <button
              type="button"
              role="tab"
              tabIndex={activeArchiveTab === 'all' ? 0 : -1}
              aria-selected={activeArchiveTab === 'all'}
              className={`ah-sb-archive-tab${activeArchiveTab === 'all' ? ' active' : ''}`}
              onClick={() => selectArchiveTab('all')}
            >
              <span>{t.filterAll}</span>
              <span className="tabular">{activeFiltered.length}</span>
            </button>
            {hasPinnedItems || showPinned ? (
              <button
                type="button"
                role="tab"
                tabIndex={activeArchiveTab === 'pinned' ? 0 : -1}
                aria-selected={activeArchiveTab === 'pinned'}
                className={`ah-sb-archive-tab${activeArchiveTab === 'pinned' ? ' active' : ''}`}
                onClick={() => selectArchiveTab('pinned')}
              >
                <span>{t.filterPinned}</span>
              </button>
            ) : null}
            <button
              type="button"
              role="tab"
              tabIndex={activeArchiveTab === 'archived' ? 0 : -1}
              aria-selected={activeArchiveTab === 'archived'}
              className={`ah-sb-archive-tab${activeArchiveTab === 'archived' ? ' active' : ''}`}
              onClick={() => selectArchiveTab('archived')}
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
        {visibleItems.length === 0 && !showCrossSessionSearch && scopeHydrating ? (
          <div className="ah-sb-loading-hint" role="status">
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
                const isExpanded = resolveParentExpanded(
                  item,
                  expandedOverrides,
                  Boolean(selectedChild || hasSearchMatchChild),
                );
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

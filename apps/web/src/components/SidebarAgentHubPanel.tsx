import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import {
  buildAgentHubSidebarModel,
  type AgentHubSidebarItem,
  type AgentHubSidebarSubItem,
} from '../lib/agenthubSessionTree';
import { formatAgentHubBannerError } from '../lib/agenthubWorkspaceFormat';
import { runRemoteSessionExport, type SessionExportAction } from '../lib/sessionExport';
import {
  combineConversations,
  conversationSelectionKey,
  filterConversations,
  isSidebarScopeHydrating,
  LOCAL_DEVICE,
  partitionConversationsByTab,
  pickVisibleBatchItems,
  resolveCrossSessionSearchScope,
  resolveDeviceFilter,
  type Conversation,
} from '../lib/conversationList';
import {
  buildSidebarRowRenderContext,
  reconcileConversations,
  resolveSidebarRowRenderState,
  sortSidebarRunners,
} from '../lib/sidebarRowStability';
import {
  syncMirroredArchives,
  useArchivedRemoteSessions,
  type ArchiveUndoEntry,
} from '../state/archivedSessionsStore';
import {
  createSidebarArchiveController,
  type SidebarArchiveDeps,
} from '../state/sidebarArchiveController';
import {
  openSidebarConversation,
  openSidebarSubagent,
  type SidebarOpenSessionDeps,
} from '../state/sidebarSessionOpen';
import { getNativeApprovalsList } from '../state/nativeApprovalStore';
import {
  extractSidebarAgentHubSlice,
  extractSidebarProductSlice,
  type SidebarAgentHubSlice,
  type SidebarProductSlice,
} from '../state/sidebarStoreSlice';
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
} from './Icons';
import {
  supportsCrossSessionSearch,
  type SessionSearchHit,
} from '../state/sessionSearchClient';
import { SidebarAttentionStrip } from './SidebarAttentionStrip';
import { SidebarBatchBar } from './SidebarBatchBar';
import { SidebarSearchHits } from './SidebarSearchHits';
import { SidebarSessionRow } from './SidebarSessionRow';
import { SidebarVirtualList } from './SidebarVirtualList';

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
  store?: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  productSlice?: SidebarProductSlice;
  agentHubSlice?: SidebarAgentHubSlice;
  isMobile?: boolean;
  onOpenLocalSession?: (sessionId: string) => void;
  onOpenLocalSessionEntry?: (sessionId: string, entryId?: string, query?: string) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}

export const SidebarAgentHubPanel = memo(function SidebarAgentHubPanel({
  store,
  agentHub,
  productSlice,
  agentHubSlice,
  isMobile = false,
  onOpenLocalSession,
  onOpenLocalSessionEntry,
  onOpenRemoteSession,
}: SidebarAgentHubPanelProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const product = useMemo(
    () => productSlice ?? extractSidebarProductSlice(store!),
    [productSlice, store],
  );
  const hub = useMemo(
    () => agentHubSlice ?? extractSidebarAgentHubSlice(agentHub!),
    [agentHubSlice, agentHub],
  );
  const [selectedRunnerId, setSelectedRunnerId] = useState('all');
  const [selectedAgentId, setSelectedAgentId] = useState<string>('all');
  const searchQuery = product.sessionSearchQuery;
  const setSearchQuery = product.setSessionSearchQuery;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const resetPagination = () => {
    setVisibleCount(PAGE_SIZE);
    setExpandClicks(0);
  };
  const searchInputRef = useRef<HTMLInputElement>(null);
  const showArchived = product.sessionFilter === 'archived';
  const showPinned = product.sessionFilter === 'pinned';
  const activeArchiveTab: 'all' | 'pinned' | 'archived' = showArchived ? 'archived' : showPinned ? 'pinned' : 'all';
  const selectArchiveTab = (next: 'all' | 'pinned' | 'archived') => {
    product.setSessionFilter(next);
    setBatchSelectedKeys(new Set());
    resetPagination();
  };
  const [batchMode, setBatchMode] = useState<boolean>(false);
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedOverrides, setExpandedOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const archiveStore = useArchivedRemoteSessions();
  const undoStackRef = useRef<ArchiveUndoEntry[]>([]);
  const lastLocalRunnerIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    undoStackRef.current.length = 0;
    lastLocalRunnerIdRef.current = undefined;
    setSelectedRunnerId('all');
    setSelectedAgentId('all');
    setRenamingId(null);
    setVisibleCount(PAGE_SIZE);
    setExpandClicks(0);
    setBatchMode(false);
    setBatchSelectedKeys(new Set());
    setExpandedOverrides(new Map());
  }, [archiveStore.scope, hub.endpointKey, product.gatewayBaseUrl]);

  const sortedRunners = useMemo(
    () => sortSidebarRunners(hub.runners, hub.verifiedLocalRunnerId),
    [hub.runners, hub.verifiedLocalRunnerId],
  );
  const runnerLabels = useMemo(
    () => buildRunnerDeviceLabelMap(sortedRunners, isEn, hub.verifiedLocalRunnerId),
    [sortedRunners, isEn, hub.verifiedLocalRunnerId],
  );
  const remote = useMemo(
    () =>
      buildAgentHubSidebarModel({
        runners: sortedRunners,
        sessions: hub.sessions,
        selectedRunnerId: 'all',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession: hub.pendingCountForSession,
        isEn,
      }),
    [hub.pendingCountForSession, hub.sessions, isEn, sortedRunners],
  );
  const localRunner = sortedRunners.find(runner => runner.localDirect);
  useEffect(() => {
    if (localRunner?.id) lastLocalRunnerIdRef.current = localRunner.id;
  }, [localRunner?.id, archiveStore.scope, hub.endpointKey, product.gatewayBaseUrl]);
  const treeRef = useRef<HTMLElement | null>(null);
  const nativeApprovalSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of getNativeApprovalsList(product)) {
      if (item.sessionId) ids.add(item.sessionId);
    }
    return ids;
  }, [product.pendingApprovals, product.pendingApproval]);
  const prevConversationsMapRef = useRef<Map<string, Conversation>>(new Map());
  const reconciledConversations = useMemo(
    () =>
      reconcileConversations(
        prevConversationsMapRef.current,
        combineConversations(
          product.sessions, remote.items, localRunner,
          product.streamingSessionId, nativeApprovalSessionIds, isEn,
        ).map((item) => {
          const label = runnerLabels.get(item.runnerId);
          return label && label !== item.runnerLabel ? { ...item, runnerLabel: label } : item;
        }),
      ),
    [product.sessions, remote.items, localRunner, product.streamingSessionId, nativeApprovalSessionIds, isEn, runnerLabels],
  );
  useEffect(() => {
    prevConversationsMapRef.current = reconciledConversations.byKey;
  }, [reconciledConversations]);
  const conversations = reconciledConversations.items;
  useEffect(() => {
    if (product.sessionsUnavailable !== false) return;
    syncMirroredArchives(conversations, archiveStore.archivedKeys, product.archiveSession);
  }, [conversations, archiveStore.archivedKeys, product.archiveSession, product.sessionsUnavailable]);
  const hasSeparateLocal = !localRunner && Boolean(product.sessions.length);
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
  const warmRemoteSession = hub.warmRemoteSession;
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
      const onlineDeviceCount = sortedRunners.filter((runner) => runner.online).length + Number(hasSeparateLocal);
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
    () => (hub.error ? formatAgentHubBannerError(hub.error, isEn) : null),
    [hub.error, isEn],
  );

  const toggleBatchKey = useCallback((key: string) => {
    setBatchSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openDeps: SidebarOpenSessionDeps = {
    batchMode,
    isMobile,
    onOpenLocalSession,
    onOpenRemoteSession,
    selectLocalSession: product.selectSession,
    setDrawerOpen: product.setDrawerOpen,
    selectRemoteSession: hub.selectRemoteSession,
    runners: hub.runners,
    resumeCandidate: hub.resumeCandidate,
  };
  const openDepsRef = useRef(openDeps);
  openDepsRef.current = openDeps;

  const handleToggleExpandParent = useCallback((parentKey: string, nextExpanded: boolean) => {
    triggerTactileFeedback('tick');
    setExpandedOverrides((prev) => {
      const next = new Map(prev);
      next.set(parentKey, nextExpanded);
      return next;
    });
  }, []);

  const handleOpenSubagent = useCallback((sub: AgentHubSidebarSubItem) => {
    openSidebarSubagent(sub, openDepsRef.current);
  }, []);

  const handleOpenItem = useCallback((item: Conversation) => {
    openSidebarConversation(item, openDepsRef.current, toggleBatchKey);
  }, [toggleBatchKey]);

  const archiveLocation = archiveStore.localOnly ? (isEn ? ' on this device' : '（本机）') : '';
  const archiveDeps: SidebarArchiveDeps = {
    showArchived,
    isEn,
    archiveLocation,
    activeSessionId: product.activeSessionId,
    isRemoteArchived: archiveStore.isArchived,
    archiveOne: archiveStore.archiveOne,
    unarchiveOne: archiveStore.unarchiveOne,
    archiveMany: archiveStore.archiveMany,
    unarchiveMany: archiveStore.unarchiveMany,
    archiveLocalSession: product.archiveSession,
    deleteLocalSession: product.deleteSession,
    selectSession: product.selectSession,
    pushToast: product.pushToast,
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

  const handleExportRemote = useCallback((item: AgentHubSidebarItem, action: SessionExportAction) => {
    const activeCtx = hub.getActiveRemoteExportContext?.();
    const bound = item.boundSession ?? (item.hubSessionId ? hub.sessions.find(s => s.runnerId === item.runnerId && s.hubSessionId === item.hubSessionId) : undefined);
    return runRemoteSessionExport(action, {
      session: bound ?? null, runnerId: item.runnerId, runnerOnline: item.runnerOnline,
      runners: hub.runners, sessions: hub.sessions, verifiedLocalRunnerId: hub.verifiedLocalRunnerId,
      activeTarget: activeCtx?.activeTarget ?? hub.activeTarget, activeItems: activeCtx?.activeItems,
      activePlanSteps: activeCtx?.activePlanSteps, streamConnected: hub.streamConnected,
      pushToast: product.pushToast, isEn,
    });
  }, [hub, product.pushToast, isEn]);

  const localActions = useMemo(
    () => ({
      renameSession: product.renameSession,
      togglePinSession: product.togglePinSession,
      exportSessionMarkdown: product.exportSessionMarkdown,
      exportSession: product.exportSession,
      archiveSession: handleLocalArchiveSession,
      deleteSession: product.deleteSession,
    }),
    [product.renameSession, product.togglePinSession, product.exportSessionMarkdown, product.exportSession, handleLocalArchiveSession, product.deleteSession],
  );

  const handleApplyBatchArchive = async () => {
    const picked = selectedVisibleItems;
    if (picked.length === 0) return;
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
    await archiveControllerRef.current?.applyBatchArchive(picked);
  };

  const searchScope = useMemo(
    () => resolveCrossSessionSearchScope({
      device,
      localRunnerId: localRunner?.id,
      selectedAgentId,
      tabPool,
    }),
    [device, localRunner?.id, selectedAgentId, tabPool],
  );

  const handleApplyBatchDelete = async () => {
    const picked = selectedVisibleItems;
    if (!picked.some((item) => item.kind === 'local')) return;
    const result = await archiveControllerRef.current?.applyBatchDelete(picked);
    if (!result?.aborted) {
      setBatchSelectedKeys(new Set());
      setBatchMode(false);
    }
  };

  const handleSelectSearchHit = useCallback((hit: SessionSearchHit) => {
    if (!searchScope.enabled || !searchScope.allowedSessionIds?.has(hit.sessionId)) return;
    triggerTactileFeedback('tick');
    const q = searchQuery.trim();
    if (onOpenLocalSessionEntry) {
      onOpenLocalSessionEntry(hit.sessionId, hit.entryId, q);
    } else if (product.hasJumpToSessionEntry) {
      hub.clearRemoteTarget();
      void product.jumpToSessionEntry(hit.sessionId, hit.entryId, q);
      if (isMobile) product.setDrawerOpen(false);
    } else if (onOpenLocalSession) {
      onOpenLocalSession(hit.sessionId);
    } else {
      product.selectSession(hit.sessionId);
    }
  }, [hub.clearRemoteTarget, isMobile, onOpenLocalSession, onOpenLocalSessionEntry, product.hasJumpToSessionEntry, product.jumpToSessionEntry, product.selectSession, product.setDrawerOpen, searchQuery, searchScope]);

  const showCrossSessionSearch = Boolean(searchQuery.trim())
    && supportsCrossSessionSearch(product.connectionMode)
    && searchScope.enabled;
  const searchScopeHint = useMemo(() => {
    if (!showCrossSessionSearch) return undefined;
    const hasOutOfScopePeers = (device === 'all' && deviceCount > 1)
      || tabPool.some((item) => item.kind !== 'local'
        && (device === 'all' || item.runnerId === device)
        && (selectedAgentId === 'all' || item.normalizedAgent === selectedAgentId));
    return hasOutOfScopePeers ? (isEn ? 'Local Osmat only' : '仅本机 Osmat') : undefined;
  }, [device, deviceCount, isEn, selectedAgentId, showCrossSessionSearch, tabPool]);
  const scopeHydrating = isSidebarScopeHydrating({
    loading: hub.loading,
    device,
    runners: sortedRunners,
    hydratingRunnerIds: hub.hydratingRunnerIds,
    showArchived,
    showPinned,
  });
  const remaining = Math.max(0, displayedPool.length - visibleItems.length);
  const handleAttentionJump = useCallback((runnerId: string, hubSessionId: string) => {
    if (onOpenRemoteSession) onOpenRemoteSession(runnerId, hubSessionId);
    else hub.selectRemoteSession(runnerId, hubSessionId);
    if (isMobile) product.setDrawerOpen(false);
  }, [hub.selectRemoteSession, isMobile, onOpenRemoteSession, product.setDrawerOpen]);
  const showDeviceTagOnRow = device === 'all' && deviceCount > 1;
  const toggleAllVisibleBatch = () => {
    setBatchSelectedKeys(
      visibleItems.length > 0 && selectedVisibleItems.length === visibleItems.length
        ? new Set()
        : new Set(visibleItems.map(conversationSelectionKey)),
    );
  };
  const localSelectedCount = selectedVisibleItems.filter((item) => item.kind === 'local').length;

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
            title={isEn ? 'Batch archive, restore, or delete local sessions' : '批量归档、恢复或删除本地会话'}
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
          <SidebarBatchBar
            isEn={isEn}
            showArchived={showArchived}
            visibleCount={visibleItems.length}
            selectedCount={selectedVisibleItems.length}
            localSelectedCount={localSelectedCount}
            remoteSelectedCount={selectedVisibleItems.length - localSelectedCount}
            allVisibleSelected={visibleItems.length > 0 && selectedVisibleItems.length === visibleItems.length}
            onToggleSelectAll={toggleAllVisibleBatch}
            onApplyArchive={() => { void handleApplyBatchArchive(); }}
            onConfirmDelete={handleApplyBatchDelete}
          />
        ) : null}
      </div>

      {/* 2. Urgent Pending Approval & Question Strip */}
      <SidebarAttentionStrip
        approvals={hub.allPendingApprovals}
        questions={hub.allPendingQuestions}
        runners={hub.runners}
        isEn={isEn}
        onJump={handleAttentionJump}
      />

      {/* 3. Scrollable Session Tree */}
      <nav ref={treeRef} className="remote-session-tree ah-sb-tree" aria-label={isEn ? 'Conversations' : '对话列表'}>
        {product.sessionsUnavailable ? (
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => void product.refreshBootstrap()}>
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
              const rowCtx = buildSidebarRowRenderContext({
                activeTarget: hub.activeTarget,
                activeSessionId: product.activeSessionId,
                activeSessionProviderId: hub.activeSessionProviderId,
                activeSessionAgent: hub.activeSessionAgent,
                searchQuery: deferredSearchQuery,
                hasActiveRetry: hub.hasActiveRetry,
                batchMode,
                batchSelectedKeys,
                expandedOverrides,
                renamingId,
              });
              const renderRow = (item: Conversation, selectionKey = conversationSelectionKey(item)) => {
                const rowState = resolveSidebarRowRenderState(item, selectionKey, rowCtx);
                return (
                  <SidebarSessionRow
                    key={selectionKey}
                    item={item}
                    isSelected={rowState.isSelected}
                    isChecked={rowState.isChecked}
                    reconnecting={rowState.reconnecting}
                    isRenaming={rowState.isRenaming}
                    batchMode={batchMode}
                    showArchived={showArchived}
                    showDeviceTagOnRow={showDeviceTagOnRow}
                    isEn={isEn}
                    filterPinnedLabel={t.filterPinned}
                    localActions={localActions}
                    isExpanded={rowState.isExpanded}
                    selectedChildKey={rowState.selectedChildKey}
                    onToggleExpand={handleToggleExpandParent}
                    onOpenSubagent={handleOpenSubagent}
                    onOpen={handleOpenItem}
                    onWarm={scheduleWarm}
                    onCancelWarm={cancelWarm}
                    onToggleArchive={handleToggleSingleArchive}
                    onExportRemote={handleExportRemote}
                    onStartRename={handleStartRename}
                    onCloseRename={handleCloseRename}
                  />
                );
              };
              return (
                <SidebarVirtualList
                  items={visibleItems}
                  getKey={conversationSelectionKey}
                  scrollContainerRef={treeRef}
                  renderItem={renderRow}
                />
              );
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
                connectionMode={product.connectionMode}
                activeSessionId={product.activeSessionId}
                activeJumpEntryId={product.searchJumpEntryId}
                hasMetadataMatches={visibleItems.length > 0}
                allowedSessionIds={searchScope.allowedSessionIds ?? undefined}
                scopeHint={searchScopeHint}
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

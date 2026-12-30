import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import { buildAgentHubSidebarModel, type AgentHubSidebarItem } from '../lib/agenthubSessionTree';
import type { SessionExportAction } from '../lib/sessionExport';
import {
  combineConversations,
  conversationSelectionKey,
  filterConversations,
  isSidebarScopeHydrating,
  LOCAL_DEVICE,
  partitionConversationsByTab,
  resolveCrossSessionSearchScope,
  resolveDeviceFilter,
  type Conversation,
} from '../lib/conversationList';
import {
  buildGroupedSidebarEntries, resolveConversationGroupId,
  sidebarGroupedEntryKey,
  type SidebarGroupedEntry,
} from '../lib/sidebarSessionGroups';
import { useSidebarSessionGroups } from '../hooks/useSidebarSessionGroups';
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
import { useSidebarBatchState } from '../state/useSidebarBatchState';
import { useRemoteSessionPins } from '../state/useRemoteSessionPins';
import { useStreamingReply } from '../state/ephemeralStores';
import { registerOverlayBackHandler } from '../utils/overlayBackStack';
import { openSidebarConversation, type SidebarOpenSessionDeps } from '../state/sidebarSessionOpen';
import { countNativeApprovalsBySession, getNativeApprovalsList } from '../state/nativeApprovalStore';
import {
  extractSidebarAgentHubSlice,
  extractSidebarProductSlice,
  type SidebarAgentHubSlice,
  type SidebarProductSlice,
} from '../state/sidebarStoreSlice';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { intentPreloadHandlers, preloadAgentHubMain, preloadCommandPalette } from '../utils/viewPreloader';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import { IconClose, IconMonitor, IconSearch } from './Icons';
import { supportsCrossSessionSearch, type SessionSearchHit } from '../state/sessionSearchClient';
import { SidebarAttentionStrip } from './SidebarAttentionStrip';
import { SidebarBatchBar } from './SidebarBatchBar';
import { SidebarGroupDialog } from './SidebarGroupDialog';
import { SidebarGroupHeaderRow, SidebarTabActionBar } from './SidebarGroupSection';
import { collectWorkspaceSearchOptions, SidebarSearchHits } from './SidebarSearchHits';
import { SidebarClusterRow, SidebarSessionRow } from './SidebarSessionRow';
import { SidebarStatusBanner } from './SidebarStatusBanner';
import { SidebarVirtualList } from './SidebarVirtualList';

const PAGE_SIZE = 24;
const EXPAND_ALL_AFTER_CLICKS = 2;

export function shouldOfferExpandAllOnly(expandClicks: number, remaining: number, pageSize = PAGE_SIZE): boolean {
  return remaining > 0 && (expandClicks >= EXPAND_ALL_AFTER_CLICKS || remaining <= pageSize);
}

export interface SidebarAgentHubPanelProps {
  store?: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  productSlice?: SidebarProductSlice;
  agentHubSlice?: SidebarAgentHubSlice;
  onSearch?: (open: boolean) => void;
  openContextSidebar?: OsmatProductStore['openContextSidebar'];
  isMobile?: boolean;
  hidden?: boolean;
  onOpenLocalSession?: (sessionId: string) => void;
  onOpenLocalSessionEntry?: (sessionId: string, entryId?: string, query?: string) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onOpenAuthSettings?: () => void;
  onForkSession?: (sessionId: string) => void;
}

export const SidebarAgentHubPanel = memo(function SidebarAgentHubPanel({
  store,
  agentHub,
  productSlice,
  agentHubSlice,
  onSearch,
  openContextSidebar = store?.openContextSidebar,
  isMobile = false,
  hidden = false,
  onOpenLocalSession,
  onOpenLocalSessionEntry,
  onOpenRemoteSession,
  onOpenAuthSettings,
  onForkSession,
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
  const { sessionSearchQuery: searchQuery, setSessionSearchQuery: setSearchQuery } = product;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const resetListSelection = () => {
    setVisibleCount(PAGE_SIZE);
    setExpandClicks(0);
    setBatchSelectedKeys((prev) => (prev.size === 0 ? prev : new Set()));
    if (treeRef.current) treeRef.current.scrollTop = 0;
  };
  const searchInputRef = useRef<HTMLButtonElement>(null);
  const showArchived = product.sessionFilter === 'archived';
  const showPinned = product.sessionFilter === 'pinned';
  const activeArchiveTab: 'all' | 'pinned' | 'archived' = showArchived ? 'archived' : showPinned ? 'pinned' : 'all';
  const selectArchiveTab = (next: 'all' | 'pinned' | 'archived') => {
    product.setSessionFilter(next);
    resetListSelection();
  };
  const [batchMode, setBatchMode] = useState<boolean>(false);
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedOverrides, setExpandedOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const archiveStore = useArchivedRemoteSessions();
  const { isPinned, togglePin } = useRemoteSessionPins(product.pushToast, isEn);
  const replying = useStreamingReply(product.streamingSessionId);
  const localActivity = product.streamingActivity ?? (replying ? 'reply' : undefined);
  const sessionGroups = product.sessionGroups ?? [];
  const groupCtl = useSidebarSessionGroups({
    groups: sessionGroups,
    sessions: product.sessions,
    isEn,
    updateSettings: product.updateSettings,
    assignSessionGroup: product.assignSessionGroup,
    pushToast: product.pushToast,
  });
  const undoStackRef = useRef<ArchiveUndoEntry[]>([]);
  const lastLocalRunnerIdRef = useRef<string | undefined>(undefined);
  const treeRef = useRef<HTMLElement | null>(null);
  const prevSearchQueryRef = useRef(searchQuery);
  useEffect(() => {
    if (prevSearchQueryRef.current === searchQuery) return;
    prevSearchQueryRef.current = searchQuery;
    resetListSelection();
  }, [searchQuery]);
  useEffect(() => {
    undoStackRef.current.length = 0;
    lastLocalRunnerIdRef.current = undefined;
    setSelectedRunnerId('all');
    setSelectedAgentId('all');
    setRenamingId(null);
    resetListSelection();
    setBatchMode(false);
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
  const nativeApprovalCounts = useMemo(
    () => countNativeApprovalsBySession(getNativeApprovalsList(product)),
    [product.pendingApprovals, product.pendingApproval],
  );
  const prevConversationsMapRef = useRef<Map<string, Conversation>>(new Map());
  const reconciledConversations = useMemo(
    () =>
      reconcileConversations(
        prevConversationsMapRef.current,
        combineConversations(
          product.sessions, remote.items, localRunner,
          product.streamingSessionId, nativeApprovalCounts, isEn,
        ).map((item) => {
          const label = runnerLabels.get(item.runnerId);
          return label && label !== item.runnerLabel ? { ...item, runnerLabel: label } : item;
        }),
      ),
    [product.sessions, remote.items, localRunner, product.streamingSessionId, nativeApprovalCounts, isEn, runnerLabels],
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
    () => partitionConversationsByTab(conversations, isRemoteArchived, isPinned),
    [conversations, isRemoteArchived, isPinned],
  );
  const pinned = useMemo(() => new Set(partitioned.pinned), [partitioned]);
  const tabPool = showArchived ? partitioned.archived : showPinned ? partitioned.pinned : partitioned.active;
  const model = useMemo(
    () => filterConversations(tabPool, device, selectedAgentId, deferredSearchQuery, isEn),
    [tabPool, device, selectedAgentId, deferredSearchQuery, isEn],
  );
  const groupedModel = useMemo(
    () => buildGroupedSidebarEntries({
      items: model.items,
      pinned,
      groups: sessionGroups,
      collapsedGroupIds: groupCtl.collapsedIds,
      getRemoteGroupId: groupCtl.remoteGroups.getGroupId,
      batchMode,
      searchQuery: deferredSearchQuery,
      showArchived,
      isEn,
    }),
    [model.items, pinned, sessionGroups, groupCtl.collapsedIds, groupCtl.remoteGroups.getGroupId, batchMode, deferredSearchQuery, showArchived, isEn],
  );
  const displayedPool = groupedModel.entries;
  const activeFiltered = useMemo(
    () => (!showArchived && !showPinned
      ? model.items
      : filterConversations(partitioned.active, device, selectedAgentId, deferredSearchQuery, isEn).items),
    [showArchived, showPinned, model.items, partitioned.active, device, selectedAgentId, deferredSearchQuery, isEn],
  );
  const hasPinnedItems = useMemo(
    () => activeFiltered.some((item) => pinned.has(item)),
    [activeFiltered, pinned],
  );
  const visibleItems = useMemo(() => displayedPool.slice(0, visibleCount), [displayedPool, visibleCount]);
  const visibleBatchConversations = useMemo(
    () => batchMode
      ? visibleItems.filter((entry): entry is Conversation => entry.kind !== 'group-header' && entry.kind !== 'cluster')
      : [],
    [batchMode, visibleItems],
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

  const {
    batchDeleting,
    batchPressGuard,
    resetBatchState,
    selection: batchSelection,
    toggleBatchMode,
    toggleBatchKey,
    toggleAllVisibleBatch,
    handleApplyBatchArchive,
    handleApplyBatchDelete,
  } = useSidebarBatchState({
    batchMode,
    setBatchMode,
    batchSelectedKeys,
    setBatchSelectedKeys,
    poolItems: model.items,
    visibleCount,
    visibleItems: visibleBatchConversations,
    archiveControllerRef,
    scopeResetKey: `${archiveStore.scope}|${hub.endpointKey ?? ''}|${product.gatewayBaseUrl}`,
  });
  useEffect(() => {
    if (!batchMode) return;
    if (hidden) {
      if (!batchDeleting) resetBatchState();
      return;
    }
    return registerOverlayBackHandler(() => toggleBatchMode());
  }, [batchMode, batchDeleting, hidden, resetBatchState, toggleBatchMode]);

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

  const handleOpenSubagents = useCallback((parentKey: string) => {
    triggerTactileFeedback('tick');
    if (isMobile) product.setDrawerOpen(false);
    openContextSidebar?.('subagents', parentKey);
  }, [isMobile, openContextSidebar, product.setDrawerOpen]);

  const handleOpenItem = useCallback((item: Conversation) => {
    openSidebarConversation(item, openDepsRef.current, toggleBatchKey);
  }, [toggleBatchKey]);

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

  const rowDeps = { hub, product, localRunnerId: localRunner?.id, isEn };
  const rowDepsRef = useRef(rowDeps);
  rowDepsRef.current = rowDeps;
  const readPreview = useCallback(() => {
    const current = rowDepsRef.current;
    return {
      local: current.product.getPreviewContext?.(),
      localRunnerId: current.localRunnerId,
      active: current.hub.getActiveRemoteExportContext?.(),
    };
  }, []);

  const handleExportRemote = useCallback((item: AgentHubSidebarItem, action: SessionExportAction) => {
    const { hub: curHub, product: { pushToast }, isEn: curIsEn } = rowDepsRef.current;
    const activeCtx = curHub.getActiveRemoteExportContext?.();
    const bound = item.boundSession ?? (item.hubSessionId ? curHub.sessions.find(s => s.runnerId === item.runnerId && s.hubSessionId === item.hubSessionId) : undefined);
    return import('../lib/sessionExport').then(({ runRemoteSessionExport }) => runRemoteSessionExport(action, {
      session: bound ?? null, runnerId: item.runnerId, runnerOnline: item.runnerOnline,
      runners: curHub.runners, sessions: curHub.sessions, verifiedLocalRunnerId: curHub.verifiedLocalRunnerId,
      activeTarget: activeCtx?.activeTarget ?? curHub.activeTarget, activeItems: activeCtx?.activeItems,
      activePlanSteps: activeCtx?.activePlanSteps, streamConnected: curHub.streamConnected,
      pushToast, isEn: curIsEn,
    }));
  }, []);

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

  const handleApplyBatchMoveToGroup = useCallback(async (groupId: string | null) => {
    if (batchDeleting || batchSelection.selectedItems.length === 0) return;
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
    await groupCtl.moveConversationsBatch(batchSelection.selectedItems, groupId);
  }, [batchDeleting, batchSelection.selectedItems, groupCtl, setBatchMode, setBatchSelectedKeys]);

  const searchScope = useMemo(
    () => resolveCrossSessionSearchScope({
      device,
      localRunnerId: localRunner?.id,
      selectedAgentId,
      tabPool,
    }),
    [device, localRunner?.id, selectedAgentId, tabPool],
  );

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

  return (
    <div className="ah-sb-panel" {...batchPressGuard}>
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
                  resetListSelection();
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
                resetListSelection();
              }}
            />
          </div>
        ) : null}

        <div className="ah-sb-search-box">
          <span className="ah-sb-lead-slot" aria-hidden="true">
            <IconSearch size={13} className="ah-sb-search-icon" />
          </span>
          <button
            ref={searchInputRef}
            type="button"
            className="ah-sb-open-search"
            {...intentPreloadHandlers(preloadCommandPalette)}
            onClick={() => {
              if (isMobile) product.setDrawerOpen(false);
              (onSearch ?? store?.setCommandPaletteOpen)?.(true);
            }}
            title={t.searchShortcut}
          >{searchQuery || (isEn ? 'Search chats and messages' : '搜索会话和消息')}</button>
          {searchQuery ? (
            <button
              type="button"
              className="remote-search-clear"
              aria-label={isEn ? 'Clear search' : '清空搜索'}
              onClick={() => {
                setSearchQuery('');
                setExpandedOverrides(new Map());
                resetListSelection();
                searchInputRef.current?.focus({ preventScroll: true });
              }}
            >
              <IconClose size={11} />
            </button>
          ) : null}
        </div>

        {SidebarTabActionBar({
          isEn, activeTab: activeArchiveTab, activeCount: activeFiltered.length,
          hasPinnedItems, showPinned,
          batchMode, batchDeleting, selectedCount: batchSelection.selectedCount,
          filterAllLabel: t.filterAll, filterPinnedLabel: t.filterPinned, filterArchivedLabel: t.filterArchived,
          onSelectTab: selectArchiveTab,
          onFinishBatch: () => toggleBatchMode(),
        })}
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
                hasActiveRetry: hub.hasActiveRetry,
                batchMode,
                batchSelectedKeys,
                renamingId,
              });
              const renderRow = (item: Conversation, taskLabel?: string) => {
                const selectionKey = conversationSelectionKey(item);
                const rowState = resolveSidebarRowRenderState(item, selectionKey, rowCtx);
                return (
                  <SidebarSessionRow
                    key={selectionKey}
                    item={item}
                    taskLabel={taskLabel}
                    activity={item.kind === 'local'
                      ? item.session.sessionId === product.streamingSessionId ? localActivity : undefined
                      : rowState.selectedChildKey || (item.runnerId === hub.activeTarget?.runnerId && item.hubSessionId === hub.activeTarget.hubSessionId)
                        ? hub.activeActivity : undefined}
                    isSelected={rowState.isSelected}
                    isChecked={rowState.isChecked}
                    reconnecting={rowState.reconnecting}
                    isRenaming={rowState.isRenaming}
                    batchMode={batchMode}
                    showArchived={showArchived}
                    showDeviceTagOnRow={showDeviceTagOnRow}
                    isEn={isEn}
                    filterPinnedLabel={t.filterPinned}
                    pinned={pinned.has(item)}
                    onTogglePin={togglePin}
                    onStartBatch={toggleBatchMode}
                    localActions={localActions}
                    selectedChildKey={rowState.selectedChildKey}
                    onOpenSubagents={handleOpenSubagents}
                    onOpen={handleOpenItem}
                    onWarm={scheduleWarm}
                    onCancelWarm={cancelWarm}
                    readPreview={hidden || isMobile ? undefined : readPreview}
                    onForkSession={onForkSession}
                    onToggleArchive={handleToggleSingleArchive} onExportRemote={handleExportRemote}
                    groups={sessionGroups}
                    currentGroupId={resolveConversationGroupId(item, groupCtl.validGroupIds, groupCtl.remoteGroups.getGroupId)}
                    onMoveToGroup={groupCtl.moveConversationToGroup}
                    onCreateGroupForItem={groupCtl.openCreateDialog}
                    onStartRename={handleStartRename} onCloseRename={handleCloseRename}
                  />
                );
              };
              const renderEntry = (entry: SidebarGroupedEntry) => {
                if (entry.kind === 'group-header') {
                  return (
                    <SidebarGroupHeaderRow
                      key={entry.key} entry={entry} isEn={isEn}
                      onToggleCollapse={(gid) => { triggerTactileFeedback('tick'); groupCtl.toggleGroupCollapsed(gid); }}
                      onRenameGroup={groupCtl.openRenameDialog}
                      onReorderGroup={(gid, dir) => { void groupCtl.reorderGroup(gid, dir); }}
                      onDeleteGroup={groupCtl.openDeleteDialog}
                    />
                  );
                }
                if (entry.kind !== 'cluster') return renderRow(entry);
                const selected = entry.members.find(member =>
                  resolveSidebarRowRenderState(member, conversationSelectionKey(member), rowCtx).isSelected);
                const expanded = expandedOverrides.get(entry.key) ?? Boolean(selected || deferredSearchQuery.trim());
                return (
                  <SidebarClusterRow key={entry.key} group={entry} selected={selected} expanded={expanded}
                    isEn={isEn} showDevice={showDeviceTagOnRow} showArchived={showArchived}
                    onToggle={handleToggleExpandParent} renderRow={renderRow} />
                );
              };
              return (
                <SidebarVirtualList
                  items={visibleItems}
                  getKey={sidebarGroupedEntryKey}
                  scrollContainerRef={treeRef}
                  renderItem={renderEntry}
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
                query={searchQuery} connectionMode={product.connectionMode}
                activeSessionId={product.activeSessionId} activeJumpEntryId={product.searchJumpEntryId}
                hasMetadataMatches={visibleItems.length > 0} allowedSessionIds={searchScope.allowedSessionIds ?? undefined}
                includeArchived={showArchived} workspaces={collectWorkspaceSearchOptions(product.sessions)}
                groups={sessionGroups.length > 0 ? sessionGroups.map((g) => ({ value: g.id, label: g.name })) : undefined}
                scopeHint={searchScopeHint} isEn={isEn} onSelectHit={handleSelectSearchHit}
              />
            ) : null}
          </div>
        )}
        <SidebarStatusBanner
          error={hub.error} gatewayPhase={hub.gatewayPhase} isEn={isEn} onSignIn={onOpenAuthSettings}
          onRetry={hub.refreshSnapshot ? () => void hub.refreshSnapshot?.({ forceHello: true }) : undefined}
        />
      </nav>
      {batchMode && (
        <SidebarBatchBar
          isEn={isEn} showArchived={showArchived} visibleCount={visibleBatchConversations.length}
          selectedCount={batchSelection.selectedCount} localSelectedCount={batchSelection.localSelectedCount}
          remoteSelectedCount={batchSelection.remoteSelectedCount} allVisibleSelected={batchSelection.allVisibleSelected}
          selectedItems={batchSelection.selectedItems} deleting={batchDeleting}
          groups={sessionGroups} onApplyBatchMoveToGroup={(gid) => { void handleApplyBatchMoveToGroup(gid); }}
          onCreateGroupForBatch={() => { groupCtl.openCreateDialogForBatch(batchSelection.selectedItems); }}
          onToggleSelectAll={toggleAllVisibleBatch} onApplyArchive={() => { void handleApplyBatchArchive(); }}
          onConfirmDelete={handleApplyBatchDelete}
        />
      )}
      <SidebarGroupDialog
        dialog={groupCtl.dialog} groups={sessionGroups} isEn={isEn}
        onClose={groupCtl.closeDialog} onCreate={groupCtl.submitCreateGroup}
        onRename={groupCtl.submitRenameGroup} onDelete={groupCtl.confirmDeleteGroup}
      />
    </div>
  );
});

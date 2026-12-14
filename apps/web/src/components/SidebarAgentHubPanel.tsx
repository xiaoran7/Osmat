/**
 * Osmat v2.7.4 — Dedicated AgentHub Mode Left Sidebar (`SidebarAgentHubPanel.tsx`).
 * - Full-width visually aligned controls (device select, agent select, search, archive/batch bar).
 * - Non-destructive persistent session archive & batch archive (files untouched on disk).
 * - Clean separation between active running sessions and the currently selected session.
 * Author: Tanner
 */
import { memo, useMemo, useState } from 'react';
import { useI18n } from '../i18n/messages';
import {
  buildAgentHubSidebarModel,
  type AgentHubSidebarItem,
} from '../lib/agenthubSessionTree';
import { formatAgentHubBannerError } from '../lib/agenthubWorkspaceFormat';
import { useArchivedRemoteSessions } from '../state/archivedSessionsStore';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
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
  IconSliders,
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
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}

export const SidebarAgentHubPanel = memo(function SidebarAgentHubPanel({
  store,
  agentHub,
  isMobile = false,
  onOpenRemoteSession,
}: SidebarAgentHubPanelProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [selectedRunnerId, setSelectedRunnerId] = useState<string>('');
  const [selectedAgentId, setSelectedAgentId] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const resetPagination = () => {
    setVisibleCount(PAGE_SIZE);
    setExpandClicks(0);
  };
  const [showArchived, setShowArchived] = useState<boolean>(false);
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

  const model = useMemo(
    () =>
      buildAgentHubSidebarModel({
        runners: sortedRunners,
        sessions: agentHub.sessions,
        selectedRunnerId,
        selectedAgentId,
        searchQuery,
        pendingCountForSession: agentHub.pendingCountForSession,
        activeTarget: agentHub.activeTarget,
        isEn,
      }),
    [agentHub.activeTarget, agentHub.pendingCountForSession, agentHub.sessions, isEn, searchQuery, selectedAgentId, selectedRunnerId, sortedRunners],
  );

  const { activeItemsList, archivedItemsList } = useMemo(() => {
    const active: AgentHubSidebarItem[] = [];
    const archived: AgentHubSidebarItem[] = [];
    for (const item of model.items) {
      if (archiveStore.isArchived(item)) archived.push(item);
      else active.push(item);
    }
    return { activeItemsList: active, archivedItemsList: archived };
  }, [archiveStore, model.items]);

  const displayedPool = showArchived ? archivedItemsList : activeItemsList;

  const deviceOptions = useMemo<CdsSelectOption[]>(() => {
    const opts: CdsSelectOption[] = [];
    if (sortedRunners.length > 1) {
      const anyOnline = agentHub.onlineRunners.length > 0;
      opts.push({
        value: 'all',
        label: isEn
          ? `All Workstations (${agentHub.onlineRunners.length}/${sortedRunners.length})`
          : `全部工作站 (${agentHub.onlineRunners.length}/${sortedRunners.length})`,
        icon: <span className={`remote-status-dot ${anyOnline ? 'online' : ''}`} />,
      });
    }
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
    return opts;
  }, [agentHub.onlineRunners.length, isEn, sortedRunners]);

  const agentSelectOptions = useMemo<CdsSelectOption[]>(
    () =>
      model.agentOptions.map((opt) => ({
        value: opt.id,
        label: `${opt.label} (${opt.count})`,
        icon: opt.id === 'all' ? <IconMonitor size={14} /> : <AgentHubBrandIcon agent={opt.id} size={14} />,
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

  const handleOpenItem = async (item: AgentHubSidebarItem) => {
    if (batchMode) {
      triggerTactileFeedback('tick');
      toggleBatchKey(item.key);
      return;
    }
    if (!item.canOpen) return;
    triggerTactileFeedback('tick');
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

  const handleToggleSingleArchive = (item: AgentHubSidebarItem) => {
    triggerTactileFeedback('tick');
    if (showArchived) {
      archiveStore.unarchiveOne(item);
      store.pushToast(isEn ? 'Session restored to list' : '已恢复显示该会话');
    } else {
      archiveStore.archiveOne(item);
      store.pushToast(isEn ? 'Session archived (files untouched)' : '已归档会话（原文件未改动）');
    }
  };

  const handleApplyBatchArchive = () => {
    const picked = displayedPool.filter((it) => batchSelectedKeys.has(it.key));
    if (picked.length === 0) return;
    triggerTactileFeedback('confirm');
    if (showArchived) {
      const count = archiveStore.unarchiveMany(picked);
      store.pushToast(isEn ? `Restored ${count} session(s)` : `已批量恢复 ${count} 个会话`);
    } else {
      const count = archiveStore.archiveMany(picked);
      store.pushToast(
        isEn ? `Archived ${count} session(s) (files untouched)` : `已批量归档 ${count} 个会话（原文件未改动）`,
      );
    }
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
  };

  if (!agentHub.configured) {
    return (
      <div className="ah-sb-panel">
        <div className="ah-sb-empty-card">
          <div className="ah-sb-empty-icon"><IconMonitor size={20} /></div>
          <strong>{isEn ? 'Connect AgentHub Gateway' : '绑定 AgentHub 网关'}</strong>
          <p>
            {isEn
              ? 'Link your AgentHub Gateway to browse PC Claude Code, Codex & Antigravity sessions right here.'
              : '绑定 AgentHub 网关后，可在此直接管理多台电脑上的 Claude Code、Codex 与 Antigravity 会话。'}
          </p>
          <button
            type="button"
            className="btn btn-compact btn-primary"
            onClick={() => {
              if (isMobile) store.setDrawerOpen(false);
              store.setSettingsOpen(true);
            }}
          >
            <IconSliders size={13} />
            <span>{isEn ? 'Configure Gateway' : '前往配置网关'}</span>
          </button>
        </div>
      </div>
    );
  }

  const visibleItems = displayedPool.slice(0, visibleCount);
  const remaining = Math.max(0, displayedPool.length - visibleItems.length);
  const firstPendingApproval = agentHub.allPendingApprovals?.[0] ?? null;
  const showDeviceTagOnRow = model.effectiveRunnerId === 'all' && sortedRunners.length > 1;
  const selectedBatchCount = visibleItems.reduce((acc, it) => acc + (batchSelectedKeys.has(it.key) ? 1 : 0), 0);
  const allVisibleSelected = visibleItems.length > 0 && selectedBatchCount === visibleItems.length;

  return (
    <div className="ah-sb-panel">
      {/* 1. Full-Width Symmetrical Filter Controls */}
      <div className="ah-sb-controls">
        <div className="ah-sb-device-bar">
          {sortedRunners.length === 0 ? (
            <div className="ah-sb-single-device">
              <span className="remote-status-dot" />
              <span className="ah-sb-device-name">
                {agentHub.loading
                  ? (isEn ? 'Syncing workstations…' : '正在同步工作站…')
                  : (isEn ? 'No workstation connected' : '暂无已连接工作站')}
              </span>
            </div>
          ) : (
            <div className="ah-sb-device-select">
              <CdsSelect
                label={isEn ? 'Select workstation' : '选择工作站'}
                variant="compact"
                matchTriggerWidth
                value={model.effectiveRunnerId}
                options={deviceOptions}
                onChange={(val) => {
                  setSelectedRunnerId(val);
                  setSelectedAgentId('all');
                  resetPagination();
                  setBatchSelectedKeys(new Set());
                }}
              />
            </div>
          )}
        </div>

        {model.agentOptions.length > 2 ? (
          <div className="ah-sb-agent-select">
            <CdsSelect
              label={isEn ? 'Filter by Agent' : '按 Agent 筛选'}
              variant="compact"
              matchTriggerWidth
              value={model.agentOptions.some((o) => o.id === selectedAgentId) ? selectedAgentId : 'all'}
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
            }}
            placeholder={isEn ? 'Filter sessions, agent, folder…' : '筛选会话、Agent 或目录…'}
            aria-label={isEn ? 'Filter AgentHub sessions' : '筛选 AgentHub 会话'}
          />
          {searchQuery ? (
            <button
              type="button"
              className="remote-search-clear"
              aria-label={isEn ? 'Clear search' : '清空搜索'}
              onClick={() => setSearchQuery('')}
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
              aria-selected={!showArchived}
              className={`ah-sb-archive-tab${!showArchived ? ' active' : ''}`}
              onClick={() => {
                setShowArchived(false);
                setBatchSelectedKeys(new Set());
                resetPagination();
              }}
            >
              <span>{isEn ? 'Active' : '全部'}</span>
              <span className="tabular">{activeItemsList.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={showArchived}
              className={`ah-sb-archive-tab${showArchived ? ' active' : ''}`}
              onClick={() => {
                setShowArchived(true);
                setBatchSelectedKeys(new Set());
                resetPagination();
              }}
            >
              <IconArchive size={11} />
              <span>{isEn ? 'Archived' : '已归档'}</span>
              {archivedItemsList.length > 0 ? <span className="tabular">{archivedItemsList.length}</span> : null}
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
      <nav className="remote-session-tree ah-sb-tree" aria-label="AgentHub 会话列表">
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

        {agentHub.loading && model.items.length === 0 ? (
          <div className="ah-sb-loading-hint">
            <span className="remote-session-shimmer-label">
              {isEn ? 'Loading workstation sessions…' : '正在同步工作站会话…'}
            </span>
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="remote-workspace-empty-hint" style={{ padding: '14px 8px', lineHeight: 1.6 }}>
            {showArchived
              ? (isEn ? 'No archived sessions yet. Archived items stay hidden here without modifying local files.' : '暂无已归档会话。归档仅在前端隐藏，不会改动原文件。')
              : model.totalUnfilteredCount === 0
                ? (isEn
                    ? 'No remote sessions yet. Click "New Chat" above and pick a workstation in the composer.'
                    : '暂无远端会话，点击上方「新建对话」并在输入框顶部选择电脑工作站发起。')
                : (isEn ? 'No sessions match current filter.' : '当前筛选条件下没有匹配的会话。')}
          </div>
        ) : (
          <div className="ah-sb-list">
            {visibleItems.map((item) => {
              const activeSess = agentHub.activeSession;
              const isSelected = Boolean(
                !batchMode &&
                  ((item.kind === 'bound' &&
                    item.hubSessionId &&
                    agentHub.activeTarget?.runnerId === item.runnerId &&
                    agentHub.activeTarget?.hubSessionId === item.hubSessionId) ||
                    (item.providerSessionId &&
                      activeSess?.runnerId === item.runnerId &&
                      activeSess?.providerSessionId &&
                      activeSess.providerSessionId.toLowerCase() === item.providerSessionId.toLowerCase())),
              );
              const isChecked = batchMode && batchSelectedKeys.has(item.key);
              const isRunning = !showArchived && item.status.dotClass === 'running';
              const isLiveItem = !showArchived && (item.status.dotClass === 'running' || item.status.dotClass === 'waiting');
              const showMetaRow =
                item.status.badgeKind === 'waiting' ||
                item.status.badgeKind === 'reconnecting' ||
                showDeviceTagOnRow;
              return (
                <div key={item.key} className="ah-tree-slot">
                  <div
                    className={`ah-tree-row${isSelected ? ' selected' : ''}${isChecked ? ' is-batch-checked' : ''}${isLiveItem ? ' is-live-active' : ''}${item.pendingCount > 0 ? ' has-pending' : ''}`}
                  >
                    <button
                      type="button"
                      className="ah-tree-row-main"
                      disabled={!batchMode && !item.canOpen}
                      aria-pressed={batchMode ? isChecked : undefined}
                      title={!batchMode && !item.canOpen ? (isEn ? 'Active on PC (preview unavailable)' : '电脑端运行中（暂不支持预览）') : undefined}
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
                            {item.status.badgeKind === 'waiting' ? (
                              <span className="ah-tree-badge is-waiting">{item.status.badgeLabel}</span>
                            ) : item.status.badgeKind === 'reconnecting' ? (
                              <span className="ah-tree-badge is-reconnecting">{item.status.badgeLabel}</span>
                            ) : null}
                            {showDeviceTagOnRow ? (
                              <span className="ah-tree-tag">{item.runnerLabel}</span>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                    </button>

                    {!batchMode ? (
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
                          title={showArchived ? (isEn ? 'Restore to list' : '取消归档') : (isEn ? 'Archive (hide without deleting files)' : '归档（仅前端隐藏，不动文件）')}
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
      </nav>
    </div>
  );
});

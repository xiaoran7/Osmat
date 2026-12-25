import { memo } from 'react';
import type { AgentHubSidebarItem, AgentHubSidebarSubItem } from '../lib/agenthubSessionTree';
import { conversationSelectionKey, type Conversation } from '../lib/conversationList';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { IconArchive, IconCheck, IconChevronRight, IconRestore } from './Icons';
import { LocalSessionActions, SessionRenameInput, type LocalSessionStoreActions } from './LocalSessionActions';

export interface SidebarSessionRowProps {
  item: Conversation;
  isSelected: boolean;
  isChecked: boolean;
  reconnecting: boolean;
  isRenaming: boolean;
  batchMode: boolean;
  showArchived: boolean;
  showDeviceTagOnRow: boolean;
  isEn: boolean;
  filterPinnedLabel: string;
  localActions: LocalSessionStoreActions;
  isExpanded?: boolean;
  selectedChildKey?: string | null;
  onToggleExpand?: (parentKey: string, nextExpanded: boolean) => void;
  onOpenSubagent?: (sub: AgentHubSidebarSubItem) => void;
  onOpen: (item: Conversation) => void;
  onWarm: (item: Conversation, immediate?: boolean) => void;
  onCancelWarm: () => void;
  onToggleArchive: (item: AgentHubSidebarItem) => void;
  onStartRename: (sessionId: string) => void;
  onCloseRename: () => void;
}

export const SidebarSessionRow = memo(function SidebarSessionRow({
  item,
  isSelected,
  isChecked,
  reconnecting,
  isRenaming,
  batchMode,
  showArchived,
  showDeviceTagOnRow,
  isEn,
  filterPinnedLabel,
  localActions,
  isExpanded = false,
  selectedChildKey = null,
  onToggleExpand,
  onOpenSubagent,
  onOpen,
  onWarm,
  onCancelWarm,
  onToggleArchive,
  onStartRename,
  onCloseRename,
}: SidebarSessionRowProps) {
  const isRunning = !showArchived && !reconnecting && item.status.dotClass === 'running';
  const isLiveItem = !showArchived && (item.status.dotClass === 'running' || item.status.dotClass === 'waiting');
  const pinned = item.kind === 'local' && item.session.pinned;
  const childItems = item.kind !== 'local' ? (item.childItems ?? []) : [];
  const hasChildren = childItems.length > 0;
  const runningChildCount = hasChildren
    ? childItems.filter((c) => c.status.dotClass === 'running' || c.status.dotClass === 'waiting').length
    : 0;
  const hasSelectedChild = Boolean(selectedChildKey);
  const showMetaRow = pinned || reconnecting ||
    item.status.badgeKind === 'waiting' ||
    item.status.badgeKind === 'reconnecting' ||
    showDeviceTagOnRow ||
    hasChildren;

  return (
    <div className="ah-tree-slot">
      <div
        className={`ah-tree-row${isSelected ? ' selected' : ''}${hasSelectedChild && !isSelected ? ' has-selected-child' : ''}${isChecked ? ' is-batch-checked' : ''}${isLiveItem ? ' is-live-active' : ''}${item.pendingCount > 0 ? ' has-pending' : ''}`}
      >
        {item.kind === 'local' && isRenaming ? (
          <SessionRenameInput session={item.session} store={localActions} onClose={onCloseRename} />
        ) : (
          <button
            type="button"
            className="ah-tree-row-main"
            aria-current={isSelected ? 'page' : undefined}
            disabled={!batchMode && !item.canOpen}
            aria-pressed={batchMode ? isChecked : undefined}
            title={!batchMode && !item.canOpen ? (isEn ? 'Active on PC (preview unavailable)' : '电脑端运行中（暂不支持预览）') : undefined}
            onPointerEnter={(e) => { if (e.pointerType !== 'touch') onWarm(item, false); }}
            onPointerLeave={onCancelWarm}
            onFocus={() => onWarm(item, false)}
            onBlur={onCancelWarm}
            onClick={() => onOpen(item)}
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
                  {pinned ? <span className="ah-tree-tag">{filterPinnedLabel}</span> : null}
                  {item.status.badgeKind === 'waiting' ? (
                    <span className="ah-tree-badge is-waiting">{item.status.badgeLabel}</span>
                  ) : reconnecting || item.status.badgeKind === 'reconnecting' ? (
                    <span className="ah-tree-badge is-reconnecting">{reconnecting ? (isEn ? 'Reconnecting' : '重连中') : item.status.badgeLabel}</span>
                  ) : null}
                  {showDeviceTagOnRow ? (
                    <span className="ah-tree-tag">{item.runnerLabel}</span>
                  ) : null}
                  {hasChildren ? (
                    <span className={`ah-tree-tag tabular${runningChildCount > 0 ? ' is-sub-live' : ''}`}>
                      {runningChildCount > 0
                        ? (isEn ? `${childItems.length} sub · ${runningChildCount} live` : `${childItems.length} 子代理 · ${runningChildCount} 运行中`)
                        : (isEn ? `${childItems.length} subagents` : `${childItems.length} 子代理`)}
                    </span>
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
          <LocalSessionActions session={item.session} store={localActions} onRename={() => onStartRename(item.session.sessionId)} />
        ) : !batchMode && item.kind !== 'local' ? (
          <div className="ah-tree-trailing">
            {hasChildren && onToggleExpand ? (
              <button
                type="button"
                className={`ah-tree-sub-toggle${isExpanded ? ' is-open' : ''}`}
                aria-expanded={isExpanded}
                aria-label={isExpanded
                  ? (isEn ? `Collapse ${childItems.length} subagents` : `收起 ${childItems.length} 个子代理`)
                  : (isEn ? `Expand ${childItems.length} subagents` : `展开 ${childItems.length} 个子代理`)}
                title={isExpanded ? (isEn ? 'Collapse subagents' : '收起子代理') : (isEn ? 'Expand subagents' : '展开子代理')}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleExpand(conversationSelectionKey(item), !isExpanded);
                }}
              >
                <IconChevronRight size={12} className="ah-tree-sub-caret" />
              </button>
            ) : null}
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
                onToggleArchive(item);
              }}
            >
              {showArchived ? <IconRestore size={12} /> : <IconArchive size={12} />}
            </button>
          </div>
        ) : null}
      </div>

      {hasChildren && isExpanded && !batchMode ? (
        <div className="ah-tree-sublist" role="group" aria-label={isEn ? 'Subagent tasks' : '子代理任务'}>
          {childItems.map((sub) => {
            const subSelected = selectedChildKey === sub.key;
            const subRunning = !showArchived && sub.status.dotClass === 'running';
            const subWaiting = !showArchived && sub.status.dotClass === 'waiting';
            return (
              <button
                key={sub.key}
                type="button"
                className={`ah-tree-subrow${subSelected ? ' selected' : ''}${subRunning ? ' is-running' : ''}${subWaiting ? ' is-waiting' : ''}`}
                aria-current={subSelected ? 'page' : undefined}
                disabled={!sub.canOpen}
                title={sub.kindLabel ? `${sub.kindLabel} · ${sub.title}` : sub.title}
                onClick={() => onOpenSubagent?.(sub)}
              >
                <span className={`ah-tree-subdot is-${sub.status.dotClass}`} aria-hidden="true" />
                <span className="ah-tree-subcopy">
                  <span className={`ah-tree-subtitle${subRunning ? ' is-running-shimmer' : ''}`}>
                    {sub.title}
                  </span>
                  {sub.kindLabel || sub.status.badgeKind === 'waiting' || subRunning ? (
                    <span className="ah-tree-submeta">
                      {sub.kindLabel ? <span className="ah-tree-tag">{sub.kindLabel}</span> : null}
                      {subWaiting ? (
                        <span className="ah-tree-badge is-waiting">{sub.status.badgeLabel}</span>
                      ) : subRunning ? (
                        <span className="ah-tree-tag is-sub-live">{sub.status.badgeLabel}</span>
                      ) : null}
                    </span>
                  ) : null}
                </span>
                {sub.pendingCount > 0 ? (
                  <span className="ah-tree-pending-dot tabular">{sub.pendingCount}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});

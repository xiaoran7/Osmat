import { memo } from 'react';
import type { AgentHubSidebarItem } from '../lib/agenthubSessionTree';
import type { Conversation } from '../lib/conversationList';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { IconArchive, IconCheck, IconRestore } from './Icons';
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
  const showMetaRow = pinned || reconnecting ||
    item.status.badgeKind === 'waiting' ||
    item.status.badgeKind === 'reconnecting' ||
    showDeviceTagOnRow;

  return (
    <div className="ah-tree-slot">
      <div
        className={`ah-tree-row${isSelected ? ' selected' : ''}${isChecked ? ' is-batch-checked' : ''}${isLiveItem ? ' is-live-active' : ''}${item.pendingCount > 0 ? ' has-pending' : ''}`}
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
    </div>
  );
});

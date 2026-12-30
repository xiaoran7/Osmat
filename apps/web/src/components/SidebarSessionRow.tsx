import { memo, useEffect, useId, useRef, type ReactNode } from 'react';
import type { SessionGroup } from '@osmat/protocol';
import type { AgentHubSidebarItem } from '../lib/agenthubSessionTree';
import { conversationSelectionKey, type ClusterGroup, type Conversation } from '../lib/conversationList';
import { subagentLabels } from '../lib/agenthubSubagentHelpers';
import type { SessionExportAction } from '../lib/sessionExport';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { useHoverTooltip } from './HoverTooltip';
import { SessionPreview, type ReadSessionPreview } from './SessionPreview';
import { IconCheck, IconChevronRight, IconSwarm } from './Icons';
import { LocalSessionActions, SessionRenameInput, type LocalSessionStoreActions } from './LocalSessionActions';
import { RemoteSessionRowMenu } from './SessionExportMenu';
import type { TurnActivity } from '../lib/turnActivity';
import { TurnProgressIndicator } from './TurnProgressIndicator';
import { SessionUnreadDot } from '../state/sessionReadState';

export interface SidebarSessionRowProps {
  item: Conversation;
  taskLabel?: string;
  activity?: TurnActivity;
  isSelected: boolean;
  isChecked: boolean;
  reconnecting: boolean;
  isRenaming: boolean;
  batchMode: boolean;
  showArchived: boolean;
  showDeviceTagOnRow: boolean;
  isEn: boolean;
  filterPinnedLabel: string;
  pinned: boolean;
  onTogglePin: (item: AgentHubSidebarItem) => void;
  onStartBatch: (key: string) => void;
  localActions: LocalSessionStoreActions;
  selectedChildKey?: string | null;
  onOpenSubagents: (parentKey: string) => void;
  onOpen: (item: Conversation) => void;
  onWarm: (item: Conversation, immediate?: boolean) => void;
  onCancelWarm: () => void;
  readPreview?: ReadSessionPreview;
  onToggleArchive: (item: AgentHubSidebarItem) => void;
  onExportRemote?: (item: AgentHubSidebarItem, action: SessionExportAction) => void | Promise<unknown>;
  groups?: readonly SessionGroup[];
  currentGroupId?: string | null;
  onMoveToGroup?: (item: Conversation, groupId: string | null) => void;
  onCreateGroupForItem?: (item: Conversation) => void;
  onStartRename: (sessionId: string) => void;
  onCloseRename: () => void;
  onForkSession?: (sessionId: string) => void;
}

function taskCounts(items: readonly Pick<AgentHubSidebarItem, 'status'>[], isEn: boolean) {
  const running = items.filter(c => c.status.dotClass === 'running').length;
  const waiting = items.filter(c => c.status.dotClass === 'waiting').length;
  return [
    running && (isEn ? `${running} live` : `${running} 运行中`),
    waiting && (isEn ? `${waiting} waiting` : `${waiting} 待处理`),
  ].filter(Boolean).join(' · ');
}

export function SidebarClusterRow({ group, selected, expanded, isEn, showDevice, showArchived, onToggle, renderRow }: {
  group: ClusterGroup;
  selected?: AgentHubSidebarItem;
  expanded: boolean;
  isEn: boolean;
  showDevice: boolean;
  showArchived: boolean;
  onToggle: (key: string, open: boolean) => void;
  renderRow: (member: AgentHubSidebarItem, label: string) => ReactNode;
}) {
  const first = group.members[0]!;
  const labels = subagentLabels(group.members);
  const activity = showArchived ? '' : taskCounts(group.members, isEn);
  const location = [showDevice && first.runnerLabel, first.workspaceLeaf].filter(Boolean).join(' · ');
  const selectedLabel = !expanded && selected ? labels[group.members.indexOf(selected)] : '';
  const meta = [location, activity, selectedLabel].filter(Boolean).join(' · ');
  return (
    <div className="ah-tree-slot">
      <button type="button" aria-expanded={expanded} onClick={() => onToggle(group.key, !expanded)}
        className={`ah-tree-cluster${expanded ? ' is-open' : ''}${selected ? ' has-selected-child' : ''}`}>
        <span className="ah-tree-lead"><IconSwarm size={16} /></span>
        <span className="ah-tree-copy">
          <span className="ah-tree-title">{isEn ? 'Cluster tasks' : '并行任务 · Cluster'} ({group.members.length})</span>
          <span className="ah-tree-meta" title={meta || undefined}>{meta}</span>
        </span>
        <IconChevronRight size={15} className="ah-tree-sub-caret" />
      </button>
      {expanded && (
        <div className="ah-tree-sublist" role="group" aria-label="Cluster">
          {group.members.map((member, index) => renderRow(member, labels[index]!))}
        </div>
      )}
    </div>
  );
}

export const SidebarSessionRow = memo(function SidebarSessionRow({
  item,
  taskLabel,
  activity: runningTool,
  isSelected,
  isChecked,
  reconnecting,
  isRenaming,
  batchMode,
  showArchived,
  showDeviceTagOnRow,
  isEn,
  filterPinnedLabel,
  pinned,
  onTogglePin,
  onStartBatch,
  localActions,
  selectedChildKey = null,
  onOpenSubagents,
  onOpen,
  onWarm,
  onCancelWarm,
  readPreview,
  onToggleArchive,
  onExportRemote,
  groups,
  currentGroupId,
  onMoveToGroup,
  onCreateGroupForItem,
  onStartRename,
  onCloseRename,
  onForkSession,
}: SidebarSessionRowProps) {
  const { status } = item.kind === 'local' || batchMode ? item : item.ownActivity ?? item;
  const isRunning = !showArchived && !reconnecting && status.dotClass === 'running';
  const isLiveItem = !showArchived && (status.dotClass === 'running' || status.dotClass === 'waiting');
  const press = useRef<{ timer: number; left: number; top: number } | null>(null);
  const suppressClick = useRef(false);
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancelPress, [batchMode, isRenaming]);
  const parent = item.kind === 'local' ? item.mirror : item;
  const childItems = parent?.childItems ?? [];
  const activity = showArchived ? '' : taskCounts(childItems, isEn);
  const childLabel = [isEn ? `${childItems.length} subagents` : `${childItems.length} 子代理`, activity].filter(Boolean).join(' · ');
  const hasSelectedChild = Boolean(selectedChildKey);
  const rowId = useId();
  const rowRef = useRef<HTMLDivElement>(null);
  const preview = useHoverTooltip({ disabled: !readPreview || batchMode || isRenaming, openDelayMs: 240, closeDelayMs: 140 });
  const progress = isRunning && !isRenaming && (
    <TurnProgressIndicator activity={hasSelectedChild ? undefined : runningTool} isEn={isEn} fallback={status.badgeLabel} />
  );
  const showMetaRow = pinned || reconnecting ||
    status.badgeKind === 'waiting' ||
    status.badgeKind === 'reconnecting' ||
    (showDeviceTagOnRow && !taskLabel);

  return (
    <div className="ah-tree-slot">
      <div
        ref={rowRef}
        onPointerEnter={preview.triggerProps.onPointerEnter}
        onPointerLeave={preview.triggerProps.onPointerLeave}
        onPointerDownCapture={preview.closeImmediately}
        className={`ah-tree-row${isSelected ? ' selected' : ''}${hasSelectedChild && !isSelected ? ' has-selected-child' : ''}${isChecked ? ' is-batch-checked' : ''}${isLiveItem ? ' is-live-active' : ''}`}
      >
        {item.kind === 'local' && isRenaming ? (
          <SessionRenameInput session={item.session} store={localActions} onClose={onCloseRename} />
        ) : (
          <button
            id={rowId}
            type="button"
            className="ah-tree-row-main"
            aria-labelledby={progress && !batchMode ? `${rowId}-copy ${rowId}-progress` : undefined}
            aria-describedby={preview.open ? `${rowId}-preview` : undefined}
            aria-description={!batchMode && !item.canOpen ? (isEn ? 'Active on PC (preview unavailable)' : '电脑端运行中（暂不支持预览）') : undefined}
            aria-current={isSelected ? 'page' : undefined}
            aria-disabled={!batchMode && !item.canOpen || undefined}
            aria-pressed={batchMode ? isChecked : undefined}
            aria-keyshortcuts={batchMode ? undefined : 'Shift+Space'}
            onPointerEnter={event => { if (event.pointerType !== 'touch') onWarm(item, false); }}
            onPointerDown={event => {
              cancelPress();
              suppressClick.current = false;
              if (batchMode || !event.isPrimary || event.button !== 0) return;
              press.current = {
                left: event.clientX, top: event.clientY,
                timer: window.setTimeout(() => {
                  press.current = null;
                  onCancelWarm();
                  onStartBatch(conversationSelectionKey(item));
                }, 480),
              };
            }}
            onPointerMove={event => {
              const start = press.current;
              if (start && Math.hypot(event.clientX - start.left, event.clientY - start.top) > 8) {
                cancelPress();
                suppressClick.current = true;
              }
            }}
            onPointerCancel={cancelPress}
            onPointerUp={cancelPress}
            onPointerLeave={() => { cancelPress(); onCancelWarm(); }}
            onContextMenu={event => event.preventDefault()}
            onKeyDown={event => {
              if (!batchMode && event.shiftKey && event.key === ' ' && !event.repeat) {
                event.preventDefault();
                onStartBatch(conversationSelectionKey(item));
              }
            }}
            onFocus={event => { onWarm(item, false); preview.triggerProps.onFocus(event); }}
            onBlur={() => { cancelPress(); onCancelWarm(); preview.triggerProps.onBlur(); }}
            onClick={event => {
              preview.closeImmediately();
              if (!suppressClick.current || !event.detail) onOpen(item);
              suppressClick.current = false;
            }}
          >
            {batchMode ? (
              <span className={`ah-tree-check${isChecked ? ' is-checked' : ''}`} aria-hidden="true">
                {isChecked ? <IconCheck size={11} /> : null}
              </span>
            ) : taskLabel ? (
              <span className={`ah-tree-subdot is-${status.dotClass}`} aria-hidden="true" />
            ) : (
              <span className="ah-tree-lead" aria-hidden="true">
                <AgentHubBrandIcon agent={item.agent} size={15} />
              </span>
            )}

            <span id={`${rowId}-copy`} className="ah-tree-copy">
              <span className={`ah-tree-title${isRunning ? ' is-running-shimmer' : ''}`}>
                {taskLabel || item.title}
              </span>
              {showMetaRow ? (
                <span className="ah-tree-meta">
                  {pinned ? <span className="ah-tree-tag">{filterPinnedLabel}</span> : null}
                  {status.badgeKind === 'waiting' ? (
                    <span className="ah-tree-badge is-waiting">{status.badgeLabel}</span>
                  ) : reconnecting || status.badgeKind === 'reconnecting' ? (
                    <span className="ah-tree-badge is-reconnecting">{reconnecting ? (isEn ? 'Reconnecting' : '重连中') : status.badgeLabel}</span>
                  ) : null}
                  {showDeviceTagOnRow && !taskLabel ? (
                    <span className="ah-tree-tag">{item.runnerLabel}</span>
                  ) : null}
                </span>
              ) : null}
            </span>
            {!isRunning && !showArchived && (item.kind === 'local' || item.hubSessionId) && (
              <SessionUnreadDot isEn={isEn} sessionKey={item.kind === 'local' ? item.session.sessionId : `ah:${item.runnerId}::${item.hubSessionId}`} />
            )}
            {batchMode && progress}
          </button>
        )}

        {!batchMode ? (
          <div className="ah-tree-trailing">
            {parent && childItems.length > 0 && (
              <button type="button" className="ah-tree-sub-toggle" aria-label={childLabel} title={childLabel}
                aria-controls="osmat-context-sidebar" aria-current={hasSelectedChild ? 'page' : undefined}
                data-state={showArchived ? undefined : childItems[0]?.status.dotClass}
                onClick={() => onOpenSubagents(conversationSelectionKey(parent))}>
                <IconSwarm size={15} /><span className="tabular">{childItems.length}</span>
              </button>
            )}
            {progress && <label id={`${rowId}-progress`} htmlFor={rowId} className="ah-tree-progress">{progress}</label>}
            {item.kind === 'local' ? (
              <LocalSessionActions
                session={item.session}
                store={localActions}
                onFork={onForkSession ? () => onForkSession(item.session.sessionId) : undefined}
                groups={groups}
                currentGroupId={currentGroupId}
                onMoveToGroup={onMoveToGroup ? (gid) => onMoveToGroup(item, gid) : undefined}
                onCreateGroup={onCreateGroupForItem ? () => onCreateGroupForItem(item) : undefined}
                onRename={() => onStartRename(item.session.sessionId)}
              />
            ) : (
              <RemoteSessionRowMenu
                title={item.title}
                showArchived={showArchived}
                pinned={pinned}
                onTogglePin={() => onTogglePin(item)}
                groups={groups}
                currentGroupId={currentGroupId}
                onMoveToGroup={onMoveToGroup ? (gid) => onMoveToGroup(item, gid) : undefined}
                onCreateGroup={onCreateGroupForItem ? () => onCreateGroupForItem(item) : undefined}
                onExport={(action) => onExportRemote?.(item, action)}
                onToggleArchive={() => onToggleArchive(item)}
              />
            )}
          </div>
        ) : null}
      </div>
      {preview.open && readPreview && (
        <SessionPreview id={`${rowId}-preview`} anchor={rowRef} item={item} read={readPreview} isEn={isEn}
          running={isRunning} activity={hasSelectedChild ? undefined : runningTool} reconnecting={reconnecting}
          tooltipProps={preview.tooltipProps} onDismiss={preview.closeImmediately} />
      )}
    </div>
  );
});

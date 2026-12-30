/**
 * Sidebar batch action bar and destructive local-session delete confirmation modal (`SidebarBatchBar.tsx`).
 * Extracted from `SidebarAgentHubPanel.tsx` to keep sidebar components focused and well below the 800-line gate.
 * Author: Tanner
 */
import { useCallback, useEffect, useState } from 'react';
import type { SessionGroup } from '@osmat/protocol';
import type { Conversation } from '../lib/conversationList';
import { IconFolder, IconFolderPlus, IconTrash } from './Icons';
import { BottomSheet } from './Primitives';
import { useSidebarMenu } from './SidebarGroupSection';

interface DeleteConfirmSnapshot {
  items?: readonly Conversation[];
  localCount: number;
  remoteCount: number;
}

export interface SidebarBatchBarProps {
  isEn: boolean;
  showArchived: boolean;
  visibleCount: number;
  selectedCount: number;
  localSelectedCount: number;
  remoteSelectedCount: number;
  allVisibleSelected: boolean;
  selectedItems?: readonly Conversation[];
  deleting?: boolean;
  groups?: readonly SessionGroup[];
  onApplyBatchMoveToGroup?: (groupId: string | null) => void;
  onCreateGroupForBatch?: () => void;
  onToggleSelectAll: () => void;
  onApplyArchive: () => void;
  onConfirmDelete: (snapshot?: readonly Conversation[]) => Promise<void> | void;
}

interface BatchMoveToGroupButtonProps {
  isEn: boolean;
  disabled: boolean;
  selectedCount: number;
  groups: readonly SessionGroup[];
  onApplyBatchMoveToGroup: (groupId: string | null) => void;
  onCreateGroupForBatch?: () => void;
}

function BatchMoveToGroupButton({
  isEn,
  disabled,
  selectedCount,
  groups,
  onApplyBatchMoveToGroup,
  onCreateGroupForBatch,
}: BatchMoveToGroupButtonProps) {
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const closeMoveMenu = useCallback(() => setMoveMenuOpen(false), []);
  const moveMenuAriaLabel = isEn ? 'Move selected sessions to folder' : '将选中会话移入分组';
  const { triggerRef, renderMenu } = useSidebarMenu(moveMenuOpen, closeMoveMenu, moveMenuAriaLabel);

  useEffect(() => {
    if (selectedCount === 0 && moveMenuOpen) setMoveMenuOpen(false);
  }, [selectedCount, moveMenuOpen]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="ah-sb-batch-move"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={moveMenuOpen}
        onClick={() => setMoveMenuOpen((prev) => !prev)}
      >
        <IconFolder size={12} />
        <span>{isEn ? 'Move' : '移入分组'}</span>
      </button>
      {moveMenuOpen ? renderMenu(
        <>
          {groups.map((group) => (
            <button
              key={group.id}
              type="button"
              role="menuitem"
              className="session-menu-item"
              onClick={() => {
                closeMoveMenu();
                onApplyBatchMoveToGroup(group.id);
              }}
            >
              <IconFolder size={13} />
              <span className="session-menu-subitem-name">{group.name}</span>
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={() => {
              closeMoveMenu();
              onApplyBatchMoveToGroup(null);
            }}
          >
            <span className="session-menu-subitem-name">{isEn ? 'Ungrouped' : '未分组'}</span>
          </button>
          {onCreateGroupForBatch ? (
            <button
              type="button"
              role="menuitem"
              className="session-menu-item"
              onClick={() => {
                closeMoveMenu();
                onCreateGroupForBatch();
              }}
            >
              <IconFolderPlus size={13} />
              <span className="session-menu-subitem-name">{isEn ? 'New folder…' : '新建分组…'}</span>
            </button>
          ) : null}
        </>
      ) : null}
    </>
  );
}

export function SidebarBatchBar({
  isEn,
  showArchived,
  visibleCount,
  selectedCount,
  localSelectedCount,
  remoteSelectedCount,
  allVisibleSelected,
  selectedItems,
  deleting = false,
  groups,
  onApplyBatchMoveToGroup,
  onCreateGroupForBatch,
  onToggleSelectAll,
  onApplyArchive,
  onConfirmDelete,
}: SidebarBatchBarProps) {
  const [confirmSnapshot, setConfirmSnapshot] = useState<DeleteConfirmSnapshot | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const isDeleting = deleting || submitting;

  const deleteTooltip = localSelectedCount === 0 && remoteSelectedCount > 0
    ? (isEn
      ? 'Remote sessions are archive-only and cannot be permanently deleted'
      : '远端会话仅支持归档，不可永久删除')
    : (isEn
      ? 'Permanently delete selected local conversations'
      : '永久删除已选本地对话');

  const handleOpenConfirm = () => {
    if (isDeleting || localSelectedCount === 0) return;
    setConfirmSnapshot({
      items: selectedItems ? [...selectedItems] : undefined,
      localCount: localSelectedCount,
      remoteCount: remoteSelectedCount,
    });
  };

  const handleCloseConfirm = () => {
    if (isDeleting) return;
    setConfirmSnapshot(null);
  };

  const handleConfirm = async () => {
    if (isDeleting || !confirmSnapshot || confirmSnapshot.localCount === 0) return;
    const snapshotItems = confirmSnapshot.items;
    setSubmitting(true);
    try {
      await onConfirmDelete(snapshotItems);
    } finally {
      setSubmitting(false);
      setConfirmSnapshot(null);
    }
  };

  const modalLocalCount = confirmSnapshot?.localCount ?? 0;
  const modalRemoteCount = confirmSnapshot?.remoteCount ?? 0;

  return (
    <>
      <div className="ah-sb-batch-bar">
        <button
          type="button"
          className="ah-sb-batch-link"
          disabled={isDeleting}
          onClick={onToggleSelectAll}
        >
          {allVisibleSelected
            ? (isEn ? 'Clear' : '取消全选')
            : (isEn ? `Select visible (${visibleCount})` : `全选当前 (${visibleCount})`)}
        </button>
        <div className="ah-sb-batch-actions">
          {!showArchived && onApplyBatchMoveToGroup && ((groups && groups.length > 0) || onCreateGroupForBatch) ? (
            <BatchMoveToGroupButton
              isEn={isEn}
              disabled={selectedCount === 0 || isDeleting}
              selectedCount={selectedCount}
              groups={groups ?? []}
              onApplyBatchMoveToGroup={onApplyBatchMoveToGroup}
              onCreateGroupForBatch={onCreateGroupForBatch}
            />
          ) : null}
          <button
            type="button"
            className="ah-sb-batch-apply"
            disabled={selectedCount === 0 || isDeleting}
            onClick={onApplyArchive}
          >
            {showArchived
              ? (isEn ? `Restore (${selectedCount})` : `恢复已选 (${selectedCount})`)
              : (isEn ? `Archive (${selectedCount})` : `归档已选 (${selectedCount})`)}
          </button>
          <button
            type="button"
            className="ah-sb-batch-delete"
            disabled={localSelectedCount === 0 || isDeleting}
            title={deleteTooltip}
            onClick={handleOpenConfirm}
          >
            <IconTrash size={12} />
            <span>{isEn ? `Delete (${localSelectedCount})` : `删除 (${localSelectedCount})`}</span>
          </button>
        </div>
      </div>

      <BottomSheet
        open={confirmSnapshot !== null && modalLocalCount > 0}
        onClose={handleCloseConfirm}
        title={isEn ? 'Delete local conversations?' : '永久删除本地对话？'}
        subtitle={isEn ? 'This action cannot be undone.' : '此操作不可撤销。'}
      >
        <div className="ah-sb-batch-confirm-body">
          <p className="ah-sb-batch-confirm-copy">
            {isEn
              ? (modalLocalCount === 1
                ? 'Permanently delete 1 selected local conversation? Its messages and local history will be removed.'
                : `Permanently delete ${modalLocalCount} selected local conversations? Their messages and local history will be removed.`)
              : `将永久删除已选的 ${modalLocalCount} 个本地对话及其历史记录，删除后无法恢复。`}
          </p>
          {modalRemoteCount > 0 ? (
            <p className="ah-sb-batch-confirm-note">
              {isEn
                ? `${modalRemoteCount} selected remote ${modalRemoteCount === 1 ? 'session is' : 'sessions are'} archive-only and will not be deleted.`
                : `另有 ${modalRemoteCount} 个已选远端会话仅支持归档，本次不会被删除。`}
            </p>
          ) : null}
          <div className="ah-sb-batch-confirm-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={isDeleting}
              onClick={handleCloseConfirm}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={isDeleting || modalLocalCount === 0}
              onClick={() => { void handleConfirm(); }}
            >
              {isDeleting
                ? (isEn ? 'Deleting…' : '正在删除…')
                : (isEn ? `Delete (${modalLocalCount})` : `确认删除 (${modalLocalCount})`)}
            </button>
          </div>
        </div>
      </BottomSheet>
    </>
  );
}

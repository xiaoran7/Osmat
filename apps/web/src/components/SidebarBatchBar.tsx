/**
 * Sidebar batch action bar and destructive local-session delete confirmation modal (`SidebarBatchBar.tsx`).
 * Extracted from `SidebarAgentHubPanel.tsx` to keep sidebar components focused and well below the 800-line gate.
 * Author: Tanner
 */
import { useEffect, useState } from 'react';
import { IconTrash } from './Icons';
import { BottomSheet } from './Primitives';

export interface SidebarBatchBarProps {
  isEn: boolean;
  showArchived: boolean;
  visibleCount: number;
  selectedCount: number;
  localSelectedCount: number;
  remoteSelectedCount: number;
  allVisibleSelected: boolean;
  deleting?: boolean;
  onToggleSelectAll: () => void;
  onApplyArchive: () => void;
  onConfirmDelete: () => Promise<void> | void;
}

export function SidebarBatchBar({
  isEn,
  showArchived,
  visibleCount,
  selectedCount,
  localSelectedCount,
  remoteSelectedCount,
  allVisibleSelected,
  deleting = false,
  onToggleSelectAll,
  onApplyArchive,
  onConfirmDelete,
}: SidebarBatchBarProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const isDeleting = deleting || submitting;

  useEffect(() => {
    if (localSelectedCount === 0 && confirmOpen) {
      setConfirmOpen(false);
    }
  }, [localSelectedCount, confirmOpen]);

  const deleteTooltip = localSelectedCount === 0 && remoteSelectedCount > 0
    ? (isEn
      ? 'Remote sessions are archive-only and cannot be permanently deleted'
      : '远端会话仅支持归档，不可永久删除')
    : (isEn
      ? 'Permanently delete selected local conversations'
      : '永久删除已选本地对话');

  const handleCloseConfirm = () => {
    if (isDeleting) return;
    setConfirmOpen(false);
  };

  const handleConfirm = async () => {
    if (isDeleting || localSelectedCount === 0) return;
    setSubmitting(true);
    try {
      await onConfirmDelete();
    } finally {
      setSubmitting(false);
      setConfirmOpen(false);
    }
  };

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
            onClick={() => setConfirmOpen(true)}
          >
            <IconTrash size={12} />
            <span>{isEn ? `Delete (${localSelectedCount})` : `删除 (${localSelectedCount})`}</span>
          </button>
        </div>
      </div>

      <BottomSheet
        open={confirmOpen && localSelectedCount > 0}
        onClose={handleCloseConfirm}
        title={isEn ? 'Delete local conversations?' : '永久删除本地对话？'}
        subtitle={isEn ? 'This action cannot be undone.' : '此操作不可撤销。'}
      >
        <div className="ah-sb-batch-confirm-body">
          <p className="ah-sb-batch-confirm-copy">
            {isEn
              ? (localSelectedCount === 1
                ? 'Permanently delete 1 selected local conversation? Its messages and local history will be removed.'
                : `Permanently delete ${localSelectedCount} selected local conversations? Their messages and local history will be removed.`)
              : `将永久删除已选的 ${localSelectedCount} 个本地对话及其历史记录，删除后无法恢复。`}
          </p>
          {remoteSelectedCount > 0 ? (
            <p className="ah-sb-batch-confirm-note">
              {isEn
                ? `${remoteSelectedCount} selected remote ${remoteSelectedCount === 1 ? 'session is' : 'sessions are'} archive-only and will not be deleted.`
                : `另有 ${remoteSelectedCount} 个已选远端会话仅支持归档，本次不会被删除。`}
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
              disabled={isDeleting || localSelectedCount === 0}
              onClick={() => { void handleConfirm(); }}
            >
              {isDeleting
                ? (isEn ? 'Deleting…' : '正在删除…')
                : (isEn ? `Delete (${localSelectedCount})` : `确认删除 (${localSelectedCount})`)}
            </button>
          </div>
        </div>
      </BottomSheet>
    </>
  );
}

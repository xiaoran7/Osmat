/**
 * Osmat — Shared inline two-step delete confirmation control (`InlineConfirmDelete.tsx`).
 * Matches the WorkspaceMemoryPanel inline confirm pattern without adding modal friction.
 * Author: Tanner
 */
import { IconTrash } from './Icons';

export interface InlineConfirmDeleteProps {
  confirming: boolean;
  busy?: boolean;
  disabled?: boolean;
  isEn: boolean;
  onArm: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export function InlineConfirmDelete({
  confirming,
  busy = false,
  disabled = false,
  isEn,
  onArm,
  onConfirm,
  onCancel,
}: InlineConfirmDeleteProps) {
  if (confirming) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-compact btn-danger"
          disabled={busy || disabled}
          onClick={onConfirm}
        >
          <IconTrash size={14} />
          <span>{busy ? (isEn ? 'Deleting…' : '删除中…') : (isEn ? 'Confirm delete' : '确认删除')}</span>
        </button>
        <button
          type="button"
          className="btn btn-compact btn-subtle"
          disabled={busy}
          onClick={onCancel}
        >
          <span>{isEn ? 'Cancel' : '取消'}</span>
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="btn btn-compact btn-danger"
      disabled={busy || disabled}
      onClick={onArm}
    >
      <IconTrash size={14} />
      <span>{busy ? (isEn ? 'Deleting…' : '删除中…') : (isEn ? 'Delete' : '删除')}</span>
    </button>
  );
}

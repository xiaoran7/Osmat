/**
 * Osmat — Shared Checkpoint Rollback Confirmation & Concurrency Control (`CheckpointRollbackControl.tsx`).
 * Provides inline two-step confirmation (`Rollback` -> `Confirm` / `Cancel`) and a ref-backed
 * in-flight busy guard shared by both the Review sidebar and the Checkpoints modal.
 * Author: Tanner
 */
import { useCallback, useRef, useState } from 'react';

export interface CheckpointRollbackController {
  isConfirming: (checkpointId: string) => boolean;
  isBusy: (checkpointId: string) => boolean;
  requestConfirm: (checkpointId: string) => void;
  cancelConfirm: (checkpointId?: string) => void;
  confirmRollback: (checkpointId: string) => Promise<void>;
}

export function useCheckpointRollbackController(
  onRollback: (checkpointId: string) => Promise<void>,
): CheckpointRollbackController {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  const onRollbackRef = useRef(onRollback);
  onRollbackRef.current = onRollback;

  const requestConfirm = useCallback((checkpointId: string) => {
    if (inFlightIdsRef.current.has(checkpointId)) return;
    setConfirmingId(checkpointId);
  }, []);

  const cancelConfirm = useCallback((checkpointId?: string) => {
    setConfirmingId((prev) => (!checkpointId || prev === checkpointId ? null : prev));
  }, []);

  const confirmRollback = useCallback(async (checkpointId: string) => {
    if (inFlightIdsRef.current.has(checkpointId)) return;
    inFlightIdsRef.current.add(checkpointId);
    setConfirmingId((prev) => (prev === checkpointId ? null : prev));
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(checkpointId);
      return next;
    });
    try {
      await onRollbackRef.current(checkpointId);
    } catch {
      // Store handles user-facing error feedback; prevent unhandled rejection on click handler.
    } finally {
      inFlightIdsRef.current.delete(checkpointId);
      setBusyIds((prev) => {
        if (!prev.has(checkpointId)) return prev;
        const next = new Set(prev);
        next.delete(checkpointId);
        return next;
      });
    }
  }, []);

  const isConfirming = useCallback(
    (checkpointId: string) => confirmingId === checkpointId,
    [confirmingId],
  );
  const isBusy = useCallback(
    (checkpointId: string) => busyIds.has(checkpointId),
    [busyIds],
  );

  return { isConfirming, isBusy, requestConfirm, cancelConfirm, confirmRollback };
}

export interface CheckpointRollbackButtonProps {
  checkpointId: string;
  rolledBack: boolean;
  confirming: boolean;
  busy: boolean;
  isEn: boolean;
  variant: 'sidebar' | 'modal';
  hideWhenRestored?: boolean;
  rollbackLabel?: string;
  restoredLabel?: string;
  rollingBackLabel?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onRequestConfirm: (checkpointId: string) => void;
  onCancelConfirm: (checkpointId: string) => void;
  onConfirmRollback: (checkpointId: string) => void;
}

export function CheckpointRollbackButton({
  checkpointId,
  rolledBack,
  confirming,
  busy,
  isEn,
  variant,
  hideWhenRestored = false,
  rollbackLabel,
  restoredLabel,
  rollingBackLabel,
  confirmLabel,
  cancelLabel,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmRollback,
}: CheckpointRollbackButtonProps) {
  if (rolledBack && hideWhenRestored) return null;

  const baseClass = variant === 'modal' ? 'btn btn-compact btn-primary' : 'remote-card-mini-copy';
  const confirmClass = variant === 'modal' ? 'btn btn-compact is-danger' : 'remote-card-mini-copy is-danger';
  const cancelClass = variant === 'modal' ? 'btn btn-compact btn-subtle' : 'remote-card-mini-copy';

  const resolvedRollback = rollbackLabel ?? (isEn ? 'Rollback' : '恢复原文件');
  const resolvedRestored = restoredLabel ?? (isEn ? 'Restored' : '已还原');
  const resolvedRollingBack = rollingBackLabel ?? (isEn ? 'Rolling back…' : '回滚中…');
  const resolvedConfirm = confirmLabel ?? (isEn ? 'Confirm' : '确认回滚');
  const resolvedCancel = cancelLabel ?? (isEn ? 'Cancel' : '取消');

  if (rolledBack) {
    return (
      <button type="button" className={baseClass} disabled>
        <span>{resolvedRestored}</span>
      </button>
    );
  }

  if (busy) {
    return (
      <button type="button" className={baseClass} disabled aria-busy="true">
        <span>{resolvedRollingBack}</span>
      </button>
    );
  }

  if (confirming) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <button
          type="button"
          className={confirmClass}
          disabled={busy}
          onClick={() => onConfirmRollback(checkpointId)}
        >
          <span>{resolvedConfirm}</span>
        </button>
        <button
          type="button"
          className={cancelClass}
          onClick={() => onCancelConfirm(checkpointId)}
        >
          <span>{resolvedCancel}</span>
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      className={baseClass}
      onClick={() => onRequestConfirm(checkpointId)}
    >
      <span>{resolvedRollback}</span>
    </button>
  );
}

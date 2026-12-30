/**
 * Osmat — Turn-Scoped Checkpoint Restore Confirmation Dialog (`TurnRestoreDialog.tsx`).
 * Displays affected files, expandable unified diff summary, conflict warnings, and the 3 restore modes
 * (`both`, `files`, `conversation`) inside a compact native `<dialog>`.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { TurnRestoreMode, TurnRestoreResponse } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { OsmatProductStore } from '../types/product';
import { annotateUnifiedLines, parseAllUnifiedDiffs } from '../lib/universalDiffParser';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { IconAlertFence, IconChevronDown, IconChevronRight, IconClose, IconRestore } from './Icons';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';

export interface TurnRestoreDialogProps {
  open: boolean;
  sessionId: string;
  turnId: string;
  turnLabel?: string;
  isStreaming?: boolean;
  store: Pick<OsmatProductStore, 'previewTurnRestore' | 'restoreTurn'>;
  onClose: () => void;
}

const MODE_OPTIONS: ReadonlyArray<{
  id: TurnRestoreMode;
  zhLabel: string;
  enLabel: string;
  zhDesc: string;
  enDesc: string;
}> = [
  {
    id: 'both',
    zhLabel: '恢复文件与对话',
    enLabel: 'Restore files & conversation',
    zhDesc: '回滚此节点后的文件修改，并将对话切回此节点（保留分支历史）。',
    enDesc: 'Revert file changes after this point and rewind chat here (keeps branch history).',
  },
  {
    id: 'files',
    zhLabel: '仅恢复文件',
    enLabel: 'Restore files only',
    zhDesc: '仅回滚工作区文件修改，保留当前对话内容。',
    enDesc: 'Revert workspace files only while keeping the current chat timeline.',
  },
  {
    id: 'conversation',
    zhLabel: '仅恢复对话',
    enLabel: 'Restore conversation only',
    zhDesc: '仅将对话切回此节点，不改动磁盘上的工作区文件。',
    enDesc: 'Rewind the active chat branch here without touching workspace files.',
  },
];

export function TurnRestoreDialog({
  open,
  sessionId,
  turnId,
  turnLabel,
  isStreaming = false,
  store,
  onClose,
}: TurnRestoreDialogProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [mode, setMode] = useState<TurnRestoreMode>('both');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState<TurnRestoreResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [stalePreview, setStalePreview] = useState(false);
  const [previewEpoch, setPreviewEpoch] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useNativeModalDialog(dialogRef, open, onClose, { resetReturnValue: true });

  useEffect(() => {
    if (!open || !sessionId || !turnId || !store.previewTurnRestore) return;
    const controller = new AbortController();
    setLoading(true);
    setErrorMsg('');
    setStalePreview(false);
    setExpandedId(null);
    setPreview(null);
    void store.previewTurnRestore(sessionId, turnId, 'both', controller.signal).then((res) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      setPreview(res);
      if (!res.ok) {
        setErrorMsg(res.message ?? res.error ?? (isEn ? 'Failed to load restore preview.' : '加载恢复预览失败。'));
      } else if (res.affectedFiles.length === 0) {
        setMode('conversation');
      } else if (res.conflicts.length > 0) {
        setMode('conversation');
      } else {
        setMode('both');
      }
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      setLoading(false);
      setPreview(null);
      setErrorMsg(
        err instanceof Error && err.message
          ? err.message
          : (isEn ? 'Failed to load restore preview.' : '加载恢复预览失败。'),
      );
    });
    return () => { controller.abort(); };
  }, [open, sessionId, turnId, previewEpoch, store.previewTurnRestore, isEn]);

  const affectedFiles = preview?.affectedFiles ?? [];
  const conflicts = preview?.conflicts ?? [];
  const touchesFiles = mode === 'files' || mode === 'both';
  const blockedByConflict = touchesFiles && conflicts.length > 0;
  const noFilesToRestore = mode === 'files' && !loading && affectedFiles.length === 0;
  const confirmDisabled = loading || submitting || isStreaming || blockedByConflict || noFilesToRestore || stalePreview || !preview?.ok;

  const diffTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of affectedFiles) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { additions, deletions };
  }, [affectedFiles]);

  const handleConfirm = async () => {
    if (confirmDisabled || !store.restoreTurn) return;
    setSubmitting(true);
    setErrorMsg('');
    try {
      const res = await store.restoreTurn(sessionId, turnId, mode, preview?.previewToken);
      if (res.ok) {
        onClose();
      } else if (res.error === 'stale_preview') {
        setStalePreview(true);
        setErrorMsg(
          isEn
            ? 'Session branch or checkpoints changed since preview. Refresh the preview before restoring.'
            : '预览后会话或检查点已变化，请重新预览后再确认恢复。',
        );
      } else {
        setPreview((prev) => (prev ? { ...prev, conflicts: res.conflicts.length > 0 ? res.conflicts : prev.conflicts } : res));
        setErrorMsg(res.message ?? res.error ?? (isEn ? 'Restore failed.' : '恢复失败。'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const titleId = 'osmat-turn-restore-title';

  return (
    <dialog
      ref={dialogRef}
      className="v2-dialog checkpoints-dialog turn-restore-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="remote-modal-header">
        <div style={{ minWidth: 0 }}>
          <h2 id={titleId} style={{ margin: 0, fontSize: 16, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
            <IconRestore size={16} />
            <span>{isEn ? 'Restore to this step' : '恢复到此步'}</span>
          </h2>
          {turnLabel ? (
            <div className="muted-text" style={{ fontSize: 12, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {turnLabel}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="remote-modal-close"
          aria-label={isEn ? 'Close restore dialog' : '关闭恢复弹窗'}
          onClick={onClose}
        >
          <IconClose size={16} />
        </button>
      </div>

      <div className="remote-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {isStreaming ? (
          <div className="stat-tile" role="alert" style={{ borderColor: 'var(--remote-red)', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
              <IconAlertFence size={14} />
              <span>{isEn ? 'Run in progress' : '当前会话正在输出'}</span>
            </div>
            <span className="muted-text" style={{ fontSize: 12 }}>
              {isEn ? 'Stop or wait for the active run to finish before restoring.' : '请等待当前回复完成或先停止运行，再执行恢复。'}
            </span>
          </div>
        ) : null}

        <div role="radiogroup" aria-label={isEn ? 'Restore mode' : '恢复模式'} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {MODE_OPTIONS.map((opt) => {
            const active = mode === opt.id;
            const disabled = (opt.id === 'files' && !loading && affectedFiles.length === 0)
              || ((opt.id === 'files' || opt.id === 'both') && conflicts.length > 0);
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                className={`stat-tile turn-restore-mode-option${active ? ' is-selected' : ''}`}
                style={{
                  textAlign: 'left',
                  cursor: disabled ? 'not-allowed' : 'pointer',
                  opacity: disabled ? 0.58 : 1,
                  borderColor: active ? 'var(--remote-accent)' : undefined,
                  padding: '10px 12px',
                  gap: 3,
                }}
                onClick={() => setMode(opt.id)}
              >
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--remote-ink)' }}>
                  {isEn ? opt.enLabel : opt.zhLabel}
                </span>
                <span className="muted-text" style={{ fontSize: 12, fontWeight: 400 }}>
                  {isEn ? opt.enDesc : opt.zhDesc}
                </span>
              </button>
            );
          })}
        </div>

        {loading ? (
          <div className="stat-tile" role="status" style={{ padding: '14px 12px', textAlign: 'center', fontSize: 12.5 }}>
            {isEn ? 'Inspecting affected files and diffs…' : '正在检查受影响的文件与差异…'}
          </div>
        ) : null}

        {conflicts.length > 0 ? (
          <div className="stat-tile" role="alert" style={{ borderColor: 'var(--remote-red)', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13, color: 'var(--remote-red)' }}>
              <IconAlertFence size={14} />
              <span>{isEn ? `External file conflict detected (${conflicts.length})` : `检测到外部文件冲突（${conflicts.length}）`}</span>
            </div>
            <div className="muted-text" style={{ fontSize: 12 }}>
              {isEn
                ? 'One or more files were modified outside this turn. File rollback is blocked to prevent overwriting your edits; you can still restore conversation only.'
                : '部分文件在此轮之后被外部修改，已阻止文件回滚以防覆盖你的改动；仍可选择“仅恢复对话”。'}
            </div>
            {conflicts.map((c) => (
              <div key={`${c.checkpointId}:${c.filePath}`} style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <code style={{ fontWeight: 600, wordBreak: 'break-all' }}>{c.filePath}</code>
                <span className="muted-text">{c.reason}</span>
              </div>
            ))}
          </div>
        ) : null}

        {!loading && affectedFiles.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5 }}>
              <span style={{ fontWeight: 600 }}>
                {isEn ? `Affected checkpoints (${affectedFiles.length})` : `将按逆序回滚的文件检查点（${affectedFiles.length}）`}
              </span>
              <span className="remote-diff-badge tabular">
                <span className="diff-add">+{diffTotals.additions}</span>
                <span className="diff-del">-{diffTotals.deletions}</span>
              </span>
            </div>
            {affectedFiles.map((file) => {
              const expanded = expandedId === file.checkpointId;
              const parsed = expanded && file.diffPatch ? parseAllUnifiedDiffs(file.diffPatch, file.filePath)[0] : null;
              const lines = expanded && file.diffPatch
                ? (parsed?.lines ?? annotateUnifiedLines(file.diffPatch.split(/\r?\n/)).lines)
                : null;
              return (
                <div key={file.checkpointId} className="stat-tile" style={{ padding: '8px 10px', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <button
                      type="button"
                      className="ctx-file-trigger"
                      style={{ flex: 1, minWidth: 0, textAlign: 'left', gap: 6 }}
                      onClick={() => setExpandedId(expanded ? null : file.checkpointId)}
                    >
                      {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                      <code style={{ fontSize: 12, fontWeight: 500, wordBreak: 'break-all' }}>{file.filePath}</code>
                    </button>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {file.conflict ? (
                        <span className="pill" style={{ color: 'var(--remote-red)' }}>{isEn ? 'Conflict' : '冲突'}</span>
                      ) : null}
                      <span className="remote-diff-badge tabular">
                        <span className="diff-add">+{file.additions}</span>
                        <span className="diff-del">-{file.deletions}</span>
                      </span>
                    </div>
                  </div>
                  {expanded && lines && file.diffPatch ? (
                    <UnifiedDiffViewer
                      lines={lines}
                      patch={file.diffPatch}
                      maxInitialLines={80}
                      isEn={isEn}
                      compact
                      ariaLabel={isEn ? `Diff for ${file.filePath}` : `文件差异：${file.filePath}`}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : !loading && preview?.ok ? (
          <div className="muted-text" style={{ fontSize: 12.5 }}>
            {isEn ? 'No linked file edits after this step. You can still rewind the conversation branch here.' : '此节点后没有关联的文件检查点，仍可将对话切回此节点。'}
          </div>
        ) : null}

        {errorMsg ? (
          <div role="alert" style={{ fontSize: 12.5, color: 'var(--remote-red)', fontWeight: 500 }}>
            {errorMsg}
          </div>
        ) : null}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
          <button type="button" className="btn btn-compact btn-subtle" onClick={onClose}>
            {isEn ? 'Cancel' : '取消'}
          </button>
          {stalePreview || (!loading && !preview?.ok) ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={loading || submitting}
              onClick={() => setPreviewEpoch((n) => n + 1)}
            >
              {isEn ? 'Refresh preview' : '重新预览'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={confirmDisabled}
              onClick={() => { void handleConfirm(); }}
            >
              {submitting
                ? (isEn ? 'Restoring…' : '正在恢复…')
                : (isEn ? 'Confirm restore' : '确认恢复')}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

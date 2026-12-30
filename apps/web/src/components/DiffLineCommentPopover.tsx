/**
 * Osmat — Inline Diff Line Comment Popover (`DiffLineCommentPopover.tsx`).
 * Renders anchored inside the diff row/table container (never teleported outside nested drawers),
 * supporting Escape to close and Enter / Ctrl+Enter to submit a structured quote.
 * Author: Tanner
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { registerOverlayBackHandler } from '../utils/overlayBackStack';
import { isImeComposingEvent } from '../utils/useAccessibleOverlay';
import { IconClose, IconQuote } from './Icons';

export interface DiffLineCommentPopoverProps {
  targetLabel: string;
  lineText: string;
  isEn: boolean;
  onSubmit: (note: string) => void;
  onClose: () => void;
}

export function DiffLineCommentPopover({
  targetLabel,
  lineText,
  isEn,
  onSubmit,
  onClose,
}: DiffLineCommentPopoverProps) {
  const [note, setNote] = useState('');
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => registerOverlayBackHandler(() => onCloseRef.current()), []);

  const handleSubmit = () => {
    onSubmit(note);
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingEvent(event)) return;
    if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      event.stopPropagation();
      handleSubmit();
    }
  };

  const previewLine = lineText.replace(/\r?\n/g, ' ').trim();

  return (
    <div
      className="ah-diff-comment-popover"
      role="dialog"
      aria-label={isEn ? `Comment on ${targetLabel}` : `评论 ${targetLabel}`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={handleDialogKeyDown}
    >
      <div className="ah-diff-comment-head">
        <span className="ah-diff-comment-target mono tabular">{targetLabel}</span>
        <button
          type="button"
          className="ah-diff-comment-close"
          aria-label={isEn ? 'Close line comment' : '关闭行内评论'}
          onClick={onClose}
        >
          <IconClose size={12} />
        </button>
      </div>
      {previewLine ? (
        <code className="ah-diff-comment-preview mono" title={previewLine}>
          {previewLine}
        </code>
      ) : null}
      <textarea
        ref={inputRef}
        className="ah-diff-comment-input"
        rows={2}
        maxLength={1000}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={handleInputKeyDown}
        placeholder={isEn ? 'Add a review note (Enter to quote)...' : '输入修改意见或说明（回车添加引用）…'}
        aria-label={isEn ? 'Line review note' : '行内评论内容'}
      />
      <div className="ah-diff-comment-actions">
        <span className="ah-diff-comment-hint">
          {isEn ? 'Enter to add · Esc to cancel' : 'Enter 提交 · Esc 取消'}
        </span>
        <div className="ah-diff-comment-btns">
          <button
            type="button"
            className="ah-diff-comment-cancel"
            onClick={onClose}
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            className="ah-diff-comment-submit"
            onClick={handleSubmit}
          >
            <IconQuote size={11} />
            <span>{isEn ? 'Add quote' : '添加引用'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

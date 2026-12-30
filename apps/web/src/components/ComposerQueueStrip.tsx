import { useCallback, useEffect, useRef, useState } from 'react';
import { useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import { IconChevronDown, IconCopy, IconEdit, IconMoreHorizontal, IconPaperclip, IconQueue, IconSteer, IconTrash } from './Icons';
import { copyTextUniversal } from './MarkdownCodeAndBlocks';
import { registerOverlayBackHandler } from './Primitives';

interface QueueStripProps {
  isEn: boolean;
  text: string;
  attachments: number;
  index: number;
  count: number;
  busy: boolean;
  status?: string;
  error?: string;
  paused?: boolean;
  retry?: boolean;
  disabledReason?: string;
  actionLabel?: string;
  onNext?: () => void;
  onSend?: () => void;
  onRemove: () => void;
  onEdit?: () => boolean | Promise<boolean | void> | void;
}

export function ComposerQueueStrip({
  isEn, text, attachments, index, count, busy, status, error, paused, retry, disabledReason, actionLabel,
  onNext, onSend, onRemove, onEdit,
}: QueueStripProps) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const more = isEn ? 'Queued message options' : '排队消息选项';
  const view = expanded ? (isEn ? 'Collapse' : '收起全文') : (isEn ? 'Show full message' : '查看全文');
  const send = actionLabel ?? (isEn ? 'Steer now' : '立即引导');
  const close = useCallback(() => setOpen(false), []);
  const { menuProps, closeAndRestoreFocus } = useMenuPopoverKeyboard({ open, menuRef, triggerRef, onClose: close, ariaLabel: more });
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!wrap.current?.contains(event.target as Node)) close(); };
    const unregister = registerOverlayBackHandler(closeAndRestoreFocus);
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    return () => {
      unregister();
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
    };
  }, [open, close, closeAndRestoreFocus]);
  const toggle = () => setExpanded(previous => !previous);
  const remove = isEn ? 'Remove queued message' : '删除排队消息';
  const files = isEn ? `${attachments} attachment${attachments === 1 ? '' : 's'}` : `${attachments} 个附件`;
  return (
    <div className="composer-queue-bar" data-paused={Boolean(paused)} role="group"
      aria-label={isEn ? `Queue (${count})` : `队列（${count}）`}>
      <div className="queue-strip">
        {count > 1 && onNext ? (
          <button type="button" className="queue-position tabular"
            aria-label={`${isEn ? 'Next queued message' : '查看下一条排队消息'} · ${index + 1}/${count}`} onClick={onNext}>
            {index + 1}/{count}<IconChevronDown size={12} />
          </button>
        ) : <IconQueue size={16} />}
        <button type="button" className="queue-message" aria-expanded={expanded} title={view} onClick={toggle}>
          <span>{text || files}</span>
          {text && attachments > 0 ? <small aria-label={files}><IconPaperclip size={13} />{attachments}</small> : null}
        </button>
        {onSend && <button type="button" className={retry ? 'queue-send is-retry' : 'queue-send'}
          disabled={busy || Boolean(disabledReason)} title={disabledReason || send} aria-label={send} onClick={onSend}>
          <IconSteer size={16} /><span>{send}</span>
        </button>}
        <button type="button" disabled={busy} aria-label={remove} title={remove} onClick={onRemove}><IconTrash size={16} /></button>
        <div className="queue-more" ref={wrap}>
          <button type="button" ref={triggerRef} aria-haspopup="menu" aria-expanded={open} aria-label={more}
            onClick={() => setOpen(previous => !previous)}><IconMoreHorizontal size={17} /></button>
          {open && <div className="queue-options" {...menuProps} ref={menuRef}>
            {onEdit && <button type="button" role="menuitem" disabled={busy} title={isEn ? 'Append to current draft' : '追加到当前草稿'}
              onClick={() => {
                close();
                const restore = () => { if (triggerRef.current?.isConnected !== false) triggerRef.current?.focus({ preventScroll: true }); };
                const result = onEdit();
                if (result === false) { restore(); return; }
                if (result && typeof (result as PromiseLike<boolean | void>).then === 'function') {
                  void Promise.resolve(result).then((accepted) => { if (accepted === false) restore(); });
                }
              }}><IconEdit size={16} />{isEn ? 'Edit in draft' : '追加到草稿编辑'}</button>}
            <button type="button" role="menuitem" onClick={() => { closeAndRestoreFocus(); toggle(); }}>
              <IconQueue size={16} />{view}
            </button>
            {text && <button type="button" role="menuitem" onClick={async () => {
              closeAndRestoreFocus();
              setCopyFailed(!await copyTextUniversal(text, isEn ? 'Queued message' : '排队消息'));
            }}><IconCopy size={16} />{isEn ? 'Copy text' : '复制文本'}</button>}
          </div>}
        </div>
      </div>
      {expanded && <div className="queue-full-text" tabIndex={0}>{text || files}</div>}
      {(status || error || copyFailed) && <div role="status" aria-live="polite" className="queue-status">
        {[status, error, copyFailed && (isEn ? 'Copy failed' : '复制失败')].filter(Boolean).join(' · ')}
      </div>}
    </div>
  );
}

import { useCallback, useRef, useState } from 'react';
import type { PersistentChatSession, SessionGroup } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { OsmatProductStore } from '../types/product';
import { isImeComposingEvent } from '../utils/useAccessibleOverlay';
import { IconMoreHorizontal } from './Icons';
import { BottomSheet } from './Primitives';
import { SessionMoveToGroupMenu, useSidebarMenu } from './SidebarGroupSection';

export type LocalSessionStoreActions = Pick<
  OsmatProductStore,
  'renameSession' | 'togglePinSession' | 'exportSessionMarkdown' | 'exportSession' | 'archiveSession' | 'deleteSession'
>;

type SessionProps = { store: LocalSessionStoreActions; session: PersistentChatSession };

function restoreRowMainFocus(row: HTMLElement | null): void {
  if (!row) return;
  const focusBtn = () => {
    const btn = row.querySelector<HTMLElement>('.ah-tree-row-main');
    if (btn && btn.isConnected !== false) {
      btn.focus({ preventScroll: true });
      return true;
    }
    return false;
  };
  if (focusBtn()) return;
  queueMicrotask(() => {
    if (!focusBtn() && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => { focusBtn(); });
    }
  });
}

export function SessionRenameInput({ store, session, onClose }: SessionProps & { onClose: () => void }) {
  const { t } = useI18n();
  const cancelled = useRef(false);
  const closed = useRef(false);
  const compositionEnd = useRef(-Infinity);
  const finish = (rawValue: string, rowToFocus: HTMLElement | null) => {
    if (closed.current) return;
    closed.current = true;
    const title = rawValue.trim();
    if (!cancelled.current && title && title !== session.title) void store.renameSession(session.sessionId, title);
    onClose();
    if (rowToFocus) restoreRowMainFocus(rowToFocus);
  };
  return (
    <input type="text" className="inline-rename-input" aria-label={t.rename} autoFocus defaultValue={session.title}
      onCompositionEnd={event => { compositionEnd.current = event.timeStamp; }}
      onKeyDown={event => {
        if (isImeComposingEvent(event) || event.timeStamp - compositionEnd.current < 50) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        cancelled.current = event.key === 'Escape';
        const row = event.currentTarget.closest?.('.ah-tree-row') as HTMLElement | null;
        finish(event.currentTarget.value, row ?? null);
      }}
      onBlur={event => {
        finish(event.currentTarget.value, null);
      }} />
  );
}

export function LocalSessionActions({
  session,
  store,
  onRename,
  onFork,
  groups,
  currentGroupId,
  onMoveToGroup,
  onCreateGroup,
}: SessionProps & {
  onRename: () => void;
  onFork?: () => void;
  groups?: readonly SessionGroup[];
  currentGroupId?: string | null;
  onMoveToGroup?: (groupId: string | null) => void;
  onCreateGroup?: () => void;
}) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const id = session.sessionId;
  const isEn = locale === 'en';
  const closeMenu = useCallback(() => setOpen(false), []);
  const handleCloseDeleteConfirm = useCallback(() => {
    if (deletingRef.current) return;
    setConfirmDeleteOpen(false);
  }, []);
  const handleConfirmDelete = async () => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      await store.deleteSession(id);
    } finally {
      deletingRef.current = false;
      setDeleting(false);
      setConfirmDeleteOpen(false);
    }
  };
  const title = session.title.trim();
  const displayTitle = title || (isEn ? 'Untitled conversation' : '未命名对话');
  const triggerLabel = isEn
    ? (title ? `More actions for ${title}` : 'More session actions')
    : (title ? `${title} 的更多操作` : '更多会话操作');
  const { triggerRef, renderMenu, closeAndRestoreFocus } = useSidebarMenu(open, closeMenu, triggerLabel);
  return (
    <div className="ah-tree-trailing">
      <button ref={triggerRef} type="button" className="ah-tree-copy-btn" aria-label={triggerLabel} aria-expanded={open}
        aria-haspopup="menu" onClick={() => setOpen(previous => !previous)}>
        <IconMoreHorizontal size={15} />
      </button>
      {open ? renderMenu(
        <>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeMenu(); onRename(); }}>
            {t.rename}
          </button>
          {onFork ? (
            <button type="button" role="menuitem" className="session-menu-item"
              onClick={event => { event?.stopPropagation?.(); closeMenu(); onFork(); }}>
              {t.forkSession}
            </button>
          ) : null}
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.togglePinSession(id); }}>
            {session.pinned ? t.unpinChat : t.pinChat}
          </button>
          {onMoveToGroup ? (
            <SessionMoveToGroupMenu
              groups={groups ?? []}
              currentGroupId={currentGroupId !== undefined ? currentGroupId : session.groupId}
              isEn={locale === 'en'}
              onMoveToGroup={onMoveToGroup}
              onCreateGroup={onCreateGroup}
              onAfterSelect={closeAndRestoreFocus}
            />
          ) : null}
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.exportSessionMarkdown(id); }}>
            {t.exportMd}
          </button>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.exportSession?.(id, 'json'); }}>
            {t.exportJson}
          </button>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.exportSession?.(id, 'copy-markdown'); }}>
            {t.copyAsMarkdown}
          </button>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.exportSession?.(id, 'html'); }}>
            {t.exportHtml}
          </button>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.exportSession?.(id, 'print'); }}>
            {t.exportPrintPdf}
          </button>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.exportSession?.(id, 'png'); }}>
            {t.exportPng}
          </button>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeMenu(); void store.archiveSession(id, !session.archived); }}>
            {session.archived ? t.unarchiveChat : t.archiveChat}
          </button>
          <button type="button" role="menuitem" className="session-menu-item danger"
            onClick={event => { event?.stopPropagation?.(); closeMenu(); setConfirmDeleteOpen(true); }}>
            {t.deleteChat}
          </button>
        </>
      ) : null}
      <BottomSheet
        open={confirmDeleteOpen}
        onClose={handleCloseDeleteConfirm}
        title={isEn ? 'Delete conversation?' : '永久删除此对话？'}
        subtitle={isEn ? 'This action cannot be undone.' : '此操作不可撤销。'}
      >
        <div className="ah-sb-batch-confirm-body">
          <p className="ah-sb-batch-confirm-copy">
            {isEn
              ? `Permanently delete "${displayTitle}"? Its messages and local history will be removed, and any active run will be stopped.`
              : `将永久删除 "${displayTitle}" 及其本地历史记录，并停止正在进行的运行。删除后无法恢复。`}
          </p>
          <div className="ah-sb-batch-confirm-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={deleting}
              onClick={handleCloseDeleteConfirm}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleting}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {deleting
                ? (isEn ? 'Deleting…' : '正在删除…')
                : (isEn ? 'Delete' : '确认删除')}
            </button>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
}

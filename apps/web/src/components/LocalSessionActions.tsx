import { useCallback, useEffect, useRef, useState } from 'react';
import type { PersistentChatSession } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { OsmatProductStore } from '../types/product';
import { isImeComposingEvent, useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import { IconMoreHorizontal } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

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

export function LocalSessionActions({ session, store, onRename }: SessionProps & { onRename: () => void }) {
  const { locale, t } = useI18n();
  const menu = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const id = session.sessionId;
  const closeMenu = useCallback(() => setOpen(false), []);
  const { onKeyDown: handleMenuKeyDown, closeAndRestoreFocus } = useMenuPopoverKeyboard({
    open,
    menuRef: popoverRef,
    triggerRef,
    onClose: closeMenu,
  });
  const title = session.title.trim();
  const triggerLabel = locale === 'en'
    ? (title ? `More actions for ${title}` : 'More session actions')
    : (title ? `${title} 的更多操作` : '更多会话操作');
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) closeMenu();
    };
    const unregister = registerOverlayBackHandler(closeAndRestoreFocus);
    document.addEventListener('pointerdown', outside);
    const popup = popoverRef.current ?? menu.current?.querySelector<HTMLElement>('.session-menu-popover');
    const tree = menu.current?.closest('nav');
    if (popup && tree && popup.getBoundingClientRect().bottom > tree.getBoundingClientRect().bottom) {
      popup.style.top = 'auto';
      popup.style.bottom = '100%';
    }
    return () => { unregister(); document.removeEventListener('pointerdown', outside); };
  }, [open, closeMenu, closeAndRestoreFocus]);
  return (
    <div ref={menu} className="ah-tree-trailing">
      <button ref={triggerRef} type="button" className="ah-tree-copy-btn" aria-label={triggerLabel} aria-expanded={open}
        aria-haspopup="menu" onClick={() => setOpen(previous => !previous)}>
        <IconMoreHorizontal size={15} />
      </button>
      {open ? (
        <div ref={popoverRef} className="session-menu-popover" role="menu" tabIndex={-1}
          onKeyDown={handleMenuKeyDown} onClick={closeMenu}>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeMenu(); onRename(); }}>
            {t.rename}
          </button>
          <button type="button" role="menuitem" className="session-menu-item"
            onClick={event => { event?.stopPropagation?.(); closeAndRestoreFocus(); void store.togglePinSession(id); }}>
            {session.pinned ? t.unpinChat : t.pinChat}
          </button>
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
            onClick={event => { event?.stopPropagation?.(); closeMenu(); void store.archiveSession(id, !session.archived); }}>
            {session.archived ? t.unarchiveChat : t.archiveChat}
          </button>
          <button type="button" role="menuitem" className="session-menu-item danger"
            onClick={event => { event?.stopPropagation?.(); closeMenu(); void store.deleteSession(id); }}>
            {t.deleteChat}
          </button>
        </div>
      ) : null}
    </div>
  );
}

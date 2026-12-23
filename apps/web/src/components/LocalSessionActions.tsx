import { useEffect, useRef, useState } from 'react';
import type { PersistentChatSession } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { OsmatProductStore } from '../types/product';
import { IconMoreHorizontal } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export type LocalSessionStoreActions = Pick<
  OsmatProductStore,
  'renameSession' | 'togglePinSession' | 'exportSessionMarkdown' | 'archiveSession' | 'deleteSession'
>;

type SessionProps = { store: LocalSessionStoreActions; session: PersistentChatSession };

export function SessionRenameInput({ store, session, onClose }: SessionProps & { onClose: () => void }) {
  const { t } = useI18n();
  const cancelled = useRef(false);
  const compositionEnd = useRef(-Infinity);
  return (
    <input type="text" className="inline-rename-input" aria-label={t.rename} autoFocus defaultValue={session.title}
      onCompositionEnd={event => { compositionEnd.current = event.timeStamp; }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.timeStamp - compositionEnd.current < 50) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        cancelled.current = event.key === 'Escape';
        event.currentTarget.blur();
      }}
      onBlur={event => {
        const title = event.currentTarget.value.trim();
        if (!cancelled.current && title && title !== session.title) void store.renameSession(session.sessionId, title);
        onClose();
      }} />
  );
}

export function LocalSessionActions({ session, store, onRename }: SessionProps & { onRename: () => void }) {
  const { t } = useI18n();
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const id = session.sessionId;
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) close();
    };
    const unregister = registerOverlayBackHandler(close);
    document.addEventListener('pointerdown', outside);
    const popup = menu.current?.querySelector<HTMLElement>('.session-menu-popover');
    const tree = menu.current?.closest('nav');
    if (popup && tree && popup.getBoundingClientRect().bottom > tree.getBoundingClientRect().bottom) {
      popup.style.top = 'auto';
      popup.style.bottom = '100%';
    }
    return () => { unregister(); document.removeEventListener('pointerdown', outside); };
  }, [open]);
  return (
    <div ref={menu} className="ah-tree-trailing">
      <button type="button" className="ah-tree-copy-btn" aria-label={session.title} aria-expanded={open}
        aria-haspopup="menu" onClick={() => setOpen(previous => !previous)}>
        <IconMoreHorizontal size={15} />
      </button>
      {open ? (
        <div className="session-menu-popover" role="menu" onClick={() => setOpen(false)}>
          <button type="button" role="menuitem" className="session-menu-item" onClick={onRename}>{t.rename}</button>
          <button type="button" role="menuitem" className="session-menu-item" onClick={() => void store.togglePinSession(id)}>
            {session.pinned ? t.unpinChat : t.pinChat}
          </button>
          <button type="button" role="menuitem" className="session-menu-item" onClick={() => void store.exportSessionMarkdown(id)}>{t.exportMd}</button>
          <button type="button" role="menuitem" className="session-menu-item" onClick={() => void store.archiveSession(id, !session.archived)}>
            {session.archived ? t.unarchiveChat : t.archiveChat}
          </button>
          <button type="button" role="menuitem" className="session-menu-item danger" onClick={() => void store.deleteSession(id)}>{t.deleteChat}</button>
        </div>
      ) : null}
    </div>
  );
}

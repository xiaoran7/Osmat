/**
 * Reusable accessible session export popover (`SessionExportMenu.tsx`).
 * Provides Download Markdown (.md), Download JSON (.json), and Copy as Markdown
 * for both local Osmat and remote AgentHub sessions.
 * Mounted locally inside its trigger container (no teleport) with `useMenuPopoverKeyboard`
 * and `registerOverlayBackHandler`.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import type { SessionExportAction } from '../lib/sessionExport';
import { useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import {
  IconArchive,
  IconCodeLab,
  IconCopy,
  IconDownload,
  IconFileText,
  IconMoreHorizontal,
  IconRestore,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export interface SessionExportMenuProps {
  variant: 'pill' | 'icon';
  onSelectAction: (action: SessionExportAction) => void | Promise<unknown>;
  disabled?: boolean;
}

export function SessionExportMenu({
  variant,
  onSelectAction,
  disabled = false,
}: SessionExportMenuProps) {
  const { t } = useI18n();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const closeMenu = useCallback(() => setOpen(false), []);
  const { onKeyDown: handleMenuKeyDown, closeAndRestoreFocus } = useMenuPopoverKeyboard({
    open,
    menuRef: popoverRef,
    triggerRef,
    onClose: closeMenu,
  });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) closeMenu();
    };
    const unregister = registerOverlayBackHandler(closeAndRestoreFocus);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      unregister();
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, closeMenu, closeAndRestoreFocus]);

  const handleSelect = (action: SessionExportAction) => {
    closeAndRestoreFocus();
    void onSelectAction(action);
  };

  return (
    <div ref={wrapRef} className="session-export-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={variant === 'pill' ? `header-action-pill${open ? ' active' : ''}` : `remote-icon-btn${open ? ' active' : ''}`}
        aria-label={t.exportMenuAria}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t.exportMenuAria}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <IconDownload size={variant === 'pill' ? 15 : 16} />
        {variant === 'pill' ? <span>{t.exportShort}</span> : null}
      </button>

      {open ? (
        <div
          ref={popoverRef}
          className="session-menu-popover is-header-export"
          role="menu"
          tabIndex={-1}
          aria-label={t.exportMenuAria}
          onKeyDown={handleMenuKeyDown}
        >
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              handleSelect('markdown');
            }}
          >
            <IconFileText size={14} />
            <span>{t.exportMd}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              handleSelect('json');
            }}
          >
            <IconCodeLab size={14} />
            <span>{t.exportJson}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              handleSelect('copy-markdown');
            }}
          >
            <IconCopy size={14} />
            <span>{t.copyAsMarkdown}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export interface RemoteSessionRowMenuProps {
  title: string;
  showArchived: boolean;
  onExport: (action: SessionExportAction) => void | Promise<unknown>;
  onToggleArchive: () => void;
}

export function RemoteSessionRowMenu({
  title,
  showArchived,
  onExport,
  onToggleArchive,
}: RemoteSessionRowMenuProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const closeMenu = useCallback(() => setOpen(false), []);
  const { onKeyDown: handleMenuKeyDown, closeAndRestoreFocus } = useMenuPopoverKeyboard({
    open,
    menuRef: popoverRef,
    triggerRef,
    onClose: closeMenu,
  });

  const cleanTitle = title.trim();
  const triggerLabel = isEn
    ? (cleanTitle ? `More actions for ${cleanTitle}` : 'More session actions')
    : (cleanTitle ? `${cleanTitle} 的更多操作` : '更多会话操作');

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) closeMenu();
    };
    const unregister = registerOverlayBackHandler(closeAndRestoreFocus);
    document.addEventListener('pointerdown', outside);
    const popup = popoverRef.current ?? menuRef.current?.querySelector<HTMLElement>('.session-menu-popover');
    const tree = menuRef.current?.closest('nav');
    if (popup && tree && popup.getBoundingClientRect().bottom > tree.getBoundingClientRect().bottom) {
      popup.style.top = 'auto';
      popup.style.bottom = '100%';
    }
    return () => {
      unregister();
      document.removeEventListener('pointerdown', outside);
    };
  }, [open, closeMenu, closeAndRestoreFocus]);

  return (
    <div ref={menuRef} className="session-export-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="ah-tree-copy-btn"
        aria-label={triggerLabel}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((previous) => !previous);
        }}
      >
        <IconMoreHorizontal size={15} />
      </button>
      {open ? (
        <div
          ref={popoverRef}
          className="session-menu-popover"
          role="menu"
          tabIndex={-1}
          onKeyDown={handleMenuKeyDown}
          onClick={closeMenu}
        >
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              closeAndRestoreFocus();
              void onExport('markdown');
            }}
          >
            <IconFileText size={14} />
            <span>{t.exportMd}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              closeAndRestoreFocus();
              void onExport('json');
            }}
          >
            <IconCodeLab size={14} />
            <span>{t.exportJson}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              closeAndRestoreFocus();
              void onExport('copy-markdown');
            }}
          >
            <IconCopy size={14} />
            <span>{t.copyAsMarkdown}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              closeMenu();
              onToggleArchive();
            }}
          >
            {showArchived ? <IconRestore size={14} /> : <IconArchive size={14} />}
            <span>{showArchived ? (isEn ? 'Restore session' : '恢复会话') : (isEn ? 'Archive session' : '归档会话')}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

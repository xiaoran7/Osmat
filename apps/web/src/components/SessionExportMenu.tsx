/**
 * Reusable accessible session export popover (`SessionExportMenu.tsx`).
 * Provides Download Markdown (.md), Download JSON (.json), and Copy as Markdown
 * for both local Osmat and remote AgentHub sessions.
 * Mounted locally inside its trigger container (no teleport) with `useMenuPopoverKeyboard`
 * and `registerOverlayBackHandler`.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pin, PinOff } from 'lucide-react';
import type { SessionGroup } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { SessionExportAction } from '../lib/sessionExport';
import { useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import {
  IconArchive,
  IconCodeLab,
  IconCopy,
  IconDownload,
  IconFileText,
  IconGlobe,
  IconImage,
  IconMoreHorizontal,
  IconPrinter,
  IconRestore,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';
import { SessionMoveToGroupMenu, useSidebarMenu } from './SidebarGroupSection';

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
  const { closeAndRestoreFocus, menuProps } = useMenuPopoverKeyboard({
    open,
    menuRef: popoverRef,
    triggerRef,
    onClose: closeMenu,
    ariaLabel: t.exportMenuAria,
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
          {...menuProps}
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
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              handleSelect('html');
            }}
          >
            <IconGlobe size={14} />
            <span>{t.exportHtml}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              handleSelect('print');
            }}
          >
            <IconPrinter size={14} />
            <span>{t.exportPrintPdf}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              handleSelect('png');
            }}
          >
            <IconImage size={14} />
            <span>{t.exportPng}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export interface RemoteSessionRowMenuProps {
  title: string;
  showArchived: boolean;
  pinned?: boolean;
  onTogglePin?: () => void;
  groups?: readonly SessionGroup[];
  currentGroupId?: string | null;
  onMoveToGroup?: (groupId: string | null) => void;
  onCreateGroup?: () => void;
  onExport: (action: SessionExportAction) => void | Promise<unknown>;
  onToggleArchive: () => void;
}

export function RemoteSessionRowMenu({
  title,
  showArchived,
  pinned,
  onTogglePin,
  groups,
  currentGroupId,
  onMoveToGroup,
  onCreateGroup,
  onExport,
  onToggleArchive,
}: RemoteSessionRowMenuProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [open, setOpen] = useState(false);

  const closeMenu = useCallback(() => setOpen(false), []);
  const cleanTitle = title.trim();
  const triggerLabel = isEn
    ? (cleanTitle ? `More actions for ${cleanTitle}` : 'More session actions')
    : (cleanTitle ? `${cleanTitle} 的更多操作` : '更多会话操作');
  const { triggerRef, renderMenu, closeAndRestoreFocus } = useSidebarMenu(open, closeMenu, triggerLabel);

  return (
    <div className="session-export-menu-wrap">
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
      {open ? renderMenu(
        <>
          {!showArchived && onTogglePin && (
            <button type="button" role="menuitem" className="session-menu-item"
              onClick={() => { closeAndRestoreFocus(); onTogglePin(); }}>
              {pinned ? <PinOff size={14} /> : <Pin size={14} />}
              <span>{pinned ? t.unpinChat : t.pinChat}</span>
            </button>
          )}
          {onMoveToGroup ? (
            <SessionMoveToGroupMenu
              groups={groups ?? []}
              currentGroupId={currentGroupId}
              isEn={isEn}
              onMoveToGroup={onMoveToGroup}
              onCreateGroup={onCreateGroup}
              onAfterSelect={closeAndRestoreFocus}
            />
          ) : null}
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
              closeAndRestoreFocus();
              void onExport('html');
            }}
          >
            <IconGlobe size={14} />
            <span>{t.exportHtml}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              closeAndRestoreFocus();
              void onExport('print');
            }}
          >
            <IconPrinter size={14} />
            <span>{t.exportPrintPdf}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="session-menu-item"
            onClick={(event) => {
              event?.stopPropagation?.();
              closeAndRestoreFocus();
              void onExport('png');
            }}
          >
            <IconImage size={14} />
            <span>{t.exportPng}</span>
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
        </>
      ) : null}
    </div>
  );
}

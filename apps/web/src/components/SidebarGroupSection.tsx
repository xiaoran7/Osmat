/**
 * Collapsible sidebar folder header row & reusable Move-to-Group menu items (`SidebarGroupSection.tsx`).
 * Uses project SVG icons only, font weights 400/500/600, `tabular-nums` counts, and keyboard-accessible overlays.
 * Author: Tanner
 */
import { memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { SessionGroup } from '@osmat/protocol';
import type { SidebarGroupHeaderEntry } from '../lib/sidebarSessionGroups';
import { handleRovingTabKeyDown, useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import { getActiveCssZoom } from '../utils/desktopZoom';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronRight,
  IconEdit,
  IconFolder,
  IconFolderOff,
  IconFolderPlus,
  IconMoreHorizontal,
  IconTrash,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export function useSidebarMenu(open: boolean, onClose: () => void, ariaLabel: string) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const keyboard = useMenuPopoverKeyboard({ open, menuRef, triggerRef, onClose, ariaLabel });
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const popup = menuRef.current;
    const tree = trigger?.closest('nav');
    const sidebar = trigger?.closest<HTMLElement>('.remote-sidebar');
    const outside = (event: PointerEvent) => {
      if (!trigger?.contains(event.target as Node) && !popup?.contains(event.target as Node)) onClose();
    };
    const unregister = registerOverlayBackHandler(keyboard.closeAndRestoreFocus);
    document.addEventListener('pointerdown', outside);
    const place = () => {
      if (!popup || !sidebar || !trigger) return;
      const bounds = sidebar.getBoundingClientRect();
      const list = tree?.getBoundingClientRect() ?? bounds;
      const row = trigger.getBoundingClientRect();
      const zoom = getActiveCssZoom();
      const top = (row.top - bounds.top) / zoom - 4;
      const bottom = (row.bottom - bounds.top) / zoom + 4;
      let above = top - (list.top - bounds.top) / zoom;
      let below = (list.bottom - bounds.top) / zoom - bottom;
      if (!tree || Math.max(above, below) < 160 || list.top < bounds.top || list.bottom > bounds.bottom) {
        const inset = getComputedStyle(sidebar);
        above = top - parseFloat(inset.paddingTop);
        below = sidebar.clientHeight - bottom - parseFloat(inset.paddingBottom);
      }
      const up = below < popup.scrollHeight && above > below;
      const available = Math.max(0, Math.floor(up ? above : below));
      popup.style.top = up ? 'auto' : `${sidebar.scrollTop + bottom}px`;
      popup.style.bottom = up ? `${sidebar.clientHeight - sidebar.scrollTop - top}px` : 'auto';
      popup.style.maxHeight = `${available}px`;
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (tree) observer?.observe(tree);
    if (sidebar) observer?.observe(sidebar);
    if (trigger) observer?.observe(trigger);
    if (popup) observer?.observe(popup);
    const mutationObserver = popup && typeof MutationObserver !== 'undefined'
      ? new MutationObserver(place)
      : null;
    if (popup && mutationObserver) mutationObserver.observe(popup, { childList: true, subtree: true });
    tree?.addEventListener('scroll', onClose);
    sidebar?.addEventListener('scroll', onClose);
    return () => {
      unregister();
      observer?.disconnect();
      mutationObserver?.disconnect();
      tree?.removeEventListener('scroll', onClose);
      sidebar?.removeEventListener('scroll', onClose);
      document.removeEventListener('pointerdown', outside);
    };
  }, [open, onClose, keyboard.closeAndRestoreFocus]);
  const renderMenu = (children: ReactNode) => {
    const sidebar = triggerRef.current?.closest('.remote-sidebar');
    const menu = <div ref={menuRef} className="session-menu-popover" {...keyboard.menuProps} onClick={onClose}>{children}</div>;
    return sidebar ? createPortal(menu, sidebar) : menu;
  };
  return { triggerRef, renderMenu, closeAndRestoreFocus: keyboard.closeAndRestoreFocus };
}

export interface SidebarTabActionBarProps {
  isEn: boolean;
  activeTab: 'all' | 'pinned' | 'archived';
  activeCount: number;
  hasPinnedItems: boolean;
  showPinned: boolean;
  batchMode: boolean;
  batchDeleting?: boolean;
  selectedCount: number;
  filterAllLabel: string;
  filterPinnedLabel: string;
  filterArchivedLabel: string;
  onSelectTab: (next: 'all' | 'pinned' | 'archived') => void;
  onFinishBatch: () => void;
}

export function SidebarTabActionBar({
  isEn,
  activeTab,
  activeCount,
  hasPinnedItems,
  showPinned,
  batchMode,
  batchDeleting = false,
  selectedCount,
  filterAllLabel,
  filterPinnedLabel,
  filterArchivedLabel,
  onSelectTab,
  onFinishBatch,
}: SidebarTabActionBarProps) {
  if (batchMode) return (
    <div className="ah-sb-archive-bar">
      <span role="status">{isEn ? `${selectedCount} selected` : `已选 ${selectedCount} 项`}</span>
      <button type="button" className="ah-sb-batch-done" disabled={batchDeleting} onClick={onFinishBatch}>
        {isEn ? 'Done' : '完成'}
      </button>
    </div>
  );
  return (
    <div className="ah-sb-archive-bar">
      <div
        className="ah-sb-archive-tabs"
        role="tablist"
        aria-label={isEn ? 'Session archive view' : '会话归档视图'}
        onKeyDown={(e) => handleRovingTabKeyDown(
          e,
          hasPinnedItems || showPinned ? (['all', 'pinned', 'archived'] as const) : (['all', 'archived'] as const),
          activeTab,
          onSelectTab,
        )}
      >
        <button
          type="button"
          role="tab"
          tabIndex={activeTab === 'all' ? 0 : -1}
          aria-selected={activeTab === 'all'}
          className={`ah-sb-archive-tab${activeTab === 'all' ? ' active' : ''}`}
          onClick={() => onSelectTab('all')}
        >
          <span>{filterAllLabel}</span>
          <span className="tabular">{activeCount}</span>
        </button>
        {hasPinnedItems || showPinned ? (
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'pinned' ? 0 : -1}
            aria-selected={activeTab === 'pinned'}
            className={`ah-sb-archive-tab${activeTab === 'pinned' ? ' active' : ''}`}
            onClick={() => onSelectTab('pinned')}
          >
            <span>{filterPinnedLabel}</span>
          </button>
        ) : null}
        <button
          type="button"
          role="tab"
          tabIndex={activeTab === 'archived' ? 0 : -1}
          aria-selected={activeTab === 'archived'}
          className={`ah-sb-archive-tab${activeTab === 'archived' ? ' active' : ''}`}
          onClick={() => onSelectTab('archived')}
        >
          <span>{filterArchivedLabel}</span>
        </button>
      </div>
    </div>
  );
}

export interface SidebarGroupHeaderRowProps {
  entry: SidebarGroupHeaderEntry;
  isEn: boolean;
  onToggleCollapse: (groupId: string | null) => void;
  onRenameGroup: (group: SessionGroup) => void;
  onReorderGroup: (groupId: string, direction: 'up' | 'down') => void;
  onDeleteGroup: (group: SessionGroup, memberCount: number) => void;
}

export const SidebarGroupHeaderRow = memo(function SidebarGroupHeaderRow({
  entry,
  isEn,
  onToggleCollapse,
  onRenameGroup,
  onReorderGroup,
  onDeleteGroup,
}: SidebarGroupHeaderRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  const group = entry.group;
  const moreLabel = group
    ? (isEn ? `Folder actions for ${group.name}` : `分组「${group.name}」的更多操作`)
    : (isEn ? 'Folder actions' : '分组操作');
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const { triggerRef, renderMenu, closeAndRestoreFocus } = useSidebarMenu(menuOpen, closeMenu, moreLabel);

  const canMoveUp = Boolean(group && (entry.index ?? 0) > 0);
  const canMoveDown = Boolean(group && typeof entry.index === 'number' && typeof entry.totalGroups === 'number' && entry.index < entry.totalGroups - 1);

  return (
    <div className={`ah-sb-group-header${entry.collapsed ? ' is-collapsed' : ''}${group ? '' : ' is-ungrouped'}`}>
      <button
        type="button"
        className="ah-sb-group-toggle"
        aria-expanded={!entry.collapsed}
        onClick={() => onToggleCollapse(entry.groupId)}
      >
        <IconChevronRight size={13} className={`ah-sb-group-caret${entry.collapsed ? '' : ' is-open'}`} />
        <span className="ah-sb-group-icon" aria-hidden="true">
          {group ? <IconFolder size={13} /> : <IconFolderOff size={13} />}
        </span>
        <span className="ah-sb-group-name" title={entry.label}>{entry.label}</span>
        <span className="ah-sb-group-count tabular">{entry.count}</span>
      </button>

      {group ? (
        <div className="ah-sb-group-menu-wrap">
          <button
            ref={triggerRef}
            type="button"
            className="ah-sb-group-more-btn"
            aria-label={moreLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((prev) => !prev);
            }}
          >
            <IconMoreHorizontal size={14} />
          </button>
          {menuOpen ? renderMenu(
            <>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item"
                onClick={(e) => {
                  e.stopPropagation();
                  closeMenu();
                  onRenameGroup(group);
                }}
              >
                <IconEdit size={13} />
                <span>{isEn ? 'Rename folder' : '重命名'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item"
                disabled={!canMoveUp}
                onClick={(e) => {
                  e.stopPropagation();
                  closeAndRestoreFocus();
                  if (canMoveUp) onReorderGroup(group.id, 'up');
                }}
              >
                <IconArrowUp size={13} />
                <span>{isEn ? 'Move up' : '上移'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item"
                disabled={!canMoveDown}
                onClick={(e) => {
                  e.stopPropagation();
                  closeAndRestoreFocus();
                  if (canMoveDown) onReorderGroup(group.id, 'down');
                }}
              >
                <IconArrowDown size={13} />
                <span>{isEn ? 'Move down' : '下移'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item danger"
                onClick={(e) => {
                  e.stopPropagation();
                  closeMenu();
                  onDeleteGroup(group, entry.count);
                }}
              >
                <IconTrash size={13} />
                <span>{isEn ? 'Delete folder' : '删除分组'}</span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

export interface SessionMoveToGroupMenuProps {
  groups: readonly SessionGroup[];
  currentGroupId?: string | null;
  isEn: boolean;
  onMoveToGroup: (groupId: string | null) => void;
  onCreateGroup?: () => void;
  onAfterSelect: () => void;
}

/**
 * Reusable Move-to-Group menu section rendered identically inside both
 * `LocalSessionActions` and `RemoteSessionRowMenu` for dual-track parity.
 * All interactive choices are `role="menuitem"` inside the parent `role="menu"`
 * so ArrowUp/ArrowDown/Home/End/Escape work uniformly.
 */
export function SessionMoveToGroupMenu({
  groups,
  currentGroupId,
  isEn,
  onMoveToGroup,
  onCreateGroup,
  onAfterSelect,
}: SessionMoveToGroupMenuProps) {
  const [expanded, setExpanded] = useState(false);
  const normalizedCurrent = typeof currentGroupId === 'string' && currentGroupId.trim() ? currentGroupId.trim() : null;

  return (
    <div className="session-menu-group-block" role="none" onClick={(event) => event.stopPropagation()}>
      <div className="session-menu-divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="session-menu-item session-menu-subtrigger"
        aria-expanded={expanded}
        onClick={(event) => {
          event?.stopPropagation?.();
          setExpanded((prev) => !prev);
        }}
      >
        <IconFolder size={14} />
        <span className="session-menu-subtrigger-label">{isEn ? 'Move to folder' : '移入分组'}</span>
        <IconChevronRight size={13} className={`ah-sb-group-caret${expanded ? ' is-open' : ''}`} />
      </button>
      {expanded ? (
        <div className="session-menu-sublist" role="none">
          {groups.map((group) => {
            const active = normalizedCurrent === group.id;
            return (
              <button
                key={group.id}
                type="button"
                role="menuitem"
                className={`session-menu-item session-menu-subitem${active ? ' is-active' : ''}`}
                onClick={(event) => {
                  event?.stopPropagation?.();
                  onAfterSelect();
                  onMoveToGroup(group.id);
                }}
              >
                <span className="session-menu-check-slot" aria-hidden="true">
                  {active ? <IconCheck size={12} /> : null}
                </span>
                <span className="session-menu-subitem-name">{group.name}</span>
              </button>
            );
          })}
          <button
            type="button"
            role="menuitem"
            className={`session-menu-item session-menu-subitem${normalizedCurrent === null ? ' is-active' : ''}`}
            onClick={(event) => {
              event?.stopPropagation?.();
              onAfterSelect();
              onMoveToGroup(null);
            }}
          >
            <span className="session-menu-check-slot" aria-hidden="true">
              {normalizedCurrent === null ? <IconCheck size={12} /> : null}
            </span>
            <span className="session-menu-subitem-name">{isEn ? 'Ungrouped' : '未分组'}</span>
          </button>
          {onCreateGroup ? (
            <button
              type="button"
              role="menuitem"
              className="session-menu-item session-menu-subitem"
              onClick={(event) => {
                event?.stopPropagation?.();
                onAfterSelect();
                onCreateGroup();
              }}
            >
              <IconFolderPlus size={12} />
              <span className="session-menu-subitem-name">{isEn ? 'New folder…' : '新建分组…'}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Osmat — Global Keyboard Shortcut & Escape Dismissal Hook (`useAppGlobalShortcuts.ts`).
 * Extracted from App.tsx to keep App.tsx well below the 800-line limit while preserving exact handler priority.
 * Author: Tanner
 */
import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { consumeTopOverlayBack } from '../components/Primitives';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from './experienceContinuity';
import { resolveGlobalShortcutAction } from './globalShortcutGuard';

export interface UseAppGlobalShortcutsOptions {
  storeRef: RefObject<OsmatProductStore>;
  switchStageRef: RefObject<(nextStage: PrimaryStageId, opts?: { clearRemote?: boolean }) => void>;
  stageBackRef: RefObject<() => boolean>;
  dovetEnabledRef: RefObject<boolean>;
  isCompactOverlay: boolean;
  isMobile: boolean;
  localChatId: string | undefined;
  shortcutsModalOpen: boolean;
  setShortcutsModalOpen: Dispatch<SetStateAction<boolean>>;
}

export function useAppGlobalShortcuts({
  storeRef,
  switchStageRef,
  stageBackRef,
  dovetEnabledRef,
  isCompactOverlay,
  isMobile,
  localChatId,
  shortcutsModalOpen,
  setShortcutsModalOpen,
}: UseAppGlobalShortcutsOptions): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const s = storeRef.current;

      if (event.key === 'Escape') {
        if (event.defaultPrevented || event.isComposing) return;
        if (consumeTopOverlayBack()) {
          event.preventDefault();
          return;
        }
        if (typeof document !== 'undefined' && document.querySelector('dialog[open]')) {
          return;
        }
        if (shortcutsModalOpen) {
          event.preventDefault();
          setShortcutsModalOpen(false);
        } else if (s.commandPaletteOpen) {
          event.preventDefault();
          s.setCommandPaletteOpen(false);
        } else if (s.checkpointsModalOpen) {
          event.preventDefault();
          s.setCheckpointsModalOpen(false);
        } else if (s.settingsOpen) {
          event.preventDefault();
          s.setSettingsOpen(false);
        } else if (s.findInChatOpen) {
          event.preventDefault();
          s.setFindInChatOpen(false);
        } else if ((isMobile || isCompactOverlay) && s.rightSidebarOpen) {
          event.preventDefault();
          if (s.rightSidebarTab !== 'overview') s.setRightSidebarTab('overview');
          else s.setRightSidebarOpen(false);
        } else if (isMobile && s.drawerOpen) {
          event.preventDefault();
          s.setDrawerOpen(false);
        } else if (stageBackRef.current()) event.preventDefault();
        return;
      }

      const action = resolveGlobalShortcutAction(event, {
        settingsOpen: s.settingsOpen,
        commandPaletteOpen: s.commandPaletteOpen,
        checkpointsModalOpen: s.checkpointsModalOpen,
        shortcutsModalOpen,
        dovetEnabled: dovetEnabledRef.current,
        hasLocalChat: Boolean(localChatId),
      });
      if (!action) return;

      event.preventDefault();
      if (action === 'toggle-command-palette') {
        s.setCommandPaletteOpen(!s.commandPaletteOpen);
      } else if (action === 'toggle-shortcuts-modal') {
        setShortcutsModalOpen((prev) => !prev);
      } else if (action === 'focus-sidebar-search') {
        if (isMobile) s.setDrawerOpen(true);
        else if (s.sidebarCollapsed) s.toggleSidebarCollapsed();
        window.requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.ah-sb-search-box input')?.focus());
      } else if (action === 'open-dovet') {
        switchStageRef.current('dovet');
        window.requestAnimationFrame(() => document.getElementById('osmat-main-content')?.focus({ preventScroll: true }));
      } else if (action === 'toggle-left-sidebar') {
        if (isMobile) s.setDrawerOpen(!s.drawerOpen);
        else s.toggleSidebarCollapsed();
      } else if (action === 'toggle-right-sidebar') {
        s.setRightSidebarOpen(!s.rightSidebarOpen);
      } else if (action === 'toggle-find-in-chat') {
        s.setFindInChatOpen(!s.findInChatOpen);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    dovetEnabledRef,
    isCompactOverlay,
    isMobile,
    localChatId,
    setShortcutsModalOpen,
    shortcutsModalOpen,
    stageBackRef,
    storeRef,
    switchStageRef,
  ]);
}

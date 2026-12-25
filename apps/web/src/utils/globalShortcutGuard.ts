/** Pure modal guard and shortcut resolver for global App.tsx keydown shortcuts. Author: Tanner */

export interface ModalShortcutDocLike {
  querySelector(selector: string): Element | null;
}

export interface ModalShortcutGuardState {
  settingsOpen: boolean;
  commandPaletteOpen: boolean;
  checkpointsModalOpen: boolean;
  shortcutsModalOpen?: boolean;
}

export interface GlobalShortcutKeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  target?: EventTarget | null;
}

export interface GlobalShortcutContext extends ModalShortcutGuardState {
  dovetEnabled: boolean;
  hasActiveChat: boolean;
}

export type GlobalShortcutAction =
  | 'toggle-command-palette'
  | 'toggle-shortcuts-modal'
  | 'focus-sidebar-search'
  | 'open-dovet'
  | 'toggle-left-sidebar'
  | 'toggle-right-sidebar'
  | 'toggle-find-in-chat'
  | null;

export const NATIVE_OPEN_DIALOG_SELECTOR = 'dialog[open]';
export const OTHER_OPEN_DIALOG_SELECTOR = 'dialog[open]:not(.cmdk-dialog), .rd-overlay, .ht-sheet-backdrop';
export const OTHER_NON_SHORTCUTS_DIALOG_SELECTOR = 'dialog[open]:not(.shortcuts-dialog), .rd-overlay, .ht-sheet-backdrop';
export const ANY_OPEN_DIALOG_SELECTOR = 'dialog[open], .rd-overlay, .ht-sheet-backdrop';

export function isEditableShortcutTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown; getAttribute?: (name: string) => string | null };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  const ce = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
  return ce === '' || ce === 'true';
}

function getDefaultDocument(): ModalShortcutDocLike | null {
  return typeof document !== 'undefined' ? document : null;
}

export function evaluateModalShortcutGate(
  state: ModalShortcutGuardState,
  doc: ModalShortcutDocLike | null = getDefaultDocument(),
): { canToggleCommandPalette: boolean; canRunGlobalShortcuts: boolean } {
  const hasOtherModal =
    state.settingsOpen ||
    state.checkpointsModalOpen ||
    Boolean(state.shortcutsModalOpen) ||
    Boolean(doc?.querySelector(OTHER_OPEN_DIALOG_SELECTOR));
  const hasAnyModal =
    hasOtherModal ||
    state.commandPaletteOpen ||
    Boolean(doc?.querySelector(ANY_OPEN_DIALOG_SELECTOR));

  return {
    canToggleCommandPalette: !hasOtherModal,
    canRunGlobalShortcuts: !hasAnyModal,
  };
}

export interface EscapeKeyEventLike {
  defaultPrevented: boolean;
  isComposing: boolean;
  preventDefault(): void;
}

export function handleGlobalEscapePrecheck(
  event: EscapeKeyEventLike,
  consumeTopOverlayBack: () => boolean,
  doc: ModalShortcutDocLike | null = getDefaultDocument(),
): boolean {
  if (event.defaultPrevented || event.isComposing) return true;
  if (doc?.querySelector(NATIVE_OPEN_DIALOG_SELECTOR)) return true;
  if (consumeTopOverlayBack()) {
    event.preventDefault();
    return true;
  }
  return false;
}

export function resolveGlobalShortcutAction(
  event: GlobalShortcutKeyEventLike,
  context: GlobalShortcutContext,
  doc: ModalShortcutDocLike | null = getDefaultDocument(),
): GlobalShortcutAction {
  if (event.defaultPrevented) return null;
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  const gate = evaluateModalShortcutGate(context, doc);

  if (mod && !event.shiftKey && !event.altKey && key === 'k') {
    return gate.canToggleCommandPalette ? 'toggle-command-palette' : null;
  }

  if (mod && !event.shiftKey && !event.altKey && (event.key === '/' || event.code === 'Slash')) {
    if (event.isComposing || event.repeat) return null;
    const hasCoveringModal =
      context.commandPaletteOpen ||
      context.checkpointsModalOpen ||
      Boolean(doc?.querySelector(OTHER_NON_SHORTCUTS_DIALOG_SELECTOR));
    if (context.shortcutsModalOpen) {
      return hasCoveringModal ? null : 'toggle-shortcuts-modal';
    }
    if (isEditableShortcutTarget(event.target)) return null;
    if (context.settingsOpen || hasCoveringModal) return null;
    return 'toggle-shortcuts-modal';
  }

  if (!gate.canRunGlobalShortcuts) {
    return null;
  }

  if (event.altKey && !mod && !event.isComposing && !isEditableShortcutTarget(event.target)) {
    if (key === '1' || key === '2' || event.code === 'Digit1' || event.code === 'Digit2') {
      return 'focus-sidebar-search';
    }
    if ((key === '3' || event.code === 'Digit3') && context.dovetEnabled) {
      return 'open-dovet';
    }
  }
  if (mod && !event.shiftKey && !event.altKey && key === 'b') {
    return 'toggle-left-sidebar';
  }
  if (mod && !event.shiftKey && !event.altKey && key === 'i') {
    return 'toggle-right-sidebar';
  }
  if (mod && !event.altKey && key === 'f' && context.hasActiveChat) {
    return 'toggle-find-in-chat';
  }

  return null;
}

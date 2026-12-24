/**
 * Behavioral regression tests for global shortcut modal dialog guards (`global-shortcut-guard.test.ts`).
 * Covers Alt+1/2/3, Ctrl+B, Ctrl+I, Ctrl+F, and Ctrl+K/Cmd+K across four modal states:
 * no dialog open, only CommandPaletteModal open, CheckpointsModal open, and another dialog[open] modal.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  ANY_OPEN_DIALOG_SELECTOR,
  OTHER_OPEN_DIALOG_SELECTOR,
  evaluateModalShortcutGate,
  resolveGlobalShortcutAction,
  type GlobalShortcutContext,
  type GlobalShortcutKeyEventLike,
  type ModalShortcutDocLike,
} from '../src/utils/globalShortcutGuard';

function makeKeyEvent(overrides: Partial<GlobalShortcutKeyEventLike>): GlobalShortcutKeyEventLike {
  return {
    key: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

function makeContext(overrides: Partial<GlobalShortcutContext> = {}): GlobalShortcutContext {
  return {
    settingsOpen: false,
    commandPaletteOpen: false,
    checkpointsModalOpen: false,
    dovetEnabled: true,
    hasLocalChat: true,
    ...overrides,
  };
}

function makeDoc(openDialogs: Array<{ isCmdk?: boolean }>): ModalShortcutDocLike {
  const fakeElement = {} as Element;
  return {
    querySelector(selector: string): Element | null {
      if (selector === OTHER_OPEN_DIALOG_SELECTOR) {
        return openDialogs.some((d) => !d.isCmdk) ? fakeElement : null;
      }
      if (selector === ANY_OPEN_DIALOG_SELECTOR) {
        return openDialogs.length > 0 ? fakeElement : null;
      }
      return null;
    },
  };
}

const SHELL_SHORTCUTS: Array<{ name: string; event: GlobalShortcutKeyEventLike; expected: string }> = [
  { name: 'Alt+1', event: makeKeyEvent({ key: '1', altKey: true }), expected: 'focus-sidebar-search' },
  { name: 'Alt+2', event: makeKeyEvent({ key: '2', altKey: true }), expected: 'focus-sidebar-search' },
  { name: 'Alt+3', event: makeKeyEvent({ key: '3', altKey: true }), expected: 'open-dovet' },
  { name: 'Ctrl+B', event: makeKeyEvent({ key: 'b', ctrlKey: true }), expected: 'toggle-left-sidebar' },
  { name: 'Ctrl+I', event: makeKeyEvent({ key: 'i', ctrlKey: true }), expected: 'toggle-right-sidebar' },
  { name: 'Ctrl+F', event: makeKeyEvent({ key: 'f', ctrlKey: true }), expected: 'toggle-find-in-chat' },
];

describe('Global shortcut modal dialog guard', () => {
  it('allows all global shell shortcuts and Ctrl+K/Cmd+K when no modal dialog is open', () => {
    const ctx = makeContext();
    const doc = makeDoc([]);

    expect(evaluateModalShortcutGate(ctx, doc)).toEqual({
      canToggleCommandPalette: true,
      canRunGlobalShortcuts: true,
    });

    for (const { event, expected } of SHELL_SHORTCUTS) {
      expect(resolveGlobalShortcutAction(event, ctx, doc)).toBe(expected);
    }

    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), ctx, doc)).toBe('toggle-command-palette');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'K', metaKey: true }), ctx, doc)).toBe('toggle-command-palette');
  });

  it('blocks Alt+1/2/3, Ctrl+B, Ctrl+I, and Ctrl+F when only CommandPaletteModal is open, while preserving Ctrl+K/Cmd+K toggle', () => {
    const ctx = makeContext({ commandPaletteOpen: true });
    const doc = makeDoc([{ isCmdk: true }]);

    expect(evaluateModalShortcutGate(ctx, doc)).toEqual({
      canToggleCommandPalette: true,
      canRunGlobalShortcuts: false,
    });

    for (const { event } of SHELL_SHORTCUTS) {
      expect(resolveGlobalShortcutAction(event, ctx, doc)).toBeNull();
    }

    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), ctx, doc)).toBe('toggle-command-palette');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', metaKey: true }), ctx, doc)).toBe('toggle-command-palette');
  });

  it('blocks all global shortcuts including Ctrl+K/Cmd+K when CheckpointsModal is open', () => {
    const ctx = makeContext({ checkpointsModalOpen: true });
    const doc = makeDoc([{ isCmdk: false }]);

    expect(evaluateModalShortcutGate(ctx, doc)).toEqual({
      canToggleCommandPalette: false,
      canRunGlobalShortcuts: false,
    });

    for (const { event } of SHELL_SHORTCUTS) {
      expect(resolveGlobalShortcutAction(event, ctx, doc)).toBeNull();
    }
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), ctx, doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', metaKey: true }), ctx, doc)).toBeNull();
  });

  it('blocks all global shortcuts including Ctrl+K/Cmd+K when another native dialog[open] is active', () => {
    const ctx = makeContext();
    const doc = makeDoc([{ isCmdk: false }]);

    expect(evaluateModalShortcutGate(ctx, doc)).toEqual({
      canToggleCommandPalette: false,
      canRunGlobalShortcuts: false,
    });

    for (const { event } of SHELL_SHORTCUTS) {
      expect(resolveGlobalShortcutAction(event, ctx, doc)).toBeNull();
    }
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), ctx, doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', metaKey: true }), ctx, doc)).toBeNull();

    // Even if commandPaletteOpen flag is also set, another open dialog blocks Ctrl+K
    const mixedCtx = makeContext({ commandPaletteOpen: true });
    const mixedDoc = makeDoc([{ isCmdk: true }, { isCmdk: false }]);
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), mixedCtx, mixedDoc)).toBeNull();
  });

  it('blocks all shortcuts when settingsOpen is true and works safely without a DOM document', () => {
    expect(evaluateModalShortcutGate(makeContext({ settingsOpen: true }), null)).toEqual({
      canToggleCommandPalette: false,
      canRunGlobalShortcuts: false,
    });
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), makeContext({ settingsOpen: true }), null)).toBeNull();

    // Non-DOM environment (default doc resolves safely to null when document is undefined)
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'b', ctrlKey: true }), makeContext())).toBe('toggle-left-sidebar');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'b', ctrlKey: true }), makeContext({ commandPaletteOpen: true }))).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), makeContext({ commandPaletteOpen: true }))).toBe('toggle-command-palette');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), makeContext({ checkpointsModalOpen: true }))).toBeNull();
  });

  it('preserves existing feature gating for Alt+3 (dovetEnabled) and Ctrl+F (hasLocalChat)', () => {
    const doc = makeDoc([]);
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '3', altKey: true }), makeContext({ dovetEnabled: false }), doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'f', ctrlKey: true }), makeContext({ hasLocalChat: false }), doc)).toBeNull();
  });
});

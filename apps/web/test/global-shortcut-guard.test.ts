/**
 * Behavioral regression tests for global shortcut modal dialog guards (`global-shortcut-guard.test.ts`).
 * Covers Alt+1/2/3, Ctrl+B, Ctrl+I, Ctrl+F, and Ctrl+K/Cmd+K across four modal states:
 * no dialog open, only CommandPaletteModal open, CheckpointsModal open, and another dialog[open] modal.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ANY_OPEN_DIALOG_SELECTOR,
  NATIVE_OPEN_DIALOG_SELECTOR,
  OTHER_NON_SHORTCUTS_DIALOG_SELECTOR,
  OTHER_OPEN_DIALOG_SELECTOR,
  evaluateModalShortcutGate,
  handleGlobalEscapePrecheck,
  resolveGlobalShortcutAction,
  type GlobalShortcutContext,
  type GlobalShortcutKeyEventLike,
  type ModalShortcutDocLike,
} from '../src/utils/globalShortcutGuard';
import {
  buildCanvasKeyInputPayload,
  isCanvasFocusReleaseShortcut,
} from '../src/lib/remoteDesktopInput';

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
    hasActiveChat: true,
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

  it('preserves existing feature gating for Alt+3 (dovetEnabled) and Ctrl+F (hasActiveChat)', () => {
    const doc = makeDoc([]);
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '3', altKey: true }), makeContext({ dovetEnabled: false }), doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'f', ctrlKey: true }), makeContext({ hasActiveChat: false }), doc)).toBeNull();
  });

  it('blocks Ctrl+K/B/I/F and shell shortcuts when .rd-overlay is active while preserving remote key payload forwarding and Escape back consumption', () => {
    const fakeEl = {} as Element;
    const selectorMatchesOverlay = (selector: string, classToken: string): boolean =>
      selector.split(',').some((part) => part.trim() === classToken);
    const rdOverlayDoc: ModalShortcutDocLike = {
      querySelector(selector: string): Element | null {
        return selectorMatchesOverlay(selector, '.rd-overlay') ? fakeEl : null;
      },
    };
    const ctx = makeContext();

    expect(OTHER_OPEN_DIALOG_SELECTOR).toContain('.rd-overlay');
    expect(OTHER_NON_SHORTCUTS_DIALOG_SELECTOR).toContain('.rd-overlay');
    expect(ANY_OPEN_DIALOG_SELECTOR).toContain('.rd-overlay');
    expect(NATIVE_OPEN_DIALOG_SELECTOR).toBe('dialog[open]');
    expect(evaluateModalShortcutGate(ctx, rdOverlayDoc)).toEqual({
      canToggleCommandPalette: false,
      canRunGlobalShortcuts: false,
    });

    const remoteShortcuts = [
      { key: 'k', code: 'KeyK', ctrlKey: true },
      { key: 'b', code: 'KeyB', ctrlKey: true },
      { key: 'i', code: 'KeyI', ctrlKey: true },
      { key: 'f', code: 'KeyF', ctrlKey: true },
    ];
    for (const shortcut of remoteShortcuts) {
      expect(resolveGlobalShortcutAction(makeKeyEvent(shortcut), ctx, rdOverlayDoc)).toBeNull();
      expect(
        buildCanvasKeyInputPayload({
          key: shortcut.key,
          code: shortcut.code,
          ctrlKey: shortcut.ctrlKey,
          altKey: false,
          shiftKey: false,
          metaKey: false,
        }),
      ).toEqual({
        kind: 'key',
        key: shortcut.key,
        code: shortcut.code,
        state: 'press',
        ctrl: true,
        alt: false,
        shift: false,
        meta: false,
      });
    }
    const slash = { key: '/', code: 'Slash', ctrlKey: true };
    expect(resolveGlobalShortcutAction(makeKeyEvent(slash), ctx, rdOverlayDoc)).toBeNull();
    expect(buildCanvasKeyInputPayload({ ...slash, altKey: false, shiftKey: false, metaKey: false })).toBeNull();
    for (const { event } of SHELL_SHORTCUTS) {
      expect(resolveGlobalShortcutAction(event, ctx, rdOverlayDoc)).toBeNull();
    }

    const consumeTopOverlayBack = vi.fn(() => true);
    const escEvent = { defaultPrevented: false, isComposing: false, preventDefault: vi.fn() };
    expect(handleGlobalEscapePrecheck(escEvent, consumeTopOverlayBack, rdOverlayDoc)).toBe(true);
    expect(consumeTopOverlayBack).toHaveBeenCalledTimes(1);
    expect(escEvent.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('blocks all global shortcuts when .ht-sheet-backdrop is active while still letting Escape trigger consumeTopOverlayBack', () => {
    const fakeEl = {} as Element;
    const sheetBackdropDoc: ModalShortcutDocLike = {
      querySelector(selector: string): Element | null {
        return selector.split(',').some((part) => part.trim() === '.ht-sheet-backdrop') ? fakeEl : null;
      },
    };
    const ctx = makeContext();

    expect(OTHER_OPEN_DIALOG_SELECTOR).toContain('.ht-sheet-backdrop');
    expect(OTHER_NON_SHORTCUTS_DIALOG_SELECTOR).toContain('.ht-sheet-backdrop');
    expect(ANY_OPEN_DIALOG_SELECTOR).toContain('.ht-sheet-backdrop');
    expect(evaluateModalShortcutGate(ctx, sheetBackdropDoc)).toEqual({
      canToggleCommandPalette: false,
      canRunGlobalShortcuts: false,
    });

    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), ctx, sheetBackdropDoc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', metaKey: true }), ctx, sheetBackdropDoc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true }), ctx, sheetBackdropDoc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', code: 'Slash', metaKey: true }), ctx, sheetBackdropDoc)).toBeNull();
    for (const { event } of SHELL_SHORTCUTS) {
      expect(resolveGlobalShortcutAction(event, ctx, sheetBackdropDoc)).toBeNull();
    }

    const consumeTopOverlayBack = vi.fn(() => true);
    const escEvent = { defaultPrevented: false, isComposing: false, preventDefault: vi.fn() };
    expect(handleGlobalEscapePrecheck(escEvent, consumeTopOverlayBack, sheetBackdropDoc)).toBe(true);
    expect(consumeTopOverlayBack).toHaveBeenCalledTimes(1);
    expect(escEvent.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('returns null from resolveGlobalShortcutAction when event.defaultPrevented is true and preserves Ctrl+Alt+Esc focus release', () => {
    const ctx = makeContext();
    const doc = makeDoc([]);

    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: 'k', ctrlKey: true, defaultPrevented: true }),
        ctx,
        doc,
      ),
    ).toBeNull();
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true, defaultPrevented: true }),
        ctx,
        doc,
      ),
    ).toBeNull();
    for (const { event } of SHELL_SHORTCUTS) {
      expect(
        resolveGlobalShortcutAction({ ...event, defaultPrevented: true }, ctx, doc),
      ).toBeNull();
    }

    expect(
      isCanvasFocusReleaseShortcut({
        key: 'Escape',
        code: 'Escape',
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        metaKey: false,
        isComposing: false,
      }),
    ).toBe(true);
  });

  it('ignores Alt+1/2/3 and Option+1/2/3 when focused inside editable targets or during IME composition', () => {
    const ctx = makeContext();
    const doc = makeDoc([]);
    const editableTargets = [
      { tagName: 'INPUT' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
      { tagName: 'DIV', getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null) },
    ];
    const altCombos = [
      { key: '1', code: 'Digit1', altKey: true },
      { key: '2', code: 'Digit2', altKey: true },
      { key: '3', code: 'Digit3', altKey: true },
      { key: '¡', code: 'Digit1', altKey: true },
      { key: '™', code: 'Digit2', altKey: true },
      { key: '£', code: 'Digit3', altKey: true },
    ];

    for (const target of editableTargets) {
      for (const combo of altCombos) {
        expect(
          resolveGlobalShortcutAction(
            makeKeyEvent({ ...combo, target: target as unknown as EventTarget }),
            ctx,
            doc,
          ),
        ).toBeNull();
      }
    }

    for (const combo of altCombos) {
      expect(
        resolveGlobalShortcutAction(
          makeKeyEvent({ ...combo, isComposing: true }),
          ctx,
          doc,
        ),
      ).toBeNull();
    }
  });

  it('matches macOS Option+1/2/3 via event.code outside editable targets and respects dovetEnabled', () => {
    const ctx = makeContext({ dovetEnabled: true });
    const doc = makeDoc([]);
    const nonEditableTarget = { tagName: 'BUTTON' } as unknown as EventTarget;

    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '¡', code: 'Digit1', altKey: true, target: nonEditableTarget }),
        ctx,
        doc,
      ),
    ).toBe('focus-sidebar-search');
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '™', code: 'Digit2', altKey: true, target: nonEditableTarget }),
        ctx,
        doc,
      ),
    ).toBe('focus-sidebar-search');
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '£', code: 'Digit3', altKey: true, target: nonEditableTarget }),
        ctx,
        doc,
      ),
    ).toBe('open-dovet');
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '£', code: 'Digit3', altKey: true, target: nonEditableTarget }),
        makeContext({ dovetEnabled: false }),
        doc,
      ),
    ).toBeNull();
  });

  it('ignores auto-repeat and IME-composing keydowns across Mod+K, Mod+/, Mod+B, Mod+I, Mod+F, and Alt+1/2/3', () => {
    const ctx = makeContext();
    const doc = makeDoc([]);
    const shortcuts: GlobalShortcutKeyEventLike[] = [
      makeKeyEvent({ key: 'k', ctrlKey: true }),
      makeKeyEvent({ key: 'k', metaKey: true }),
      makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true }),
      makeKeyEvent({ key: '/', code: 'Slash', metaKey: true }),
      ...SHELL_SHORTCUTS.map((entry) => entry.event),
    ];

    for (const event of shortcuts) {
      expect(resolveGlobalShortcutAction({ ...event, repeat: true }, ctx, doc)).toBeNull();
      expect(resolveGlobalShortcutAction({ ...event, isComposing: true }, ctx, doc)).toBeNull();
    }

    // Holding Mod+K while CommandPaletteModal is open must not toggle it closed via repeat keydown
    const cmdkCtx = makeContext({ commandPaletteOpen: true });
    const cmdkDoc = makeDoc([{ isCmdk: true }]);
    expect(
      resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true, repeat: true }), cmdkCtx, cmdkDoc),
    ).toBeNull();
    expect(
      resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', metaKey: true, isComposing: true }), cmdkCtx, cmdkDoc),
    ).toBeNull();
  });
});

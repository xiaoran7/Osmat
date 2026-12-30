/**
 * Unit & Behavioral Regression Tests for Keyboard Shortcuts Registry, Modal & Triggers (`keyboard-shortcuts.test.ts`).
 * Covers:
 * - macOS vs Windows/Linux modifier formatting (`Cmd`/`Option` vs `Ctrl`/`Alt`, literal `Ctrl+Shift+M`)
 * - EN/ZH and keybinding instant search filtering
 * - `Ctrl/Cmd+/` editable-target guard and modal gating priority
 * - Opening via CommandPaletteModal and Escape dismissal before underlying panels
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KEYBOARD_SHORTCUTS,
  SHORTCUT_GROUPS,
  detectShortcutPlatform,
  filterShortcutGroups,
  formatShortcutKeys,
  formatShortcutLabel,
  type ShortcutPlatform,
} from '../src/constants/keyboardShortcuts';
import { MESSAGES, type OsmatLocale } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';
import {
  ANY_OPEN_DIALOG_SELECTOR,
  OTHER_NON_SHORTCUTS_DIALOG_SELECTOR,
  OTHER_OPEN_DIALOG_SELECTOR,
  isEditableShortcutTarget,
  resolveGlobalShortcutAction,
  type GlobalShortcutContext,
  type GlobalShortcutKeyEventLike,
  type ModalShortcutDocLike,
} from '../src/utils/globalShortcutGuard';

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  const el = node as ReactElement<{ children?: ReactNode }>;
  return collectText(el.props?.children);
}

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
    shortcutsModalOpen: false,
    dovetEnabled: true,
    hasActiveChat: true,
    ...overrides,
  };
}

function makeDoc(openDialogs: Array<{ kind: 'cmdk' | 'shortcuts' | 'other' }>): ModalShortcutDocLike {
  const fakeElement = {} as Element;
  return {
    querySelector(selector: string): Element | null {
      if (selector === OTHER_OPEN_DIALOG_SELECTOR) {
        return openDialogs.some((d) => d.kind !== 'cmdk') ? fakeElement : null;
      }
      if (selector === OTHER_NON_SHORTCUTS_DIALOG_SELECTOR) {
        return openDialogs.some((d) => d.kind !== 'shortcuts') ? fakeElement : null;
      }
      if (selector === ANY_OPEN_DIALOG_SELECTOR) {
        return openDialogs.length > 0 ? fakeElement : null;
      }
      return null;
    },
  };
}

async function createReactMockHarness(locale: OsmatLocale = 'en') {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  const layoutEffects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let pendingLayoutEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let layoutIdx = 0;
  let idIdx = 0;

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  (globalThis as Record<string, unknown>).window = {
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as Record<string, unknown>).document = { body: {} };

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useCallback: <T,>(fn: T) => fn,
      useId: () => `:kbd-test-${idIdx++}:`,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) {
          states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        }
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
        const idx = memoIdx++;
        const prev = memos[idx];
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) memos[idx] = { deps, value: factory() };
        return memos[idx]!.value as T;
      },
      useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          pendingEffects.push(() => {
            prev?.cleanup?.();
            effects[idx] = { deps, cleanup: fn() };
          });
        }
      },
      useLayoutEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = layoutIdx++;
        const prev = layoutEffects[idx];
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          pendingLayoutEffects.push(() => {
            prev?.cleanup?.();
            layoutEffects[idx] = { deps, cleanup: fn() };
          });
        }
      },
    };
  });

  vi.doMock('../src/i18n/messages', async () => {
    const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
    return {
      ...actual,
      useI18n: () => ({ locale, setLocale: vi.fn(), t: MESSAGES[locale] }),
    };
  });

  const resetIndices = () => {
    refIdx = 0;
    stateIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    layoutIdx = 0;
    pendingEffects = [];
    pendingLayoutEffects = [];
  };

  const flushEffects = () => {
    for (const fn of pendingLayoutEffects) fn();
    pendingLayoutEffects = [];
    for (const fn of pendingEffects) fn();
    pendingEffects = [];
  };

  const cleanup = () => {
    for (const e of layoutEffects) e?.cleanup?.();
    for (const e of effects) e?.cleanup?.();
    vi.doUnmock('react');
    vi.doUnmock('../src/i18n/messages');
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
  };

  return { refs, resetIndices, flushEffects, cleanup };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Keyboard shortcuts registry & platform formatting', () => {
  it('defines all four groups and covers active global, palette, and composer shortcuts', () => {
    expect(SHORTCUT_GROUPS.map((g) => g.id)).toEqual([
      'navigation',
      'chat-composer',
      'command-palette',
      'window-panels',
    ]);
    for (const entry of KEYBOARD_SHORTCUTS) {
      expect(entry.label.en.trim().length).toBeGreaterThan(0);
      expect(entry.label.zh.trim().length).toBeGreaterThan(0);
      expect(entry.bindings.length).toBeGreaterThan(0);
    }
    const ids = new Set(KEYBOARD_SHORTCUTS.map((e) => e.id));
    expect(ids.has('nav-sidebar-search')).toBe(true);
    expect(ids.has('composer-model-effort')).toBe(true);
    expect(ids.has('chat-find')).toBe(true);
    expect(ids.has('cmdk-toggle')).toBe(true);
    expect(ids.has('shortcuts-toggle')).toBe(true);
    expect(ids.has('panel-left-sidebar')).toBe(true);
    expect(ids.has('panel-right-sidebar')).toBe(true);
    expect(ids.has('panel-dismiss')).toBe(true);
  });

  it('detects macOS vs Windows/Linux platforms and formats modifiers accurately', () => {
    expect(detectShortcutPlatform({ platform: 'MacIntel' })).toBe('mac');
    expect(detectShortcutPlatform({ userAgentData: { platform: 'macOS' } })).toBe('mac');
    expect(detectShortcutPlatform({ platform: 'Win32' })).toBe('other');
    expect(detectShortcutPlatform({ platform: 'Linux x86_64' })).toBe('other');
    expect(detectShortcutPlatform(null)).toBe('other');

    expect(formatShortcutKeys(['Mod', 'K'], 'mac')).toEqual(['Cmd', 'K']);
    expect(formatShortcutKeys(['Mod', 'K'], 'other')).toEqual(['Ctrl', 'K']);
    expect(formatShortcutLabel(['Mod', '/'], 'mac')).toBe('Cmd+/');
    expect(formatShortcutLabel(['Mod', '/'], 'other')).toBe('Ctrl+/');
    expect(formatShortcutLabel(['Alt', '1'], 'mac')).toBe('Option+1');
    expect(formatShortcutLabel(['Alt', '1'], 'other')).toBe('Alt+1');
    // ComposerEffortOptions explicitly binds Ctrl+Shift+M on all platforms
    expect(formatShortcutLabel(['Ctrl', 'Shift', 'M'], 'mac')).toBe('Ctrl+Shift+M');
    expect(formatShortcutLabel(['Ctrl', 'Shift', 'M'], 'other')).toBe('Ctrl+Shift+M');
  });

  it('filters shortcuts across English labels, Chinese labels, and keybindings', () => {
    expect(filterShortcutGroups('').length).toBe(4);

    const enMatch = filterShortcutGroups('Command Palette');
    expect(enMatch.some((g) => g.group.id === 'command-palette')).toBe(true);
    expect(enMatch.flatMap((g) => g.entries).some((e) => e.id === 'cmdk-toggle')).toBe(true);

    const zhMatch = filterShortcutGroups('命令面板');
    expect(zhMatch.flatMap((g) => g.entries).some((e) => e.id === 'cmdk-toggle')).toBe(true);

    const zhModelMatch = filterShortcutGroups('切换模型');
    expect(zhModelMatch.flatMap((g) => g.entries).map((e) => e.id)).toEqual(['composer-model-effort']);
    expect(filterShortcutGroups('思考强度')).toEqual([]);

    const keyMatch = filterShortcutGroups('Cmd+/');
    expect(keyMatch.flatMap((g) => g.entries).map((e) => e.id)).toEqual(['shortcuts-toggle']);

    expect(filterShortcutGroups('nonexistent-shortcut-xyz')).toEqual([]);
  });

  it('filters out unavailable mode shortcuts when dovetEnabled or hasActiveChat is false', () => {
    const allIds = filterShortcutGroups('').flatMap((g) => g.entries).map((e) => e.id);
    expect(allIds).toContain('nav-open-dovet');
    expect(allIds).toContain('chat-find');

    const noDovetIds = filterShortcutGroups('', { dovetEnabled: false }).flatMap((g) => g.entries).map((e) => e.id);
    expect(noDovetIds).not.toContain('nav-open-dovet');
    expect(noDovetIds).toContain('nav-sidebar-search');
    expect(noDovetIds).toContain('chat-find');
    expect(filterShortcutGroups('dovet', { dovetEnabled: false })).toEqual([]);

    const noActiveChatIds = filterShortcutGroups('', { hasActiveChat: false }).flatMap((g) => g.entries).map((e) => e.id);
    expect(noActiveChatIds).toContain('nav-open-dovet');
    expect(noActiveChatIds).not.toContain('chat-find');
    expect(filterShortcutGroups('Ctrl+F', { hasActiveChat: false })).toEqual([]);

    const neitherIds = filterShortcutGroups('', { dovetEnabled: false, hasActiveChat: false }).flatMap((g) => g.entries).map((e) => e.id);
    expect(neitherIds).not.toContain('nav-open-dovet');
    expect(neitherIds).not.toContain('chat-find');
  });
});

describe('Ctrl/Cmd+/ global shortcut guard and priority', () => {
  it('triggers toggle-shortcuts-modal on Ctrl+/ and Cmd+/ when focus is non-editable', () => {
    const ctx = makeContext();
    const doc = makeDoc([]);
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', ctrlKey: true }), ctx, doc)).toBe('toggle-shortcuts-modal');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', metaKey: true }), ctx, doc)).toBe('toggle-shortcuts-modal');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '?', code: 'Slash', ctrlKey: true }), ctx, doc)).toBe('toggle-shortcuts-modal');
  });

  it('ignores Ctrl/Cmd+/ when focus is inside an editable input, textarea, select, or contentEditable element', () => {
    const ctx = makeContext();
    const doc = makeDoc([]);
    const targets = [
      { tagName: 'INPUT' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
      { tagName: 'DIV', getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null) },
    ];
    for (const target of targets) {
      expect(isEditableShortcutTarget(target as unknown as EventTarget)).toBe(true);
      expect(
        resolveGlobalShortcutAction(
          makeKeyEvent({ key: '/', ctrlKey: true, target: target as unknown as EventTarget }),
          ctx,
          doc,
        ),
      ).toBeNull();
    }
    expect(isEditableShortcutTarget({ tagName: 'BUTTON' } as unknown as EventTarget)).toBe(false);
  });

  it('allows Ctrl/Cmd+/ to close the shortcuts modal even when focused in its search input, while blocking Ctrl+K, Ctrl+I, Ctrl+F, Alt+1 when open', () => {
    const ctx = makeContext({ shortcutsModalOpen: true });
    const doc = makeDoc([{ kind: 'shortcuts' }]);
    const searchInput = { tagName: 'INPUT' } as unknown as EventTarget;

    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', ctrlKey: true }), ctx, doc)).toBe('toggle-shortcuts-modal');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', ctrlKey: true, target: searchInput }), ctx, doc)).toBe('toggle-shortcuts-modal');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', metaKey: true, target: searchInput }), ctx, doc)).toBe('toggle-shortcuts-modal');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true }), ctx, doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'i', ctrlKey: true }), ctx, doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'f', ctrlKey: true }), ctx, doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '1', altKey: true }), ctx, doc)).toBeNull();
  });

  it('allows Ctrl/Cmd+/ to close the shortcuts modal opened over Settings, while still blocking opening from Settings or when another dialog covers it', () => {
    const buttonTarget = { tagName: 'BUTTON' } as unknown as EventTarget;
    const searchInput = { tagName: 'INPUT' } as unknown as EventTarget;
    const shortcutsOnlyDoc = makeDoc([{ kind: 'shortcuts' }]);

    // Opening via Ctrl/Cmd+/ remains blocked when Settings is open and shortcuts modal is closed
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', ctrlKey: true, target: buttonTarget }),
        makeContext({ settingsOpen: true, shortcutsModalOpen: false }),
        makeDoc([]),
      ),
    ).toBeNull();

    // Closing via Ctrl/Cmd+/ works when opened from Settings (both button and auto-focused search input)
    const fromSettingsCtx = makeContext({ settingsOpen: true, shortcutsModalOpen: true });
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', ctrlKey: true, target: buttonTarget }),
        fromSettingsCtx,
        shortcutsOnlyDoc,
      ),
    ).toBe('toggle-shortcuts-modal');
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', metaKey: true, target: searchInput }),
        fromSettingsCtx,
        shortcutsOnlyDoc,
      ),
    ).toBe('toggle-shortcuts-modal');

    // Another covering modal or native dialog[open] still blocks Ctrl/Cmd+/ even if shortcutsModalOpen is true
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', ctrlKey: true, target: buttonTarget }),
        makeContext({ settingsOpen: true, shortcutsModalOpen: true }),
        makeDoc([{ kind: 'shortcuts' }, { kind: 'other' }]),
      ),
    ).toBeNull();
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', ctrlKey: true, target: buttonTarget }),
        makeContext({ checkpointsModalOpen: true, shortcutsModalOpen: true }),
        shortcutsOnlyDoc,
      ),
    ).toBeNull();
  });

  it('ignores repeat and IME-composing keydowns on Ctrl/Cmd+/ and Ctrl/Cmd+K', () => {
    const ctx = makeContext();
    const doc = makeDoc([]);
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true, repeat: true }), ctx, doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: '/', code: 'Slash', metaKey: true, isComposing: true }), ctx, doc)).toBeNull();
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true, repeat: true }),
        makeContext({ shortcutsModalOpen: true }),
        makeDoc([{ kind: 'shortcuts' }]),
      ),
    ).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', ctrlKey: true, repeat: true }), ctx, doc)).toBeNull();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', metaKey: true, isComposing: true }), ctx, doc)).toBeNull();
  });
});

describe('KeyboardShortcutsModal & CommandPaletteModal behavior', () => {
  it('renders platform-specific <kbd> badges, filters live across EN/ZH, and dismisses via Escape before underlying panels', async () => {
    const harness = await createReactMockHarness('zh');
    try {
      const { KeyboardShortcutsModal } = await import('../src/components/KeyboardShortcutsModal');
      const { consumeTopOverlayBack, registerOverlayBackHandler } = await import('../src/components/Primitives');

      const underlyingPanelClose = vi.fn();
      const unregisterUnderlying = registerOverlayBackHandler(underlyingPanelClose);

      const onClose = vi.fn();
      const fakeDialog = {
        open: false,
        returnValue: '',
        showModal: vi.fn(function (this: { open: boolean }) { this.open = true; }),
        close: vi.fn(function (this: { open: boolean }) { this.open = false; onClose(); }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };

      const renderModal = (platform: ShortcutPlatform) => {
        harness.resetIndices();
        const tree = KeyboardShortcutsModal({ open: true, onClose, platform });
        if (harness.refs[0]) harness.refs[0].current = fakeDialog;
        harness.flushEffects();
        return tree;
      };

      // macOS renders Cmd badges
      const macTree = renderModal('mac');
      const macKbds = collectElements(macTree).filter((el) => el.type === 'kbd').map((el) => collectText(el));
      expect(macKbds).toContain('Cmd');
      expect(macKbds).toContain('Option');

      // Windows/Linux renders Ctrl and Alt badges
      const winTree = renderModal('other');
      const winKbds = collectElements(winTree).filter((el) => el.type === 'kbd').map((el) => collectText(el));
      expect(winKbds).toContain('Ctrl');
      expect(winKbds).toContain('Alt');

      // Search filtering in live modal (English query in Chinese UI still matches!)
      const searchInput = collectElements(winTree).find((el) => el.type === 'input' && el.props.type === 'search');
      expect(searchInput).toBeDefined();
      (searchInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Command Palette' } });

      const filteredTree = renderModal('other');
      const filteredRows = collectElements(filteredTree).filter((el) => el.type === 'li' && el.props.className === 'shortcuts-row');
      expect(filteredRows.length).toBeGreaterThan(0);
      expect(filteredRows.length).toBeLessThan(KEYBOARD_SHORTCUTS.length);

      // Escape / overlay back closes KeyboardShortcutsModal BEFORE underlying panel (e.g. Settings)
      expect(consumeTopOverlayBack()).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(underlyingPanelClose).not.toHaveBeenCalled();

      unregisterUnderlying();
    } finally {
      harness.cleanup();
    }
  });

  it('opens KeyboardShortcutsModal when triggering the Keyboard Shortcuts action from CommandPaletteModal', async () => {
    const harness = await createReactMockHarness('en');
    try {
      const { CommandPaletteModal } = await import('../src/components/CommandPaletteAndCheckpoints');
      const onOpenShortcuts = vi.fn();
      const setCommandPaletteOpen = vi.fn();
      const fakeDialog = {
        open: false,
        returnValue: '',
        showModal: vi.fn(function (this: { open: boolean }) { this.open = true; }),
        close: vi.fn(function (this: { open: boolean }) { this.open = false; setCommandPaletteOpen(false); }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };

      const store = {
        commandPaletteOpen: true,
        setCommandPaletteOpen,
        connectionMode: 'server-hub',
        hostCapabilities: { platform: 'desktop' },
        skills: [],
        checkpoints: [],
        sessions: [],
        openContextSidebar: vi.fn(),
        openWelcome: vi.fn(),
        setStrengthProfile: vi.fn(),
        setCheckpointsModalOpen: vi.fn(),
        refreshBootstrap: vi.fn(),
        setSettingsOpen: vi.fn(),
        setFindInChatOpen: vi.fn(),
        exportSessionMarkdown: vi.fn(),
        selectSession: vi.fn(),
        setActivePage: vi.fn(),
        toggleSkill: vi.fn(),
      } as unknown as OsmatProductStore;

      harness.resetIndices();
      const tree = CommandPaletteModal({
        store,
        themeMode: 'dark',
        onToggleQuickTheme: vi.fn(),
        onOpenShortcuts,
      });
      if (harness.refs[0]) harness.refs[0].current = fakeDialog;
      harness.flushEffects();

      const shortcutBtn = collectElements(tree).find(
        (el) => el.type === 'button' && el.props.role === 'option' && collectText(el).includes('Keyboard Shortcuts'),
      );
      expect(shortcutBtn).toBeDefined();
      (shortcutBtn!.props.onClick as () => void)();

      expect(fakeDialog.close).toHaveBeenCalledTimes(1);
      expect(setCommandPaletteOpen).toHaveBeenCalledWith(false);
      expect(onOpenShortcuts).toHaveBeenCalledTimes(1);
    } finally {
      harness.cleanup();
    }
  });

  it('hides unavailable Dovet and Find-in-Chat shortcuts in KeyboardShortcutsModal based on capability props', async () => {
    const harness = await createReactMockHarness('en');
    try {
      const { KeyboardShortcutsModal } = await import('../src/components/KeyboardShortcutsModal');
      const onClose = vi.fn();

      harness.resetIndices();
      const fullTree = KeyboardShortcutsModal({ open: true, onClose, platform: 'other' });
      const fullText = collectText(fullTree);
      expect(fullText).toContain('Open Dovet transfer stage');
      expect(fullText).toContain('Find in current conversation');

      harness.resetIndices();
      const filteredTree = KeyboardShortcutsModal({
        open: true,
        onClose,
        platform: 'other',
        dovetEnabled: false,
        hasActiveChat: false,
      });
      const filteredText = collectText(filteredTree);
      expect(filteredText).not.toContain('Open Dovet transfer stage');
      expect(filteredText).not.toContain('Find in current conversation');
      expect(filteredText).toContain('Search chats and messages');
    } finally {
      harness.cleanup();
    }
  });

  it('renders platform-aware shortcut badges in CommandPaletteModal on macOS vs Windows/Linux', async () => {
    const harness = await createReactMockHarness('en');
    const origNavDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const setMockPlatform = (platform: string) => {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { platform, userAgent: platform },
      });
    };
    try {
      const { CommandPaletteModal } = await import('../src/components/CommandPaletteAndCheckpoints');
      const store = {
        commandPaletteOpen: true,
        setCommandPaletteOpen: vi.fn(),
        connectionMode: 'server-hub',
        hostCapabilities: { platform: 'desktop' },
        skills: [],
        checkpoints: [],
        sessions: [],
        openContextSidebar: vi.fn(),
        openWelcome: vi.fn(),
        setStrengthProfile: vi.fn(),
        setCheckpointsModalOpen: vi.fn(),
        refreshBootstrap: vi.fn(),
        setSettingsOpen: vi.fn(),
        setFindInChatOpen: vi.fn(),
        exportSessionMarkdown: vi.fn(),
        selectSession: vi.fn(),
        setActivePage: vi.fn(),
        toggleSkill: vi.fn(),
      } as unknown as OsmatProductStore;

      const renderBadges = (platform: string) => {
        setMockPlatform(platform);
        harness.resetIndices();
        const tree = CommandPaletteModal({
          store,
          localChatId: 'sess-1',
          themeMode: 'dark',
          onOpenAgentHubSidebar: vi.fn(),
          onToggleQuickTheme: vi.fn(),
          onOpenShortcuts: vi.fn(),
        });
        return collectElements(tree)
          .filter((el) => el.type === 'span' && typeof el.props.className === 'string' && el.props.className.includes('pill'))
          .map((el) => collectText(el));
      };

      const macBadges = renderBadges('MacIntel');
      expect(macBadges).toContain('Option+1');
      expect(macBadges).toContain('Cmd+I');
      expect(macBadges).toContain('Cmd+F');
      expect(macBadges).toContain('Cmd+/');
      expect(macBadges).not.toContain('Alt+1');
      expect(macBadges).not.toContain('Ctrl+I');
      expect(macBadges).not.toContain('Ctrl+F');

      const winBadges = renderBadges('Win32');
      expect(winBadges).toContain('Alt+1');
      expect(winBadges).toContain('Ctrl+I');
      expect(winBadges).toContain('Ctrl+F');
      expect(winBadges).toContain('Ctrl+/');
    } finally {
      if (origNavDescriptor) {
        Object.defineProperty(globalThis, 'navigator', origNavDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
      harness.cleanup();
    }
  });
  it.each([
    { locale: 'zh' as const, expectedAria: MESSAGES.zh.shortcutsListAria },
    { locale: 'en' as const, expectedAria: MESSAGES.en.shortcutsListAria },
  ])(
    'exposes .shortcuts-body as a keyboard-focusable named region ($locale) and manages dialog lifecycle via useNativeModalDialog',
    async ({ locale, expectedAria }) => {
      const harness = await createReactMockHarness(locale);
      try {
        const { KeyboardShortcutsModal } = await import('../src/components/KeyboardShortcutsModal');
        const { consumeTopOverlayBack, registerOverlayBackHandler } = await import('../src/components/Primitives');

        const underlyingClose = vi.fn();
        const unregisterUnderlying = registerOverlayBackHandler(underlyingClose);

        const onClose = vi.fn();
        const listeners = new Map<string, Set<EventListener>>();
        const triggerFocus = vi.fn();
        const fakeDialog = {
          open: false,
          returnValue: 'stale',
          showModal: vi.fn(function (this: { open: boolean }) {
            this.open = true;
          }),
          close: vi.fn(function (this: { open: boolean }) {
            this.open = false;
            for (const fn of listeners.get('close') ?? []) fn(new Event('close'));
            // Native <dialog> returns focus to the trigger control when closed
            triggerFocus();
          }),
          addEventListener: vi.fn((type: string, fn: EventListener) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn);
          }),
          removeEventListener: vi.fn((type: string, fn: EventListener) => {
            listeners.get(type)?.delete(fn);
          }),
        };

        const renderModal = () => {
          harness.resetIndices();
          const tree = KeyboardShortcutsModal({ open: true, onClose, platform: 'other' });
          if (harness.refs[0]) harness.refs[0].current = fakeDialog;
          harness.flushEffects();
          return tree;
        };

        const tree = renderModal();
        expect(fakeDialog.showModal).toHaveBeenCalledTimes(1);

        const body = collectElements(tree).find(
          (el) => el.type === 'div' && el.props.className === 'shortcuts-body',
        );
        expect(body).toBeDefined();
        expect(body!.props.tabIndex).toBe(0);
        expect(body!.props.role).toBe('region');
        expect(body!.props['aria-label']).toBe(expectedAria);

        // Empty search still keeps the scrollable region accessible with status message
        const searchInput = collectElements(tree).find((el) => el.type === 'input' && el.props.type === 'search');
        expect(searchInput).toBeDefined();
        expect(searchInput!.props.autoFocus).toBe(true);
        (searchInput!.props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'no-such-shortcut-zzz' },
        });
        const emptyTree = renderModal();
        const emptyBody = collectElements(emptyTree).find(
          (el) => el.type === 'div' && el.props.className === 'shortcuts-body',
        );
        expect(emptyBody?.props.tabIndex).toBe(0);
        expect(emptyBody?.props.role).toBe('region');
        expect(collectElements(emptyTree).some((el) => el.props.role === 'status')).toBe(true);

        // Escape / overlay back-stack dismisses shortcuts modal before underlying panels,
        // resets dialog.returnValue via useNativeModalDialog, invokes onClose, and restores focus
        expect(consumeTopOverlayBack()).toBe(true);
        expect(fakeDialog.close).toHaveBeenCalledTimes(1);
        expect(fakeDialog.returnValue).toBe('');
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(triggerFocus).toHaveBeenCalledTimes(1);
        expect(underlyingClose).not.toHaveBeenCalled();

        unregisterUnderlying();
      } finally {
        harness.cleanup();
      }
    },
  );
});

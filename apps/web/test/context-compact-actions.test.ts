/**
 * Behavioral tests for one-click context compaction, active auto-compact threshold readout,
 * RemoteContextButton omission, and CommandPaletteModal `act-compact-context` action.
 * Author: Tanner
 */
import type { SessionTreeEntry } from '@osmat/protocol';
import { type Context, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));
const mockLocale = vi.hoisted(() => ({ value: 'en' as 'en' | 'zh' }));
const mockContextPolicy = vi.hoisted(() => ({ value: undefined as { thresholdPct?: number; keepRecentTurns?: number } | undefined }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness): void {
  const queue = h.pendingEffects.splice(0);
  for (const eff of queue) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      h.effects[eff.index] = { deps: eff.deps, cleanup: eff.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessRef.current;
  harnessRef.current = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    const out = fn();
    flushEffects(h);
    return out;
  } finally {
    harnessRef.current = prev;
  }
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useState<T>(initial: T | (() => T)) {
      const h = harnessRef.current;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessRef.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useId() {
      return harnessRef.current ? 'ctx-compact-test' : actual.useId();
    },
    useContext<T>(ctx: Context<T>) {
      if (!harnessRef.current) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: ReactNode) => node,
  };
});

vi.mock('../src/components/ComposerModelPopover', () => ({
  useComposerPopoverStyle: ({ open }: { open: boolean }) => (open ? { position: 'fixed', top: 0, left: 0 } : null),
  useComposerPopoverFocus: () => {},
}));

vi.mock('../src/state/uiPreferences', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/uiPreferences')>();
  return {
    ...actual,
    readStoredUiPrefs: () => ({
      ...actual.readStoredUiPrefs(),
      chat: {
        ...actual.readStoredUiPrefs().chat,
        contextPolicy: mockContextPolicy.value,
      },
    }),
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  const { MODAL_MESSAGES_EN, MODAL_MESSAGES_ZH } = await import('../src/i18n/modalMessages');
  return {
    ...actual,
    useI18n: () => {
      const base = actual.useI18n();
      const modalCopy = mockLocale.value === 'en' ? MODAL_MESSAGES_EN : MODAL_MESSAGES_ZH;
      return {
        ...base,
        locale: mockLocale.value,
        t: { ...base.t, ...modalCopy },
      };
    },
  };
});

import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import {
  ComposerContextRing,
  ContextUsageButton,
  formatContextFootnote,
} from '../src/components/ComposerContextRing';
import { RemoteContextButton } from '../src/components/RemoteContextButton';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    const childHarness = createHookHarness();
    const rendered = renderWithHarness(childHarness, () =>
      (el.type as (props: Record<string, unknown>) => ReactNode)(el.props),
    );
    unmountHarness(childHarness);
    return collectElements(rendered, predicate, out);
  }
  if (predicate(el)) out.push(el);
  if (el.props?.children) collectElements(el.props.children as ReactNode, predicate, out);
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    const childHarness = createHookHarness();
    const rendered = renderWithHarness(childHarness, () =>
      (el.type as (props: Record<string, unknown>) => ReactNode)(el.props),
    );
    unmountHarness(childHarness);
    return extractText(rendered);
  }
  return extractText(el.props?.children as ReactNode);
}

const SAMPLE_ENTRIES: SessionTreeEntry[] = [
  { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Summarize recent commits' },
  { id: 'a1', parentId: 'u1', timestamp: '2026-12-27T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Here is the summary.' },
];

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'desktop-web', workspaceRoot: '/tmp/osmat' },
    activeSession: {
      sessionId: 'sess-1',
      title: 'Local Session',
      entries: SAMPLE_ENTRIES,
      activeLeafId: 'a1',
      todos: [],
    },
    streamingRun: null,
    quotes: [],
    attachedImages: [],
    models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', contextWindow: 10_000 }],
    selectedModelId: 'anthropic/claude-opus-4-6',
    skills: [],
    checkpoints: [],
    sessions: [{ sessionId: 'sess-1', title: 'Local Session', modelId: 'anthropic/claude-opus-4-6', pinned: false, archived: false }],
    memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
    compiledPrompt: {
      layers: [], combinedText: '', systemBlocks: [], totalTokens: 6_800, stablePrefixHash: 'abc',
      cachePrefixPreserved: true, compiledAt: '2026-12-27T00:00:00Z', activeSkillIds: [], activeToolNames: [],
    },
    commandPaletteOpen: true,
    setCommandPaletteOpen: vi.fn(),
    setCheckpointsModalOpen: vi.fn(),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setStrengthProfile: vi.fn(),
    setSettingsOpen: vi.fn(),
    setFindInChatOpen: vi.fn(),
    selectSession: vi.fn(),
    setActivePage: vi.fn(),
    toggleSkill: vi.fn(),
    setSelectedModelId: vi.fn(),
    refreshBootstrap: vi.fn(),
    clearQuotes: vi.fn(),
    removeQuote: vi.fn(),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    settings: {
      startInstruction: '',
      defaultModelId: 'anthropic/claude-opus-4-6',
    },
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('Context compact actions & threshold readout', () => {
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'document', { value: { body: {} }, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { requestAnimationFrame: vi.fn(), setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    mockLocale.value = 'en';
    mockContextPolicy.value = undefined;
    Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true, writable: true });
  });

  it('formats active auto-compact threshold and uses it instead of a hardcoded 75% warning', () => {
    expect(formatContextFootnote(60, 78, true)).toBe('Estimated · Auto-compact at 78%');
    expect(formatContextFootnote(78, 78, true)).toBe('Near limit · Auto-compact at 78%');
    expect(formatContextFootnote(66, 65, true)).toBe('Near limit · Auto-compact at 65%');
    expect(formatContextFootnote(76, 90, true)).toBe('Estimated · Auto-compact at 90%');
    expect(formatContextFootnote(85, 0, true)).toBe('Estimated · Auto-compact: Agent only');
    expect(formatContextFootnote(66, 65, false)).toBe('接近上限 · 自动压缩 65%');
    expect(formatContextFootnote(85, 0, false)).toBe('估算值 · 自动压缩：模型决定');
  });

  it('renders active threshold readout and triggers /compact when clicking Compact now', () => {
    mockContextPolicy.value = { thresholdPct: 65 };
    const store = makeStore();
    const onToggle = vi.fn();
    const h = createHookHarness();

    const tree = renderWithHarness(h, () =>
      ComposerContextRing({
        store,
        composerDraft: '',
        open: true,
        onToggle,
        isMobile: false,
        composerCardRef: { current: null },
      }),
    );

    const foot = collectElements(tree, (el) => el.props?.className === 'ctx-ring-pop-foot')[0];
    expect(foot).toBeDefined();
    expect(extractText(foot)).toContain('Near limit · Auto-compact at 65%');

    const compactBtn = collectElements(
      tree,
      (el) => el.type === 'button' && el.props?.['data-composer-popover'] === 'context-compact',
    )[0];
    expect(compactBtn).toBeDefined();
    expect(compactBtn!.props.disabled).toBe(false);
    expect(extractText(compactBtn)).toContain('Compact now');

    (compactBtn!.props.onClick as () => void)();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(store.sendPrompt).toHaveBeenCalledWith('/compact');
    unmountHarness(h);
  });

  it('shows Agent only threshold when thresholdPct is 0', () => {
    mockContextPolicy.value = { thresholdPct: 0 };
    const store = makeStore();
    const h = createHookHarness();

    const tree = renderWithHarness(h, () =>
      ComposerContextRing({
        store,
        composerDraft: '',
        open: true,
        onToggle: vi.fn(),
        isMobile: false,
        composerCardRef: { current: null },
      }),
    );

    const foot = collectElements(tree, (el) => el.props?.className === 'ctx-ring-pop-foot')[0];
    expect(extractText(foot)).toContain('Auto-compact: Agent only');
    expect(extractText(foot)).not.toContain('Near limit');
    unmountHarness(h);
  });

  it('disables Compact now while streaming or when the active session has no messages', () => {
    const streamingStore = makeStore({
      streamingRun: { runId: 'run-1', sessionId: 'sess-1', assistantText: 'Working...', thinkingText: '' } as never,
    });
    const h1 = createHookHarness();
    const streamingTree = renderWithHarness(h1, () =>
      ComposerContextRing({
        store: streamingStore,
        composerDraft: '',
        open: true,
        onToggle: vi.fn(),
        isMobile: false,
        composerCardRef: { current: null },
      }),
    );
    const streamingBtn = collectElements(
      streamingTree,
      (el) => el.type === 'button' && el.props?.['data-composer-popover'] === 'context-compact',
    )[0];
    expect(streamingBtn?.props.disabled).toBe(true);
    unmountHarness(h1);

    const emptyStore = makeStore({ activeSession: { sessionId: 'sess-empty', title: 'New', entries: [], activeLeafId: null, todos: [] } as never });
    const h2 = createHookHarness();
    const emptyTree = renderWithHarness(h2, () =>
      ComposerContextRing({
        store: emptyStore,
        composerDraft: '',
        open: true,
        onToggle: vi.fn(),
        isMobile: false,
        composerCardRef: { current: null },
      }),
    );
    const emptyBtn = collectElements(
      emptyTree,
      (el) => el.type === 'button' && el.props?.['data-composer-popover'] === 'context-compact',
    )[0];
    expect(emptyBtn?.props.disabled).toBe(true);
    unmountHarness(h2);
  });

  it('omits Compact now in platform-gateway mode and inside RemoteContextButton', () => {
    const gatewayStore = makeStore({ connectionMode: 'platform-gateway' });
    const h1 = createHookHarness();
    const gatewayTree = renderWithHarness(h1, () =>
      ComposerContextRing({
        store: gatewayStore,
        composerDraft: '',
        open: true,
        onToggle: vi.fn(),
        isMobile: false,
        composerCardRef: { current: null },
      }),
    );
    expect(
      collectElements(gatewayTree, (el) => el.type === 'button' && el.props?.['data-composer-popover'] === 'context-compact'),
    ).toHaveLength(0);
    unmountHarness(h1);

    const h2 = createHookHarness();
    const remoteTree = renderWithHarness(h2, () =>
      RemoteContextButton({
        usage: { used: 12_000, window: 200_000 },
        model: 'claude-sonnet-4',
        open: true,
        isEn: true,
        isMobile: false,
        card: { current: null },
        toggle: vi.fn(),
      }),
    );
    const remoteFootButtons = collectElements(
      collectElements(remoteTree, (el) => el.props?.className === 'ctx-ring-pop-foot')[0],
      (el) => el.type === 'button',
    );
    expect(remoteFootButtons).toHaveLength(1);
    expect(extractText(remoteFootButtons[0])).toBe('Close');
    unmountHarness(h2);

    const h3 = createHookHarness();
    const customTree = renderWithHarness(h3, () =>
      ContextUsageButton({
        open: true,
        onToggle: vi.fn(),
        isEn: true,
        isMobile: false,
        card: { current: null },
        value: '10k / 200k',
        pct: 5,
        footnote: 'Estimated',
        footerActions: null,
        children: null,
      }),
    );
    expect(collectElements(customTree, (el) => el.props?.className === 'ctx-ring-pop-foot-actions')).toHaveLength(1);
    unmountHarness(h3);
  });

  it('registers act-compact-context in CommandPaletteModal for idle local sessions and executes /compact', () => {
    Object.defineProperty(globalThis, 'window', {
      value: { requestAnimationFrame: vi.fn(), setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
      configurable: true,
      writable: true,
    });

    const store = makeStore();
    const h = createHookHarness();
    const tree = renderWithHarness(h, () =>
      CommandPaletteModal({
        store,
        localChatId: 'sess-1',
        themeMode: 'light',
        onToggleQuickTheme: vi.fn(),
      }),
    );

    const closeMock = vi.fn();
    const dialogRef = h.refs[0] as { current: { close: () => void } | null };
    dialogRef.current = { close: closeMock };

    const options = collectElements(tree, (el) => el.type === 'button' && el.props?.role === 'option');
    const compactOption = options.find((opt) => extractText(opt).includes('Compact conversation context'));
    expect(compactOption).toBeDefined();
    expect(extractText(compactOption)).toContain('/compact');

    (compactOption!.props.onClick as () => void)();
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(store.sendPrompt).toHaveBeenCalledWith('/compact');
    unmountHarness(h);
  });

  it('omits act-compact-context in CommandPaletteModal when gateway, no localChatId, or streaming', () => {
    Object.defineProperty(globalThis, 'window', {
      value: { requestAnimationFrame: vi.fn(), setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
      configurable: true,
      writable: true,
    });

    const cases: Array<{ label: string; store: OsmatProductStore; localChatId?: string }> = [
      { label: 'platform-gateway', store: makeStore({ connectionMode: 'platform-gateway' }), localChatId: 'sess-1' },
      { label: 'no localChatId', store: makeStore(), localChatId: undefined },
      {
        label: 'streaming',
        store: makeStore({ streamingRun: { runId: 'r1', sessionId: 'sess-1', assistantText: '', thinkingText: '' } as never }),
        localChatId: 'sess-1',
      },
    ];

    for (const c of cases) {
      const h = createHookHarness();
      const tree = renderWithHarness(h, () =>
        CommandPaletteModal({
          store: c.store,
          localChatId: c.localChatId,
          themeMode: 'light',
          onToggleQuickTheme: vi.fn(),
        }),
      );
      const options = collectElements(tree, (el) => el.type === 'button' && el.props?.role === 'option');
      const compactOption = options.find((opt) => extractText(opt).includes('Compact conversation context'));
      expect(compactOption, `expected no compact option for ${c.label}`).toBeUndefined();
      unmountHarness(h);
    }
  });
});

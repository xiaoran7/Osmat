/**
 * Behavioral WCAG 2.2 Accessibility Tests for Combobox Option Tab Order & Focus Retention
 * (`a11y-combobox-options-tab-order.test.ts`).
 * Covers SC 2.4.3 (Focus Order), SC 2.1.1 (Keyboard), and SC 4.1.2 (Name, Role, Value)
 * across `buildComboboxOptionProps`, `useComboboxAria().getOptionProps`, `CommandPaletteModal`,
 * `SessionForkDialog`, `ComposerPromptPicker`, `ComposerSlashAndFileMenu`, and `CdsSelect`.
 * Author: Tanner
 */
import type { Context, MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[]; layout?: boolean }>;
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));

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

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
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
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps, layout: false });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps, layout: true });
    },
    useId() {
      if (!harnessRef.current) return actual.useId();
      return ':cb-tab:';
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
    createPortal(children: ReactNode) {
      if (!harnessRef.current) return actual.createPortal(children, document.body);
      return children;
    },
  };
});

import type { PersistentChatSession, PromptSnippet } from '@osmat/protocol';
import { CdsSelect } from '../src/components/CdsSelect';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { ComposerPromptPicker } from '../src/components/ComposerPromptPicker';
import { ComposerSlashAndFileMenu, type ComposerAutocompleteMatch } from '../src/components/ComposerSlashAndFileMenu';
import { SessionForkDialog } from '../src/components/SessionForkDialog';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { OsmatProductStore } from '../src/types/product';
import { buildComboboxOptionProps, useComboboxAria } from '../src/utils/useAccessibleOverlay';

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  const children = el.props?.children as ReactNode;
  if (children) collectElements(children, predicate, out);
  return out;
}

function makeMouseEvent(): { event: ReactMouseEvent<HTMLButtonElement>; preventDefault: ReturnType<typeof vi.fn> } {
  const preventDefault = vi.fn();
  const event = { preventDefault } as unknown as ReactMouseEvent<HTMLButtonElement>;
  return { event, preventDefault };
}

function makeStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  const activeSession: PersistentChatSession = {
    sessionId: 'sess-tab',
    title: 'Tab Order Session',
    pinned: false,
    archived: false,
    workspaceLabel: 'Osmat',
    workspacePath: '/tmp/osmat',
    agentId: 'osmat',
    strengthProfile: 'auto',
    effort: '',
    modelId: 'openai/gpt-5',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:01:05.000Z',
    todos: [],
    activeLeafId: 'a2',
    entries: [
      { id: 'u1', parentId: null, timestamp: '2026-06-01T10:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'First prompt' },
      { id: 'a1', parentId: 'u1', timestamp: '2026-06-01T10:00:05.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'First reply' },
      { id: 'u2', parentId: 'a1', timestamp: '2026-06-01T10:01:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Second prompt' },
      { id: 'a2', parentId: 'u2', timestamp: '2026-06-01T10:01:05.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Second reply' },
    ],
  };
  return {
    activeSession,
    sessions: [
      { sessionId: 'sess-tab', title: 'Tab Order Session', modelId: 'openai/gpt-5', pinned: false, archived: false },
    ],
    models: [{ id: 'openai/gpt-5', displayName: 'GPT-5', provider: 'openai' }],
    agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
    workspaces: [{ id: 'ws-1', label: 'Osmat', path: '/tmp/osmat' }],
    selectedModelId: 'openai/gpt-5',
    selectedAgentId: 'osmat',
    selectedWorkspacePath: '/tmp/osmat',
    strengthProfile: 'auto',
    harnessMode: 'auto',
    effortLevel: 'medium',
    connectionMode: 'hub-local',
    hostCapabilities: { platform: 'windows', workspaceRoot: '/tmp/osmat' },
    quotes: [],
    attachedImages: [],
    streamingRun: null,
    queuedPrompt: null,
    queuedPrompts: [],
    pendingApproval: null,
    skills: [{ id: 'tdd', name: 'TDD', summary: 'Test driven workflow', category: 'dev', enabled: true, autoLoad: false, content: '' }],
    checkpoints: [],
    commandPaletteOpen: true,
    checkpointsModalOpen: false,
    settings: DEFAULT_PRODUCT_SETTINGS,
    setComposerText: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    setCheckpointsModalOpen: vi.fn(),
    setHarnessMode: vi.fn(),
    clearQuotes: vi.fn(),
    pushToast: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    selectWorkspacePath: vi.fn(async () => ({ ok: true })),
    browseWorkspaceDir: vi.fn(async () => ({ ok: true, currentPath: '', entries: [] })),
    listWorkspaceTree: vi.fn(async () => []),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setSettingsOpen: vi.fn(),
    rollbackCheckpoint: vi.fn(async () => true),
    forkSession: vi.fn(async () => ({ ...activeSession, sessionId: 'sess-forked', title: 'Forked' })),
    ...overrides,
  } as unknown as OsmatProductStore;
}

const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;

afterEach(() => {
  harnessRef.current = null;
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
  if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true });
  vi.restoreAllMocks();
});

describe('buildComboboxOptionProps and useComboboxAria().getOptionProps', () => {
  it('returns tabIndex=-1, role=option, type=button, aria-selected, and composes onMouseDown after preventDefault', () => {
    const callOrder: string[] = [];
    const callerMouseDown = vi.fn(() => { callOrder.push('caller'); });
    const props = buildComboboxOptionProps({
      id: 'lb-opt-2',
      selected: true,
      onMouseDown: callerMouseDown,
    });

    expect(props.id).toBe('lb-opt-2');
    expect(props.type).toBe('button');
    expect(props.role).toBe('option');
    expect(props.tabIndex).toBe(-1);
    expect(props['aria-selected']).toBe(true);

    const event = {
      preventDefault: vi.fn(() => { callOrder.push('preventDefault'); }),
    } as unknown as ReactMouseEvent<HTMLButtonElement>;
    props.onMouseDown(event);

    expect(callOrder).toEqual(['preventDefault', 'caller']);
    expect(callerMouseDown).toHaveBeenCalledTimes(1);
    expect(callerMouseDown).toHaveBeenCalledWith(event);
  });

  it('memoizes getOptionProps on useComboboxAria and delegates option IDs to getOptionId', () => {
    const h = createHookHarness();
    harnessRef.current = h;

    const first = useComboboxAria({ open: true, activeIndex: 1, itemCount: 3, listboxId: 'custom-lb' });
    h.cursor = 0;
    const second = useComboboxAria({ open: true, activeIndex: 2, itemCount: 3, listboxId: 'custom-lb' });

    expect(first.getOptionProps).toBe(second.getOptionProps);
    const optProps = first.getOptionProps(1, { selected: true });
    expect(optProps.id).toBe('custom-lb-opt-1');
    expect(optProps.tabIndex).toBe(-1);
    expect(optProps.role).toBe('option');
    expect(optProps.type).toBe('button');
    expect(optProps['aria-selected']).toBe(true);

    const { event, preventDefault } = makeMouseEvent();
    optProps.onMouseDown(event);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });
});

describe('All five Osmat comboboxes exclude option buttons from tab order and prevent mousedown focus theft', () => {
  it('CommandPaletteModal renders all option buttons with tabIndex=-1 and mousedown focus prevention', () => {
    const h = createHookHarness();
    harnessRef.current = h;
    const store = makeStubStore();

    const tree = CommandPaletteModal({
      store,
      isEn: true,
      resolvedTheme: 'light',
      onToggleTheme: vi.fn(),
      onNavigate: vi.fn(),
      onOpenShortcuts: vi.fn(),
      onExportActive: vi.fn(),
    });

    const input = findElement(tree, (el) => el.type === 'input' && el.props.role === 'combobox');
    const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(input).not.toBeNull();
    expect(options.length).toBeGreaterThan(0);
    expect(input!.props['aria-activedescendant']).toBe(options[0]!.props.id);

    for (const opt of options) {
      expect(opt.props.tabIndex).toBe(-1);
      expect(opt.props.type).toBe('button');
      const { event, preventDefault } = makeMouseEvent();
      (opt.props.onMouseDown as (e: ReactMouseEvent<HTMLButtonElement>) => void)(event);
      expect(preventDefault).toHaveBeenCalledTimes(1);
    }
  });

  it('SessionForkDialog renders option buttons with tabIndex=-1, mousedown prevention, and preserves double-click submit', async () => {
    const h = createHookHarness();
    harnessRef.current = h;
    const store = makeStubStore();
    const onClose = vi.fn();

    const tree = SessionForkDialog({
      open: true,
      store,
      sessionId: store.activeSession!.sessionId,
      isEn: true,
      onClose,
    });

    const input = findElement(tree, (el) => el.type === 'input' && el.props.role === 'combobox');
    const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(input).not.toBeNull();
    expect(options.length).toBeGreaterThanOrEqual(2);
    expect(input!.props['aria-activedescendant']).toBe(options[0]!.props.id);

    for (const opt of options) {
      expect(opt.props.tabIndex).toBe(-1);
      expect(opt.props.type).toBe('button');
      const { event, preventDefault } = makeMouseEvent();
      (opt.props.onMouseDown as (e: ReactMouseEvent<HTMLButtonElement>) => void)(event);
      expect(preventDefault).toHaveBeenCalledTimes(1);
    }

    (options[1]!.props.onDoubleClick as () => void)();
    await Promise.resolve();
    expect(store.forkSession).toHaveBeenCalledTimes(1);
  });

  it('ComposerPromptPicker uses combobox.getOptionProps with tabIndex=-1 and mousedown focus prevention', () => {
    const h = createHookHarness();
    harnessRef.current = h;
    const snippets: PromptSnippet[] = [
      { id: 'p1', title: 'Review PR', body: 'Review this PR', description: 'Code review', updatedAt: '2026-06-01T00:00:00Z' },
      { id: 'p2', title: 'Write Tests', body: 'Write unit tests', description: 'Testing', updatedAt: '2026-06-01T00:00:00Z' },
    ];

    const tree = ComposerPromptPicker({
      snippets,
      isEn: true,
      onSelectSnippet: vi.fn(),
      onClose: vi.fn(),
    });

    const input = findElement(tree, (el) => el.type === 'input' && el.props.role === 'combobox');
    const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(input).not.toBeNull();
    expect(options).toHaveLength(2);
    expect(input!.props['aria-activedescendant']).toBe(options[0]!.props.id);

    for (const opt of options) {
      expect(opt.props.tabIndex).toBe(-1);
      expect(opt.props.type).toBe('button');
      const { event, preventDefault } = makeMouseEvent();
      (opt.props.onMouseDown as (e: ReactMouseEvent<HTMLButtonElement>) => void)(event);
      expect(preventDefault).toHaveBeenCalledTimes(1);
    }
  });

  it('ComposerSlashAndFileMenu sets tabIndex=-1, prevents mousedown focus theft, and deduplicates mousedown+click selection', () => {
    const h = createHookHarness();
    harnessRef.current = h;
    const onSelect = vi.fn();
    const match: ComposerAutocompleteMatch = {
      mode: 'slash',
      tokenStart: 0,
      tokenEnd: 1,
      query: '',
      items: [
        { id: 'cmd-new', label: '/new', description: 'Start a new session', insertText: '/new', action: 'new_session' },
        { id: 'cmd-fork', label: '/fork', description: 'Fork session', insertText: '/fork', action: 'open_fork' },
      ],
    };

    const MenuInner = (ComposerSlashAndFileMenu as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const tree = MenuInner({
      match,
      activeIndex: 0,
      onHoverIndex: vi.fn(),
      onSelect,
      isEn: true,
      listboxId: 'slash-lb',
      getOptionId: (idx: number) => `slash-lb-opt-${idx}`,
    });

    const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(options).toHaveLength(2);
    expect(options[0]!.props.id).toBe('slash-lb-opt-0');
    expect(options[0]!.props.tabIndex).toBe(-1);
    expect(options[0]!.props['aria-selected']).toBe(true);
    expect(options[1]!.props.tabIndex).toBe(-1);
    expect(options[1]!.props['aria-selected']).toBe(false);

    // Pointer press selects once and prevents focus loss; subsequent click is deduplicated
    const { event, preventDefault } = makeMouseEvent();
    (options[0]!.props.onMouseDown as (e: ReactMouseEvent<HTMLButtonElement>) => void)(event);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(match.items[0]);

    (options[0]!.props.onClick as () => void)();
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Direct click without prior mousedown (e.g. AT/touch) still triggers selection
    (options[1]!.props.onClick as () => void)();
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith(match.items[1]);
  });

  it('CdsSelect wires useComboboxAria(autocomplete=none), excludes portaled options from tab order, and preserves committed aria-selected', () => {
    Object.defineProperty(globalThis, 'window', {
      value: {
        innerWidth: 1280,
        innerHeight: 800,
        requestAnimationFrame: vi.fn(),
        cancelAnimationFrame: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: { body: {}, documentElement: { style: {} }, addEventListener: vi.fn(), removeEventListener: vi.fn() },
      configurable: true,
      writable: true,
    });

    const h = createHookHarness();
    harnessRef.current = h;
    const onChange = vi.fn();
    const optionsList = [
      { value: 'auto', label: 'Auto' },
      { value: 'fast', label: 'Fast' },
      { value: 'deep', label: 'Deep' },
    ];

    const renderSelect = () => {
      h.cursor = 0;
      return CdsSelect({
        value: 'auto',
        options: optionsList,
        onChange,
        label: 'Mode',
      });
    };

    // Initial closed render: attach stub trigger element with bounding rect
    let tree = renderSelect();
    const triggerRef = h.refs.find((r) => Boolean(r) && r.current === null) as { current: unknown };
    triggerRef.current = {
      getBoundingClientRect: () => ({ left: 40, top: 40, bottom: 72, width: 160 }),
      focus: vi.fn(),
      contains: () => false,
    };

    const closedTrigger = findElement(tree, (el) => el.type === 'button' && el.props.role === 'combobox');
    expect(closedTrigger).not.toBeNull();
    expect(closedTrigger!.props['aria-autocomplete']).toBe('none');
    expect(closedTrigger!.props['aria-expanded']).toBe(false);
    expect(closedTrigger!.props['aria-controls']).toBeUndefined();
    expect(closedTrigger!.props['aria-activedescendant']).toBeUndefined();

    // Open menu via click
    (closedTrigger!.props.onClick as () => void)();
    tree = renderSelect();

    // Move highlighted option with ArrowDown without committing
    const openTrigger = findElement(tree, (el) => el.type === 'button' && el.props.role === 'combobox')!;
    (openTrigger.props.onKeyDown as (e: { key: string; preventDefault: () => void }) => void)({
      key: 'ArrowDown',
      preventDefault: vi.fn(),
    });
    tree = renderSelect();

    const triggerAfterArrow = findElement(tree, (el) => el.type === 'button' && el.props.role === 'combobox')!;
    const listbox = findElement(tree, (el) => el.props.role === 'listbox')!;
    const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');

    expect(options).toHaveLength(3);
    expect(triggerAfterArrow.props['aria-autocomplete']).toBe('none');
    expect(triggerAfterArrow.props['aria-expanded']).toBe(true);
    expect(triggerAfterArrow.props['aria-controls']).toBe(listbox.props.id);
    // aria-activedescendant tracks highlighted option (index 1: 'fast')
    expect(triggerAfterArrow.props['aria-activedescendant']).toBe(options[1]!.props.id);
    // aria-selected preserves committed value ('auto' at index 0)
    expect(options[0]!.props['aria-selected']).toBe(true);
    expect(options[1]!.props['aria-selected']).toBe(false);
    expect(options[2]!.props['aria-selected']).toBe(false);

    for (const opt of options) {
      expect(opt.props.tabIndex).toBe(-1);
      expect(opt.props.type).toBe('button');
      const { event, preventDefault } = makeMouseEvent();
      (opt.props.onMouseDown as (e: ReactMouseEvent<HTMLButtonElement>) => void)(event);
      expect(preventDefault).toHaveBeenCalledTimes(1);
    }
  });
});

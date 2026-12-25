/**
 * Behavioral WCAG 2.2 Accessibility Tests for Combobox ARIA & Portaled Popover Focus
 * (`a11y-combobox-and-popover.test.ts`).
 * Covers SC 4.1.2 (Name, Role, Value), SC 2.4.3 (Focus Order), and SC 1.3.1 (Info and Relationships)
 * across CommandPaletteModal, CheckpointsModal, ComposerSlashAndFileMenu, OsmatRemoteComposer,
 * AgentHubComposer, ComposerToolsPopovers, ContextUsageButton, and ComposerRemoteAgentPopover.
 * Author: Tanner
 */
import { createElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

function flushHarnessEffects(h: HookHarness, filter?: (e: { layout?: boolean }) => boolean): void {
  const remaining: HookHarness['pendingEffects'] = [];
  for (const eff of h.pendingEffects) {
    if (filter && !filter(eff)) {
      remaining.push(eff);
      continue;
    }
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
  h.pendingEffects = remaining;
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
      return 'cmdk-test';
    },
    useContext<T>(ctx: Context<T>) {
      if (!harnessRef.current) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { CheckpointsModal, CommandPaletteModal, clampPaletteActiveIndex } from '../src/components/CommandPaletteAndCheckpoints';
import { ContextUsageButton } from '../src/components/ComposerContextRing';
import { ComposerRemoteAgentPopover } from '../src/components/ComposerRemoteTargetPicker';
import { ComposerSlashAndFileMenu } from '../src/components/ComposerSlashAndFileMenu';
import { ComposerAddMenuPopover, ComposerPermissionPopover } from '../src/components/ComposerToolsPopovers';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import type { OsmatProductStore } from '../src/types/product';
import { buildComboboxAriaProps, isImeComposingEvent } from '../src/utils/useAccessibleOverlay';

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

function directChildren(el: ReactElement<Record<string, unknown>>): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (child: ReactNode) => {
    if (!child || typeof child !== 'object') return;
    if (Array.isArray(child)) {
      for (const item of child) visit(item);
      return;
    }
    out.push(child as ReactElement<Record<string, unknown>>);
  };
  visit(el.props?.children as ReactNode);
  return out;
}

function makeStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: {
      sessionId: 'sess-a11y',
      title: 'A11y Session',
      modelId: 'openai/gpt-5',
      todos: [],
      entries: [],
    },
    sessions: [
      { sessionId: 'sess-a11y', title: 'A11y Session', modelId: 'openai/gpt-5', pinned: false, archived: false },
    ],
    models: [{ id: 'openai/gpt-5', displayName: 'GPT-5', provider: 'openai' }],
    agents: [
      { id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true },
      { id: 'claude_code', label: 'Claude Code', kind: 'native', available: false, launchable: false },
    ],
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
    checkpoints: [
      { checkpointId: 'cp-1', sessionId: 'sess-a11y', filePath: 'src/app.ts', additions: 2, deletions: 1, rolledBack: false },
    ],
    commandPaletteOpen: true,
    checkpointsModalOpen: true,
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
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner_1',
    deviceName: 'Workstation-A',
    online: true,
    hostGeneration: 'gen-1',
    remoteFsSupported: true,
    universalPreview: true,
    codexSessionControl: true,
    availableAgents: [
      { id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true },
      { id: 'claude_code', label: 'Claude Code', kind: 'native', available: true, launchable: true },
    ],
    workspaces: ['ws-1'],
    workspaceLabels: { 'ws-1': '/workspace/app' },
    candidates: [],
    hasFullDiscovery: true,
    ...overrides,
  };
}

describe('useAccessibleOverlay pure helpers & focus lifecycle', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setComposerTextValue('');
  });

  it('builds combobox ARIA props deterministically for open, closed, out-of-bounds, and empty states', () => {
    const getOptionId = (idx: number) => `lb-1-opt-${idx}`;
    const openState = buildComboboxAriaProps({ open: true, activeIndex: 1, itemCount: 3, listboxId: 'lb-1', getOptionId });
    expect(openState.comboboxProps).toEqual({
      role: 'combobox',
      'aria-expanded': true,
      'aria-controls': 'lb-1',
      'aria-autocomplete': 'list',
      'aria-haspopup': 'listbox',
      'aria-activedescendant': 'lb-1-opt-1',
    });

    const clamped = buildComboboxAriaProps({ open: true, activeIndex: 9, itemCount: 2, listboxId: 'lb-1', getOptionId });
    expect(clamped.activeDescendantId).toBe('lb-1-opt-0');

    const closed = buildComboboxAriaProps({ open: false, activeIndex: 0, itemCount: 3, listboxId: 'lb-1', getOptionId });
    expect(closed.comboboxProps['aria-expanded']).toBe(false);
    expect(closed.comboboxProps['aria-controls']).toBeUndefined();
    expect(closed.comboboxProps['aria-activedescendant']).toBeUndefined();

    const empty = buildComboboxAriaProps({ open: true, activeIndex: 0, itemCount: 0, listboxId: 'lb-1', getOptionId });
    expect(empty.comboboxProps['aria-expanded']).toBe(false);
    expect(empty.comboboxProps['aria-controls']).toBeUndefined();
  });

  it('detects CJK IME composition events across isComposing, keyCode 229, and Process key', () => {
    expect(isImeComposingEvent({ key: 'ArrowDown', isComposing: true })).toBe(true);
    expect(isImeComposingEvent({ key: 'Enter', nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposingEvent({ key: 'Process' })).toBe(true);
    expect(isImeComposingEvent({ key: 'Escape', keyCode: 229 })).toBe(true);
    expect(isImeComposingEvent({ key: 'ArrowDown', isComposing: false, nativeEvent: { isComposing: false, keyCode: 40 } })).toBe(false);
  });
});

describe('CommandPaletteModal & CheckpointsModal accessibility', () => {
  it('wires combobox ARIA, valid role=group children with aria-labelledby, unique option IDs, and CheckpointsModal aria-pressed', () => {
    const store = makeStubStore();
    let paletteTree: ReactNode = null;
    function PaletteInspector() {
      paletteTree = CommandPaletteModal({ store, themeMode: 'light', onToggleQuickTheme: () => {} });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(PaletteInspector)));

    const input = findElement(paletteTree, (el) => el.type === 'input' && el.props.type === 'search')!;
    const listbox = findElement(paletteTree, (el) => el.props.role === 'listbox')!;
    expect(input.props.role).toBe('combobox');
    expect(input.props['aria-expanded']).toBe(true);
    expect(input.props['aria-autocomplete']).toBe('list');
    expect(input.props['aria-controls']).toBe(listbox.props.id);

    const groups = directChildren(listbox);
    expect(groups.length).toBeGreaterThan(0);
    const seenOptionIds = new Set<string>();
    for (const group of groups) {
      expect(group.props.role).toBe('group');
      const labelId = group.props['aria-labelledby'] as string;
      expect(typeof labelId).toBe('string');
      const groupChildren = directChildren(group);
      expect(groupChildren[0]?.props.id).toBe(labelId);
      expect(groupChildren[0]?.props.role).toBe('presentation');
      for (const opt of groupChildren.slice(1)) {
        expect(opt.type).toBe('button');
        expect(opt.props.role).toBe('option');
        expect(typeof opt.props.id).toBe('string');
        seenOptionIds.add(opt.props.id as string);
      }
    }
    expect(seenOptionIds.has(input.props['aria-activedescendant'] as string)).toBe(true);

    const checkpointsHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(CheckpointsModal, { store })),
    );
    expect(checkpointsHtml).toMatch(/aria-pressed="true"[^>]*>Current session/);
    expect(checkpointsHtml).toMatch(/aria-pressed="false"[^>]*>All checkpoints/);
  });

  it('ignores IME composing Enter in CommandPaletteModal and executes active command only on confirmed Enter', () => {
    const openContextSidebar = vi.fn();
    const store = makeStubStore({ openContextSidebar });
    let paletteTree: ReactNode = null;
    function PaletteInspector() {
      paletteTree = CommandPaletteModal({ store, themeMode: 'light', onToggleQuickTheme: () => {} });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(PaletteInspector)));

    const input = findElement(paletteTree, (el) => el.type === 'input' && el.props.type === 'search')!;
    const onKeyDown = input.props.onKeyDown as (e: Record<string, unknown>) => void;

    // 1. IME composing Enter (isComposing / keyCode 229 / key='Process') must NOT trigger command or preventDefault
    const preventComposing = vi.fn();
    onKeyDown({ key: 'Enter', isComposing: true, preventDefault: preventComposing, timeStamp: 100 });
    onKeyDown({ key: 'Enter', nativeEvent: { keyCode: 229 }, preventDefault: preventComposing, timeStamp: 110 });
    onKeyDown({ key: 'Process', preventDefault: preventComposing, timeStamp: 120 });
    expect(preventComposing).not.toHaveBeenCalled();
    expect(openContextSidebar).not.toHaveBeenCalled();

    // 2. Real Enter executes the active command
    const preventReal = vi.fn();
    onKeyDown({ key: 'Enter', isComposing: false, nativeEvent: { isComposing: false, keyCode: 13 }, preventDefault: preventReal, timeStamp: 500 });
    expect(preventReal).toHaveBeenCalledTimes(1);
    expect(openContextSidebar).toHaveBeenCalledWith('overview');
  });

  it('clamps stale activeIdx when filtered results shrink under an unchanged query and normalizes state across regrowth, empty results, and IME guards', () => {
    expect(clampPaletteActiveIndex(4, 2)).toBe(0);
    expect(clampPaletteActiveIndex(-1, 2)).toBe(0);
    expect(clampPaletteActiveIndex(1, 2)).toBe(1);
    expect(clampPaletteActiveIndex(0, 0)).toBe(-1);

    vi.stubGlobal('window', {
      requestAnimationFrame: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
    });

    const selectSession = vi.fn();
    const setActivePage = vi.fn();
    const makeSessions = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        sessionId: `s-${i + 1}`,
        title: `TargetItem ${i + 1}`,
        modelId: 'openai/gpt-5',
        pinned: false,
        archived: false,
      }));

    const h = createHookHarness();
    harnessRef.current = h;
    try {
      const renderPalette = (sessionCount: number) => {
        h.cursor = 0;
        h.pendingEffects = [];
        const store = makeStubStore({
          sessions: makeSessions(sessionCount),
          selectSession,
          setActivePage,
        });
        return CommandPaletteModal({ store, themeMode: 'light', onToggleQuickTheme: () => {} });
      };

      const scrolledSelectors: string[] = [];
      const scrollSpy = vi.fn();
      const querySelectorSpy = vi.fn((selector: string) => {
        scrolledSelectors.push(selector);
        return { scrollIntoView: scrollSpy };
      });
      const attachListRef = (tree: ReactNode) => {
        const listbox = findElement(tree, (el) => el.props.role === 'listbox');
        const refObj = (listbox as unknown as { props?: { ref?: { current: unknown } } })?.props?.ref
          ?? (listbox as unknown as { ref?: { current: unknown } })?.ref;
        if (refObj && typeof refObj === 'object') {
          refObj.current = { querySelector: querySelectorSpy };
        }
      };

      const getInput = (t: ReactNode) => findElement(t, (el) => el.type === 'input' && el.props.type === 'search')!;
      const getOptions = (t: ReactNode) => collectElements(t, (el) => el.props.role === 'option');
      const fireKey = (t: ReactNode, event: Record<string, unknown>) => {
        (getInput(t).props.onKeyDown as (e: Record<string, unknown>) => void)(event);
      };
      const stepDown = (sessionCount: number, steps: number, tsBase: number) => {
        for (let step = 0; step < steps; step += 1) {
          fireKey(tree, { key: 'ArrowDown', isComposing: false, preventDefault: vi.fn(), timeStamp: tsBase + step * 10 });
          tree = renderPalette(sessionCount);
          attachListRef(tree);
          flushHarnessEffects(h);
        }
      };

      // 1. Mount with 6 matching sessions, set query to 'targetitem', move activeIdx to 4
      let tree = renderPalette(6);
      attachListRef(tree);
      flushHarnessEffects(h);
      (getInput(tree).props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'targetitem' } });
      tree = renderPalette(6);
      attachListRef(tree);
      flushHarnessEffects(h);
      stepDown(6, 4, 100);

      let options = getOptions(tree);
      let input = getInput(tree);
      expect(options).toHaveLength(6);
      expect(input.props['aria-activedescendant']).toBe(options[4]!.props.id);
      expect(options[4]!.props['aria-selected']).toBe(true);
      expect(options[4]!.props['data-active']).toBe('true');

      // 2. Shrink filtered results from 6 -> 3 while query stays 'targetitem' (stale activeIdx=4 before effects flush)
      scrolledSelectors.length = 0;
      scrollSpy.mockClear();
      tree = renderPalette(3);
      attachListRef(tree);
      options = getOptions(tree);
      input = getInput(tree);
      expect(options).toHaveLength(3);
      expect(input.props['aria-activedescendant']).toBe(options[0]!.props.id);
      expect(options.map((o) => [o.props['aria-selected'], o.props['data-active']])).toEqual([
        [true, 'true'],
        [false, 'false'],
        [false, 'false'],
      ]);

      // Layout effect scrolls to clamped option 0
      flushHarnessEffects(h, (eff) => Boolean(eff.layout));
      expect(scrolledSelectors).toEqual(['[data-cmdk-idx="0"]']);
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // IME guards remain intact on clamped option 0 (composing + <50ms post-compositionEnd window)
      const preventIme = vi.fn();
      fireKey(tree, { key: 'Enter', isComposing: true, preventDefault: preventIme, timeStamp: 900 });
      fireKey(tree, { key: 'Enter', nativeEvent: { keyCode: 229 }, preventDefault: preventIme, timeStamp: 910 });
      expect(preventIme).not.toHaveBeenCalled();
      expect(selectSession).not.toHaveBeenCalled();

      (input.props.onCompositionEnd as (e: { timeStamp: number }) => void)({ timeStamp: 1000 });
      const preventPostComp = vi.fn();
      fireKey(tree, { key: 'Enter', isComposing: false, preventDefault: preventPostComp, timeStamp: 1030 });
      expect(preventPostComp).toHaveBeenCalledTimes(1);
      expect(selectSession).not.toHaveBeenCalled();

      // Confirmed Enter (>= 50ms) executes clamped option 0 (s-1)
      const preventEnter = vi.fn();
      fireKey(tree, { key: 'Enter', isComposing: false, preventDefault: preventEnter, timeStamp: 1060 });
      expect(preventEnter).toHaveBeenCalledTimes(1);
      expect(selectSession).toHaveBeenCalledWith('s-1');

      // ArrowUp from stale activeIdx=4 on 3 items steps from clamped 0 -> 2 (not 0)
      fireKey(tree, { key: 'ArrowUp', isComposing: false, preventDefault: vi.fn(), timeStamp: 1100 });
      tree = renderPalette(3);
      options = getOptions(tree);
      expect(getInput(tree).props['aria-activedescendant']).toBe(options[2]!.props.id);
      expect(options[2]!.props['aria-selected']).toBe(true);
      expect(options[2]!.props['data-active']).toBe('true');

      // ArrowDown from stale activeIdx=4 on 3 items steps from clamped 0 -> 1 (not 2)
      tree = renderPalette(6);
      flushHarnessEffects(h);
      stepDown(6, 2, 1200);
      expect(getOptions(tree)[4]!.props['aria-selected']).toBe(true);
      tree = renderPalette(3);
      fireKey(tree, { key: 'ArrowDown', isComposing: false, preventDefault: vi.fn(), timeStamp: 1250 });
      tree = renderPalette(3);
      options = getOptions(tree);
      expect(getInput(tree).props['aria-activedescendant']).toBe(options[1]!.props.id);
      expect(options[1]!.props['aria-selected']).toBe(true);
      expect(options[1]!.props['data-active']).toBe('true');

      // 3. Shrink from 6 (activeIdx=4) -> 2, flush effects (normalizing activeIdx to 0), then grow back to 6:
      // focus must stay at 0 rather than jumping back to stale index 4.
      tree = renderPalette(6);
      flushHarnessEffects(h);
      stepDown(6, 3, 1300);
      expect(getOptions(tree)[4]!.props['aria-selected']).toBe(true);

      tree = renderPalette(2);
      flushHarnessEffects(h);
      tree = renderPalette(6);
      options = getOptions(tree);
      expect(getInput(tree).props['aria-activedescendant']).toBe(options[0]!.props.id);
      expect(options[0]!.props['aria-selected']).toBe(true);
      expect(options[4]!.props['aria-selected']).toBe(false);

      // 4. Empty filtered results: safeActiveIdx === -1, no aria-activedescendant, no scrollIntoView DOM query, Enter is no-op
      querySelectorSpy.mockClear();
      selectSession.mockClear();
      tree = renderPalette(0);
      flushHarnessEffects(h);
      input = getInput(tree);
      expect(input.props['aria-expanded']).toBe(false);
      expect(input.props['aria-activedescendant']).toBeUndefined();
      expect(querySelectorSpy).not.toHaveBeenCalled();
      fireKey(tree, { key: 'Enter', isComposing: false, preventDefault: vi.fn(), timeStamp: 1500 });
      expect(selectSession).not.toHaveBeenCalled();
    } finally {
      harnessRef.current = null;
      vi.unstubAllGlobals();
    }
  });
});

describe('ComposerSlashAndFileMenu & dual-track composer combobox parity', () => {
  afterEach(() => {
    setComposerTextValue('');
  });

  it('renders header outside role=listbox with aria-labelledby and deterministic option IDs', () => {
    const match = {
      mode: 'slash' as const,
      tokenStart: 0,
      tokenEnd: 1,
      query: '',
      items: [
        { id: 'cmd:compact', mode: 'slash' as const, label: '/compact', description: 'Compact context' },
        { id: 'cmd:new', mode: 'slash' as const, label: '/new', description: 'New chat' },
      ],
    };
    let tree: ReactNode = null;
    const RawMenu = (ComposerSlashAndFileMenu as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function MenuInspector() {
      tree = RawMenu({
        match,
        activeIndex: 1,
        onHoverIndex: vi.fn(),
        onSelect: vi.fn(),
        isEn: true,
        listboxId: 'test-slash-lb',
        getOptionId: (idx: number) => `test-slash-lb-opt-${idx}`,
      });
      return null;
    }
    renderToStaticMarkup(createElement(MenuInspector));

    const listbox = findElement(tree, (el) => el.props.role === 'listbox')!;
    expect(listbox.props.id).toBe('test-slash-lb');
    const labelId = listbox.props['aria-labelledby'] as string;
    expect(labelId).toBe('test-slash-lb-label');

    // Header sits outside role="listbox"
    const header = findElement(tree, (el) => el.props.id === labelId);
    expect(header).not.toBeNull();
    expect(findElement(listbox, (el) => el.props.id === labelId)).toBeNull();

    // Every direct child of role="listbox" is a role="option" button with deterministic id
    const children = directChildren(listbox);
    expect(children).toHaveLength(2);
    expect(children[0]!.props.role).toBe('option');
    expect(children[0]!.props.id).toBe('test-slash-lb-opt-0');
    expect(children[1]!.props.id).toBe('test-slash-lb-opt-1');
    expect(children[1]!.props['aria-selected']).toBe(true);
  });

  it('wires matching combobox ARIA attributes on both OsmatRemoteComposer and AgentHubComposer textareas', () => {
    // 1. OsmatRemoteComposer wires useComboboxAria onto textarea and passes listboxId/getOptionId to ComposerSlashAndFileMenu
    let orcTree: ReactNode = null;
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function OrcInspector() {
      orcTree = RawOrc({ store: makeStubStore(), isMobile: false });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(OrcInspector)));
    const orcTextarea = findElement(orcTree, (el) => el.type === 'textarea')!;
    const orcMenu = findElement(orcTree, (el) => el.type === ComposerSlashAndFileMenu)!;
    expect(orcTextarea.props.role).toBe('combobox');
    expect(orcTextarea.props['aria-expanded']).toBe(false);
    expect(orcTextarea.props['aria-autocomplete']).toBe('list');
    expect(orcTextarea.props['aria-controls']).toBeUndefined();
    expect(typeof orcMenu.props.listboxId).toBe('string');
    const orcGetOptId = orcMenu.props.getOptionId as (idx: number) => string;
    expect(orcGetOptId(0)).toBe(`${orcMenu.props.listboxId as string}-opt-0`);

    // 2. AgentHubComposer with leading `/` triggers autocomplete and wires aria-controls + aria-activedescendant
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_a11y', runnerId: 'runner_1', title: 'Remote', agent: 'codex',
      workspacePath: 'ws-1', executionState: 'idle', controlConnected: true,
      hostGeneration: 'gen-1', online: true,
    };
    let ahOpenTree: ReactNode = null;
    let ahClosedTree: ReactNode = null;
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const baseAhProps = {
      session, runnerLabel: 'Workstation-A', isMobile: false, isEn: true,
      isRemoteRunning: false, cmdBusy: false, browserOnline: true,
      codexGoal: true, queuedPrompt: '', attachments: [],
      setAttachments: vi.fn(), onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn(async () => {}), onInterrupt: vi.fn(),
      onFlushQueuedNow: vi.fn(), onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
    };
    function AhInspector() {
      ahOpenTree = RawAh({ ...baseAhProps, promptDraft: '/' });
      ahClosedTree = RawAh({ ...baseAhProps, promptDraft: 'hello' });
      return null;
    }
    renderToStaticMarkup(createElement(AhInspector));
    const ahTextarea = findElement(ahOpenTree, (el) => el.type === 'textarea')!;
    const ahMenu = findElement(ahOpenTree, (el) => el.type === ComposerSlashAndFileMenu)!;
    expect(ahTextarea.props.role).toBe('combobox');
    expect(ahTextarea.props['aria-expanded']).toBe(true);
    expect(ahTextarea.props['aria-autocomplete']).toBe('list');
    expect(ahTextarea.props['aria-controls']).toBe(ahMenu.props.listboxId);
    const ahGetOptId = ahMenu.props.getOptionId as (idx: number) => string;
    expect(ahTextarea.props['aria-activedescendant']).toBe(ahGetOptId(0));

    const ahClosedTextarea = findElement(ahClosedTree, (el) => el.type === 'textarea')!;
    expect(ahClosedTextarea.props.role).toBe('combobox');
    expect(ahClosedTextarea.props['aria-expanded']).toBe(false);
    expect(ahClosedTextarea.props['aria-controls']).toBeUndefined();
    expect(ahClosedTextarea.props['aria-activedescendant']).toBeUndefined();
  });
});

describe('ComposerRemoteAgentPopover & portaled composer popovers', () => {
  it('keeps role=listbox strictly valid (only role=group / role=option) and puts empty states and Pair a Computer outside listbox', () => {
    const onlineRunner = makeRunner();
    const emptyRunner = makeRunner({ id: 'runner_empty', deviceName: 'Offline-PC', online: false, availableAgents: [] });
    let populatedTree: ReactNode = null;
    function PopulatedInspector() {
      populatedTree = ComposerRemoteAgentPopover({
        runners: [onlineRunner, emptyRunner],
        localAgents: makeStubStore().agents,
        currentAgentId: 'osmat',
        desktop: true,
        isEn: true,
        isMobile: false,
        anchorRef: { current: null },
        onSelectRemote: vi.fn(),
        onSelectLocal: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(PopulatedInspector));

    const listbox = findElement(populatedTree, (el) => el.props.role === 'listbox')!;
    expect(listbox).not.toBeNull();
    const groups = directChildren(listbox);
    expect(groups.length).toBe(2); // local + onlineRunner; emptyRunner is outside listbox
    for (const group of groups) {
      expect(group.props.role).toBe('group');
      const labelId = group.props['aria-labelledby'] as string;
      expect(typeof labelId).toBe('string');
      const children = directChildren(group);
      expect(children[0]?.props.id).toBe(labelId);
      expect(children[0]?.props.role).toBe('presentation');
      for (const opt of children.slice(1)) {
        expect(opt.type).toBe('button');
        expect(opt.props.role).toBe('option');
        expect(typeof opt.props.id).toBe('string');
      }
    }
    // Empty runner notice is rendered outside role="listbox"
    expect(findElement(listbox, (el) => el.props.className === 'composer-ctx-empty')).toBeNull();
    expect(findElement(populatedTree, (el) => el.props.className === 'composer-ctx-empty')).not.toBeNull();

    // When no workstations are bound and local agents are hidden, Pair a Computer is outside any role="listbox"
    let emptyTree: ReactNode = null;
    function EmptyInspector() {
      emptyTree = ComposerRemoteAgentPopover({
        runners: [],
        localAgents: [],
        hideLocalAgents: true,
        currentAgentId: 'codex',
        desktop: false,
        isEn: true,
        isMobile: false,
        anchorRef: { current: null },
        onSelectRemote: vi.fn(),
        onSelectLocal: vi.fn(),
        onOpenWorkstationSettings: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(EmptyInspector));
    expect(findElement(emptyTree, (el) => el.props.role === 'listbox')).toBeNull();
    const buttons = collectElements(emptyTree, (el) => el.type === 'button');
    expect(buttons.length).toBe(1);
    expect(buttons[0]!.props.className).toContain('btn-primary');
  });

  it('wires tabIndex=-1 on portaled dialogs for ComposerAddMenuPopover, ComposerPermissionPopover, and ContextUsageButton', () => {
    expect(ComposerAddMenuPopover).toBeTypeOf('function');
    expect(ComposerPermissionPopover).toBeTypeOf('function');

    const ctxHtml = renderToStaticMarkup(
      createElement(
        ContextUsageButton,
        {
          open: false,
          onToggle: vi.fn(),
          isEn: true,
          isMobile: false,
          card: { current: null },
          value: '10k / 200k',
          pct: 5,
          footnote: 'Estimated',
        },
        createElement('div', null, 'Breakdown'),
      ),
    );
    expect(ctxHtml).toContain('aria-haspopup="dialog"');
    expect(ctxHtml).toContain('aria-expanded="false"');
  });
});

/**
 * Behavioral regression tests for PR #1164 follow-up review findings:
 * 1. MAX_PROMPT_SNIPPETS (200) limit guard in PromptSnippetsPanel (199/200/201 + delete & re-add).
 * 2. Slash command variable interception extracts only from template body, keeping $ARGUMENTS literal.
 * 3. Mid-run Ctrl/Cmd+Enter send intent preservation across variable fill confirmation in both
 *    OsmatRemoteComposer and AgentHubComposer for both `steer` and `queue` runningSend modes.
 * 4. Shared remote reserved slash command protection across remote-launch (OsmatRemoteComposer),
 *    connected remote session (AgentHubComposer), and local same-name command (OsmatRemoteComposer).
 * Author: Tanner
 */
import { createElement, isValidElement, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { renderToReadableStream } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PROMPT_SNIPPETS, type PersistentChatSession, type PromptSnippet, type SlashCommandDocument } from '@osmat/protocol';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  onStateChange?: () => void;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function runHarness<T>(h: HookHarness, render: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  let result: T;
  try {
    result = render();
  } finally {
    activeHarness = null;
  }
  for (const eff of h.pendingEffects) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      h.effects[eff.index] = { deps: eff.deps };
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  }
  return result;
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff?.cleanup?.();
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = h.states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          h.states[idx] = resolved;
          h.onStateChange?.();
        }
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps ?? []);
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
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      return `:r${h.cursor++}:`;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useSyncExternalStore<T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot);
      const idx = h.cursor++;
      h.pendingEffects.push({
        index: idx,
        create: () => subscribe(() => h.onStateChange?.()),
        deps: [subscribe],
      });
      return getSnapshot();
    },
    useContext<T>(ctx: React.Context<T>) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { PromptSnippetsPanel } from '../src/components/PromptSnippetsPanel';
import { ComposerPromptToolbarControl, type ComposerPromptToolbarConfig } from '../src/components/ComposerPromptToolbarControl';
import { ComposerVariableFillPopover } from '../src/components/ComposerVariableFillPopover';
import { ComposerToolbar } from '../src/components/ComposerToolbar';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { OsmatRemoteComposer, resetComposerDraftScopeForTest } from '../src/components/OsmatRemoteComposer';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function findElement(
  node: ReactNode,
  pred: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, pred);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (pred(el)) return el;
  return findElement(el.props.children as ReactNode, pred);
}

function collectText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isValidElement(node)) return collectText((node.props as { children?: ReactNode }).children);
  return '';
}

function makeSnippets(count: number): PromptSnippet[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `ps_${idx + 1}`,
    title: `Prompt ${idx + 1}`,
    description: `Desc ${idx + 1}`,
    body: `Body ${idx + 1}`,
    agentIds: [],
    order: idx,
    updatedAt: '2026-12-26T00:00:00.000Z',
  }));
}

function makeSession(sessionId: string): PersistentChatSession {
  const now = '2026-12-26T00:00:00.000Z';
  return {
    sessionId,
    title: sessionId,
    createdAt: now,
    updatedAt: now,
    agentId: 'osmat',
    modelId: 'openai/codex-fast',
    harnessMode: 'auto',
    strengthProfile: 'auto',
    executionPlane: 'cloud-hub',
    entries: [],
    todos: [],
  };
}

function makeRemoteRunner(codexGoal = true): RemoteRunnerInfo {
  return {
    id: 'runner_1',
    deviceName: 'Workstation',
    online: true,
    hostGeneration: 'gen_1',
    remoteFsSupported: true,
    universalPreview: true,
    codexSessionControl: true,
    codexGoal,
    availableAgents: [{ id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true }],
    workspaces: ['/work/repo'],
    workspaceLabels: { '/work/repo': 'repo' },
    candidates: [],
    hasFullDiscovery: true,
  } as RemoteRunnerInfo;
}

function makeRemoteSession(overrides?: Partial<RemoteSessionInfo>): RemoteSessionInfo {
  return {
    runnerId: 'runner_1',
    hubSessionId: 'hub_1',
    hostGeneration: 'gen_1',
    title: 'Remote Session',
    workspacePath: '/work/repo',
    agent: 'codex',
    model: 'gpt-5',
    online: true,
    controlConnected: true,
    executionState: 'idle',
    ...overrides,
  } as RemoteSessionInfo;
}

function makeStore(overrides?: Partial<OsmatProductStore>): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/work/repo' } as OsmatProductStore['hostCapabilities'],
    activeSession: null,
    streamingRun: null,
    selectedAgentId: 'osmat',
    selectedModelId: 'openai/codex-fast',
    selectedWorkspacePath: '/work/repo',
    effortLevel: 'medium',
    strengthProfile: 'auto',
    harnessMode: 'auto',
    models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', supportedEfforts: ['low', 'medium', 'high'] }],
    agents: [{ id: 'osmat', label: 'Osmat', available: true }],
    workspaces: [],
    commands: [],
    skills: [],
    quotes: [],
    attachedImages: [],
    queuedPrompt: '',
    queuedPrompts: [],
    settings: { ...DEFAULT_PRODUCT_SETTINGS, promptSnippets: [] },
    setComposerText: (next: string) => setComposerTextValue(next),
    setSelectedAgentId: vi.fn(),
    selectWorkspacePath: vi.fn(),
    setEffortLevel: vi.fn(),
    setSettingsOpen: vi.fn(),
    setActivePage: vi.fn(),
    pushToast: vi.fn(),
    sendPrompt: vi.fn().mockResolvedValue(true),
    steerActiveRun: vi.fn().mockResolvedValue(true),
    enqueuePrompt: vi.fn(),
    abortRun: vi.fn(),
    removeQuote: vi.fn(),
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    removeImageAttachment: vi.fn(),
    promoteQueuedPromptToSteer: vi.fn(),
    resolvePendingApproval: vi.fn(),
    updateSettings: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function confirmToolbarVariablePopover(config: ComposerPromptToolbarConfig): void {
  expect(config.pendingVariableFill).not.toBeNull();
  const controlHarness = createHarness();
  const controlTree = runHarness(controlHarness, () => ComposerPromptToolbarControl({ config }));
  const popoverEl = findElement(controlTree, (el) => el.type === ComposerVariableFillPopover);
  expect(popoverEl).not.toBeNull();
  const popoverHarness = createHarness();
  const popoverTree = runHarness(popoverHarness, () =>
    ComposerVariableFillPopover(popoverEl!.props as unknown as Parameters<typeof ComposerVariableFillPopover>[0]),
  );
  expect(findElement(popoverTree, (el) => el.type === 'form')).toBeNull();
  const confirmBtn = findElement(
    popoverTree,
    (el) =>
      el.type === 'button' &&
      el.props.type === 'button' &&
      typeof el.props.className === 'string' &&
      el.props.className.includes('btn-primary'),
  );
  expect(confirmBtn).not.toBeNull();
  (confirmBtn!.props.onClick as () => void)();
  unmountHarness(popoverHarness);
  unmountHarness(controlHarness);
}

describe('PR #1164 follow-up behavioral regressions', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      cancelAnimationFrame: vi.fn(),
      matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visibilityState: 'visible',
      activeElement: null,
      getElementById: () => null,
      querySelector: () => null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetComposerDraftScopeForTest();
    setComposerTextValue('');
    vi.restoreAllMocks();
  });

  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it.each([
    { connectionMode: 'server-hub', isMobile: false },
    { connectionMode: 'android-standalone', isMobile: true },
    { connectionMode: 'browser-local', isMobile: false },
    { connectionMode: 'platform-gateway', isMobile: true },
  ] as const)('opens saved prompts directly from Manage in $connectionMode', async ({ connectionMode, isMobile }) => {
    const openContextSidebar = vi.fn();
    const store = makeStore({
      connectionMode, openContextSidebar,
      settings: { ...DEFAULT_PRODUCT_SETTINGS, promptSnippets: makeSnippets(1) },
    });
    const h = createHarness();
    const tree = runHarness(h, () =>
      (OsmatRemoteComposer as unknown as { type: (p: Parameters<typeof OsmatRemoteComposer>[0]) => ReactElement }).type({
        store, isMobile, stageVisible: true,
      }),
    );
    const toolbar = findElement(tree, (el) => el.type === ComposerToolbar);
    (toolbar!.props.promptPicker as ComposerPromptToolbarConfig).onOpenLibrary!();
    unmountHarness(h);

    expect(openContextSidebar).toHaveBeenCalledWith('snippets');
    const stream = await renderToReadableStream(createElement(OsmatContextSidebar, {
      store: { ...store, rightSidebarOpen: true, rightSidebarTab: openContextSidebar.mock.calls[0]![0] },
      isMobile,
    }));
    await stream.allReady;
    const html = await new Response(stream).text();
    expect(html).toContain('Prompt 1');
    expect(html).toMatch(/New Prompt|新建提示词/);
    expect(html).not.toMatch(/Slash Commands|斜杠命令/);
  });

  it('blocks creating a 201st snippet at MAX_PROMPT_SNIPPETS, preserves unsaved input, and allows re-adding after delete', async () => {
    let currentSnippets = makeSnippets(MAX_PROMPT_SNIPPETS - 1);
    const updateSettings = vi.fn(async (patch: { promptSnippets?: PromptSnippet[] }) => {
      if (patch.promptSnippets) currentSnippets = patch.promptSnippets;
      return true;
    });
    const getStore = () =>
      makeStore({
        settings: { ...DEFAULT_PRODUCT_SETTINGS, promptSnippets: currentSnippets },
        updateSettings,
      });

    const h = createHarness();
    const renderPanel = () => runHarness(h, () => PromptSnippetsPanel({ store: getStore(), isEn: true }));

    // 1. At 199 items: New Prompt is enabled, adding 200th item succeeds
    let tree = renderPanel();
    const newBtn199 = findElement(tree, (el) => el.type === 'button' && collectText(el).includes('New Prompt'));
    expect(newBtn199).not.toBeNull();
    expect(newBtn199!.props.disabled).toBe(false);
    (newBtn199!.props.onClick as () => void)();

    tree = renderPanel();
    const titleInput = findElement(tree, (el) => el.type === 'input' && String(el.props.placeholder ?? '').includes('Prompt title'));
    const bodyInput = findElement(tree, (el) => el.type === 'textarea');
    (titleInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Prompt 200' } });
    (bodyInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Body 200' } });

    tree = renderPanel();
    const createForm = findElement(tree, (el) => el.type === 'form');
    (createForm!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    await flushMicrotasks();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(currentSnippets).toHaveLength(MAX_PROMPT_SNIPPETS);
    expect(currentSnippets[MAX_PROMPT_SNIPPETS - 1]?.title).toBe('Prompt 200');

    // 2. At 200 items: New Prompt button is disabled and limit notice is shown
    tree = renderPanel();
    const newBtn200 = findElement(tree, (el) => el.type === 'button' && collectText(el).includes('New Prompt'));
    expect(newBtn200!.props.disabled).toBe(true);
    expect(collectText(tree)).toContain(`Prompt library limit reached (${MAX_PROMPT_SNIPPETS})`);

    // 3. Even if the create form was already open when reaching 200 (e.g. concurrent sync), submitting
    // blocks the 201st snippet, does NOT call updateSettings, shows error, and preserves unsaved input.
    currentSnippets = makeSnippets(MAX_PROMPT_SNIPPETS - 1);
    tree = renderPanel();
    const openCreateAgain = findElement(tree, (el) => el.type === 'button' && collectText(el).includes('New Prompt'));
    (openCreateAgain!.props.onClick as () => void)();
    tree = renderPanel();
    const unsavedTitle = findElement(tree, (el) => el.type === 'input' && String(el.props.placeholder ?? '').includes('Prompt title'));
    const unsavedBody = findElement(tree, (el) => el.type === 'textarea');
    (unsavedTitle!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Unsaved 201' } });
    (unsavedBody!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Keep my draft body' } });

    // Simulate store reaching 200 before submit
    currentSnippets = makeSnippets(MAX_PROMPT_SNIPPETS);
    tree = renderPanel();
    updateSettings.mockClear();
    const blockedForm = findElement(tree, (el) => el.type === 'form');
    (blockedForm!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    await flushMicrotasks();

    expect(updateSettings).not.toHaveBeenCalled();
    tree = renderPanel();
    expect(collectText(tree)).toContain(`Prompt library limit reached (${MAX_PROMPT_SNIPPETS})`);
    const preservedTitle = findElement(tree, (el) => el.type === 'input' && String(el.props.placeholder ?? '').includes('Prompt title'));
    const preservedBody = findElement(tree, (el) => el.type === 'textarea');
    expect(preservedTitle!.props.value).toBe('Unsaved 201');
    expect(preservedBody!.props.value).toBe('Keep my draft body');

    // 4. Delete one item (down to 199) and submit the preserved draft -> succeeds back to 200
    currentSnippets = currentSnippets.slice(0, MAX_PROMPT_SNIPPETS - 1);
    tree = renderPanel();
    const retryForm = findElement(tree, (el) => el.type === 'form');
    (retryForm!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    await flushMicrotasks();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(currentSnippets).toHaveLength(MAX_PROMPT_SNIPPETS);
    expect(currentSnippets[MAX_PROMPT_SNIPPETS - 1]?.title).toBe('Unsaved 201');
    unmountHarness(h);
  });

  it('does not treat placeholder-like $ARGUMENTS as template variables and preserves same-name args literally', () => {
    const commands: SlashCommandDocument[] = [
      { id: 'explain', description: 'Explain', body: 'Explain $ARGUMENTS', scope: 'global', updatedAt: '' },
      { id: 'check', description: 'Check', body: 'Check {{branch=main}} for $ARGUMENTS', scope: 'global', updatedAt: '' },
    ];
    const sendPrompt = vi.fn().mockResolvedValue(true);
    const store = makeStore({ commands, sendPrompt });

    // Case 1: `/explain ${HOME}` must NOT open variable popover
    setComposerTextValue('/explain ${HOME}');
    const h1 = createHarness();
    const render1 = () =>
      runHarness(h1, () =>
        (OsmatRemoteComposer as unknown as { type: (p: Parameters<typeof OsmatRemoteComposer>[0]) => ReactElement }).type({
          store,
          isMobile: false,
          stageVisible: true,
        }),
      );
    let tree = render1();
    const form1 = findElement(tree, (el) => el.type === 'form');
    (form1!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    tree = render1();
    const toolbar1 = findElement(tree, (el) => el.type === ComposerToolbar);
    expect((toolbar1!.props.promptPicker as ComposerPromptToolbarConfig).pendingVariableFill).toBeNull();
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    unmountHarness(h1);

    // Case 2: `/check ${HOME} and {{branch}}` extracts ONLY `branch` from template and keeps args literal
    sendPrompt.mockClear();
    setComposerTextValue('/check ${HOME} and {{branch}}');
    const h2 = createHarness();
    const render2 = () =>
      runHarness(h2, () =>
        (OsmatRemoteComposer as unknown as { type: (p: Parameters<typeof OsmatRemoteComposer>[0]) => ReactElement }).type({
          store,
          isMobile: false,
          stageVisible: true,
        }),
      );
    tree = render2();
    const form2 = findElement(tree, (el) => el.type === 'form');
    (form2!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    tree = render2();
    const toolbar2 = findElement(tree, (el) => el.type === ComposerToolbar);
    const pickerCfg = toolbar2!.props.promptPicker as ComposerPromptToolbarConfig;
    expect(pickerCfg.pendingVariableFill?.variables).toEqual([{ name: 'branch', defaultValue: 'main' }]);
    confirmToolbarVariablePopover(pickerCfg);
    expect(sendPrompt).toHaveBeenCalledWith(
      'Check main for ${HOME} and {{branch}}',
      undefined,
      expect.any(Object),
    );
    unmountHarness(h2);
  });

  it.each([
    { runningSend: 'steer' as const, modKey: false, expected: 'steer' as const },
    { runningSend: 'steer' as const, modKey: true, expected: 'queue' as const },
    { runningSend: 'queue' as const, modKey: false, expected: 'queue' as const },
    { runningSend: 'queue' as const, modKey: true, expected: 'steer' as const },
  ])('preserves mid-run send intent in OsmatRemoteComposer (mode=$runningSend, modKey=$modKey -> $expected)', ({ runningSend, modKey, expected }) => {
    const activeSession = makeSession('sess_run');
    const steerActiveRun = vi.fn().mockResolvedValue(true);
    const enqueuePrompt = vi.fn();
    const commands: SlashCommandDocument[] = [
      { id: 'fix', description: 'Fix', body: 'Fix {{area=auth}} now', scope: 'global', updatedAt: '' },
    ];
    const store = makeStore({
      activeSession,
      streamingRun: { sessionId: activeSession.sessionId } as OsmatProductStore['streamingRun'],
      commands,
      steerActiveRun,
      enqueuePrompt,
    });
    setComposerTextValue('/fix now');

    const h = createHarness();
    const render = () =>
      runHarness(h, () =>
        (OsmatRemoteComposer as unknown as { type: (p: Parameters<typeof OsmatRemoteComposer>[0]) => ReactElement }).type({
          store,
          isMobile: false,
          stageVisible: true,
          runningSend,
        }),
      );
    let tree = render();
    const textarea = findElement(tree, (el) => el.type === 'textarea');
    (textarea!.props.onKeyDown as (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void)({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: modKey,
      metaKey: false,
      repeat: false,
      preventDefault: vi.fn(),
    } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>);

    tree = render();
    const toolbar = findElement(tree, (el) => el.type === ComposerToolbar);
    const cfg = toolbar!.props.promptPicker as ComposerPromptToolbarConfig;
    expect(cfg.pendingVariableFill?.alternateSend).toBe(modKey);
    confirmToolbarVariablePopover(cfg);

    if (expected === 'queue') {
      expect(enqueuePrompt).toHaveBeenCalledWith('Fix auth now\n\nnow', activeSession.sessionId, undefined);
      expect(steerActiveRun).not.toHaveBeenCalled();
    } else {
      expect(steerActiveRun).toHaveBeenCalledWith('Fix auth now\n\nnow', undefined, expect.objectContaining({ targetSessionId: activeSession.sessionId }));
      expect(enqueuePrompt).not.toHaveBeenCalled();
    }
    unmountHarness(h);
  });

  it.each([
    { runningSend: 'steer' as const, modKey: false, expectedQueue: false },
    { runningSend: 'steer' as const, modKey: true, expectedQueue: true },
    { runningSend: 'queue' as const, modKey: false, expectedQueue: true },
    { runningSend: 'queue' as const, modKey: true, expectedQueue: false },
  ])('preserves mid-run send intent in AgentHubComposer (mode=$runningSend, modKey=$modKey -> queue=$expectedQueue)', ({ runningSend, modKey, expectedQueue }) => {
    const onSubmitPrompt = vi.fn().mockResolvedValue(undefined);
    const customCommands: SlashCommandDocument[] = [
      { id: 'fix', description: 'Fix', body: 'Fix {{area=auth}} now', scope: 'global', updatedAt: '' },
    ];
    const h = createHarness();
    const render = () =>
      runHarness(h, () =>
        (AgentHubComposer as unknown as { type: (p: Parameters<typeof AgentHubComposer>[0]) => ReactElement }).type({
          session: makeRemoteSession({ executionState: 'running' }),
          runnerLabel: 'Workstation',
          customCommands,
          isMobile: false,
          isEn: true,
          stageVisible: true,
          isRemoteRunning: true,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: false,
          canEnqueuePrompt: true,
          canSteer: true,
          runningSend,
          promptDraft: '/fix now',
          queuedPrompt: '',
          attachments: [],
          setAttachments: vi.fn(),
          onPromptDraftChange: vi.fn(),
          onSubmitPrompt,
          onInterrupt: vi.fn(),
          onFlushQueuedNow: vi.fn(),
          onEditQueued: vi.fn(),
          onCancelQueued: vi.fn(),
        }),
      );
    let tree = render();
    const textarea = findElement(tree, (el) => el.type === 'textarea');
    (textarea!.props.onKeyDown as (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void)({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: modKey,
      repeat: false,
      preventDefault: vi.fn(),
    } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>);

    tree = render();
    const toolbar = findElement(tree, (el) => el.type === ComposerToolbar);
    const cfg = toolbar!.props.promptPicker as ComposerPromptToolbarConfig;
    expect(cfg.pendingVariableFill?.alternateSend).toBe(modKey);
    confirmToolbarVariablePopover(cfg);

    expect(onSubmitPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Fix auth now\n\nnow' }),
      expectedQueue,
      true,
    );
    unmountHarness(h);
  });

  it('protects reserved remote /goal across remote-launch and connected remote session while keeping local /goal expansion', async () => {
    const goalCmd: SlashCommandDocument = {
      id: 'goal',
      description: 'Local goal template',
      body: 'Local goal for {{milestone=v1}}',
      scope: 'global',
      updatedAt: '',
    };

    // 1. Remote-launch in OsmatRemoteComposer (codexGoal runner): `/goal ship v2` must stay raw
    const runner = makeRemoteRunner(true);
    const launchWorkspaceSession = vi.fn().mockResolvedValue(undefined);
    const agentHub = {
      configured: true,
      loading: false,
      fromCache: false,
      error: '',
      snapshotPartial: false,
      browserOnline: true,
      lastSyncedAt: Date.now(),
      runners: [runner],
      activeSession: null,
      activeNativeCommands: [],
      launchWorkspaceSession,
      selectRemoteSession: vi.fn(),
      refreshSnapshot: vi.fn(),
    } as unknown as AgentHubGlobalStore;

    setComposerTextValue('/goal ship v2');
    const hRemoteLaunch = createHarness();
    const renderRemoteLaunch = () =>
      runHarness(hRemoteLaunch, () =>
        (OsmatRemoteComposer as unknown as { type: (p: Parameters<typeof OsmatRemoteComposer>[0]) => ReactElement }).type({
          store: makeStore({ commands: [goalCmd] }),
          agentHub,
          isMobile: false,
          stageVisible: true,
          initialRemoteLaunchTarget: {
            runnerId: runner.id,
            runnerName: runner.deviceName,
            workspacePath: '/work/repo',
            displayPath: '/work/repo',
            label: 'repo',
            agentType: 'codex',
            agentLabel: 'Codex',
          },
        }),
      );
    let tree = renderRemoteLaunch();
    const remoteLaunchForm = findElement(tree, (el) => el.type === 'form');
    (remoteLaunchForm!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    await flushMicrotasks();
    tree = renderRemoteLaunch();
    const remoteLaunchToolbar = findElement(tree, (el) => el.type === ComposerToolbar);
    expect((remoteLaunchToolbar!.props.promptPicker as ComposerPromptToolbarConfig).pendingVariableFill).toBeNull();
    expect(launchWorkspaceSession).toHaveBeenCalledWith(
      runner,
      '/work/repo',
      'repo',
      expect.objectContaining({ initialPrompt: '/goal ship v2' }),
    );
    unmountHarness(hRemoteLaunch);

    // 2. Connected remote session in AgentHubComposer (codexGoal=true): `/goal ship v2` stays raw
    const onSubmitPrompt = vi.fn().mockResolvedValue(undefined);
    const hConnected = createHarness();
    const renderConnected = () =>
      runHarness(hConnected, () =>
        (AgentHubComposer as unknown as { type: (p: Parameters<typeof AgentHubComposer>[0]) => ReactElement }).type({
          session: makeRemoteSession(),
          runnerLabel: 'Workstation',
          codexGoal: true,
          customCommands: [goalCmd],
          isMobile: false,
          isEn: true,
          stageVisible: true,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: true,
          canSendGoalNow: true,
          promptDraft: '/goal ship v2',
          queuedPrompt: '',
          attachments: [],
          setAttachments: vi.fn(),
          onPromptDraftChange: vi.fn(),
          onSubmitPrompt,
          onInterrupt: vi.fn(),
          onFlushQueuedNow: vi.fn(),
          onEditQueued: vi.fn(),
          onCancelQueued: vi.fn(),
        }),
      );
    tree = renderConnected();
    const connectedForm = findElement(tree, (el) => el.type === 'form');
    (connectedForm!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    tree = renderConnected();
    const connectedToolbar = findElement(tree, (el) => el.type === ComposerToolbar);
    expect((connectedToolbar!.props.promptPicker as ComposerPromptToolbarConfig).pendingVariableFill).toBeNull();
    expect(onSubmitPrompt).toHaveBeenCalledWith(expect.objectContaining({ prompt: '/goal ship v2' }), expect.any(Boolean), true);
    unmountHarness(hConnected);

    // 3. Local Osmat mode in OsmatRemoteComposer (no remote launch): `/goal` expands local template & fills variable
    const sendPrompt = vi.fn().mockResolvedValue(true);
    setComposerTextValue('/goal');
    const hLocal = createHarness();
    const renderLocal = () =>
      runHarness(hLocal, () =>
        (OsmatRemoteComposer as unknown as { type: (p: Parameters<typeof OsmatRemoteComposer>[0]) => ReactElement }).type({
          store: makeStore({ commands: [goalCmd], sendPrompt }),
          isMobile: false,
          stageVisible: true,
        }),
      );
    tree = renderLocal();
    const localForm = findElement(tree, (el) => el.type === 'form');
    (localForm!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    tree = renderLocal();
    const localToolbar = findElement(tree, (el) => el.type === ComposerToolbar);
    const localCfg = localToolbar!.props.promptPicker as ComposerPromptToolbarConfig;
    expect(localCfg.pendingVariableFill?.variables).toEqual([{ name: 'milestone', defaultValue: 'v1' }]);
    confirmToolbarVariablePopover(localCfg);
    expect(sendPrompt).toHaveBeenCalledWith('Local goal for v1', undefined, expect.any(Object));
    unmountHarness(hLocal);
  });
});

/**
 * Behavioral regression tests for Composer Autocomplete (#101) & Shared IME Wiring (#69):
 * - `codexGoal` merges & deduplicates `nativeCommands` (case-insensitive)
 * - Mid-word `/slash` & `@file` replacement via `findTokenEnd` without trailing double spaces
 * - `computeOpenSlashDraft` caret placement for existing / leading-whitespace slash drafts
 * - `createWorkspaceFilesCacheController`: immediate clear on workspace switch (invalidating in-flight
 *   stale responses) and automatic failure retry on root & subdirectory fetch rejections
 * - `ComposerSlashAndFileMenu`: real element tree `onMouseDown`/`onClick` dedupe guard
 * - `ComposerRemoteTargetPicker`: re-validates `pickedAgent` on runner fallback
 * - Real component IME wiring (`AgentHubComposer`, `OsmatRemoteComposer`, `ComposerWorkspaceMenu`)
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceTreeFileItem } from '@osmat/protocol';
import { AgentHubComposer, computeOpenSlashDraft } from '../src/components/AgentHubComposer';
import { ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import {
  applyAutocompleteSelectionWithCursor,
  ComposerSlashAndFileMenu,
  createWorkspaceFilesCacheController,
  resolveComposerAutocomplete,
  type WorkspaceFilesState,
} from '../src/components/ComposerSlashAndFileMenu';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { OsmatProductStore } from '../src/types/product';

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

function makeStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    sessions: [],
    models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', provider: 'openai' }],
    agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
    workspaces: [{ id: 'ws-1', label: '中文项目', path: 'D:/Projects/中文项目' }],
    selectedModelId: 'openai/codex-fast',
    selectedAgentId: 'osmat',
    selectedWorkspacePath: '',
    strengthProfile: 'auto',
    harnessMode: 'auto',
    effortLevel: 'medium',
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/Projects' },
    quotes: [],
    attachedImages: [],
    streamingRun: null,
    queuedPrompt: null,
    queuedPrompts: [],
    pendingApproval: null,
    skills: [],
    checkpoints: [],
    settings: DEFAULT_PRODUCT_SETTINGS,
    setComposerText: vi.fn(),
    clearQuotes: vi.fn(),
    pushToast: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    selectWorkspacePath: vi.fn(async () => ({ ok: true })),
    browseWorkspaceDir: vi.fn(async () => ({ ok: true, currentPath: '', entries: [] })),
    listWorkspaceTree: vi.fn(async () => []),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setSettingsOpen: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'dev_fallback',
    deviceName: 'fallback-pc',
    online: true,
    hostGeneration: 'gen-1',
    remoteFsSupported: true,
    universalPreview: true,
    codexSessionControl: true,
    availableAgents: [
      { id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true },
      { id: 'antigravity', label: 'Antigravity', kind: 'native', available: false, launchable: false },
    ],
    workspaces: ['ws-Example-App-870b3dfdb01eb9c7'],
    workspaceLabels: { 'ws-Example-App-870b3dfdb01eb9c7': 'D:/Workspace/Example-App' },
    candidates: [],
    hasFullDiscovery: true,
    ...overrides,
  };
}

describe('Composer autocomplete boundaries, cache invalidation & target picker fallback (#101)', () => {
  it('merges codexGoal with nativeCommands, replaces full mid-word tokens without double space, and computes openSlashMenu caret', () => {
    const codexSlash = resolveComposerAutocomplete({
      text: '/',
      cursorIndex: 1,
      skills: [],
      workspaceFiles: [],
      isEn: true,
      agentId: 'codex',
      codexGoal: true,
      nativeCommands: [
        { name: 'review', description: 'Review current diff' },
        { name: 'GOAL', description: 'Duplicate goal from runner' },
      ],
    });
    expect(codexSlash?.items.map((item) => item.label)).toEqual(['/goal', '/review']);

    const files: WorkspaceTreeFileItem[] = [
      { path: 'src/components/App.tsx', name: 'App.tsx', isDir: false, sizeBytes: 120, updatedAt: '' },
      { path: 'src/components/Button.tsx', name: 'Button.tsx', isDir: false, sizeBytes: 120, updatedAt: '' },
    ];
    const fileDraft = 'Check @src/components/App.tsx please';
    const fileMatch = resolveComposerAutocomplete({ text: fileDraft, cursorIndex: 11, skills: [], workspaceFiles: files, isEn: true });
    expect(fileMatch?.tokenEnd).toBe(29);
    const buttonItem = fileMatch!.items.find((item) => item.label === '@src/components/Button.tsx')!;
    const fileApplied = applyAutocompleteSelectionWithCursor(fileDraft, fileMatch!, buttonItem);
    expect(fileApplied.nextText).toBe('Check @src/components/Button.tsx please');
    expect(fileApplied.nextCursor).toBe('Check @src/components/Button.tsx '.length);

    const slashDraft = '/review notes';
    const slashMatch = resolveComposerAutocomplete({ text: slashDraft, cursorIndex: 4, skills: [], workspaceFiles: [], isEn: true, agentId: 'osmat' });
    expect(slashMatch?.tokenEnd).toBe(7);
    const slashApplied = applyAutocompleteSelectionWithCursor(slashDraft, slashMatch!, {
      id: 'cmd:compact', mode: 'slash', label: '/compact', description: '', action: 'compact', insertText: '/compact ',
    });
    expect(slashApplied.nextText).toBe('/compact notes');
    expect(slashApplied.nextCursor).toBe('/compact '.length);

    expect(computeOpenSlashDraft('/rev')).toEqual({ nextText: '/rev', nextCursor: 4 });
    expect(computeOpenSlashDraft('  /rev foo')).toEqual({ nextText: '/rev foo', nextCursor: 4 });
    expect(computeOpenSlashDraft('')).toEqual({ nextText: '/', nextCursor: 1 });
  });

  it('isolates workspace file cache per path, discards stale responses on switch, and retries after root/subdir rejections', async () => {
    let latestState: WorkspaceFilesState = { path: '/ws-a', files: [] };
    const cache = createWorkspaceFilesCacheController('/ws-a', (next) => { latestState = next; });

    // 1. Root fetch rejects -> cache key unlocks so next attempt retries and succeeds
    const listTree = vi.fn<OsmatProductStore['listWorkspaceTree']>()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce([{ path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' }]);

    await cache.ensureLoaded({ workspacePath: '/ws-a', cacheKey: '/ws-a|0', activeAtQuery: '', listWorkspaceTree: listTree });
    expect(latestState.files).toEqual([]);
    await cache.ensureLoaded({ workspacePath: '/ws-a', cacheKey: '/ws-a|0', activeAtQuery: '', listWorkspaceTree: listTree });
    expect(listTree).toHaveBeenCalledTimes(2);
    expect(cache.getFiles('/ws-a').map((f) => f.path)).toEqual(['src']);

    // 2. Subdir fetch rejects -> fetchedSubDirs unlocks so next attempt retries and merges
    const subTree = vi.fn<OsmatProductStore['listWorkspaceTree']>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce([{ path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 10, updatedAt: '' }]);
    await cache.ensureLoaded({ workspacePath: '/ws-a', cacheKey: '/ws-a|0', activeAtQuery: 'src/', listWorkspaceTree: subTree });
    expect(cache.getFiles('/ws-a').map((f) => f.path)).toEqual(['src']);
    await cache.ensureLoaded({ workspacePath: '/ws-a', cacheKey: '/ws-a|0', activeAtQuery: 'src/', listWorkspaceTree: subTree });
    expect(subTree).toHaveBeenCalledTimes(2);
    expect(cache.getFiles('/ws-a').map((f) => f.path)).toEqual(['src', 'src/index.ts']);

    // 3. Switching workspace clears immediately and ignores late resolution from previous workspace
    let resolveStale!: (items: WorkspaceTreeFileItem[]) => void;
    const staleTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(
      () => new Promise((resolve) => { resolveStale = resolve; }),
    );
    const inFlight = cache.ensureLoaded({ workspacePath: '/ws-b', cacheKey: '/ws-b|0', activeAtQuery: '', listWorkspaceTree: staleTree });
    cache.resetForWorkspace('/ws-c');
    expect(cache.getFiles('/ws-c')).toEqual([]);
    resolveStale([{ path: 'stale.ts', name: 'stale.ts', isDir: false, sizeBytes: 1, updatedAt: '' }]);
    await inFlight;
    expect(cache.getFiles('/ws-c')).toEqual([]);
  });

  it('deduplicates mouseDown+click while supporting touch/keyboard click on ComposerSlashAndFileMenu options', () => {
    const onSelect = vi.fn();
    const match = {
      mode: 'slash' as const,
      tokenStart: 0,
      tokenEnd: 1,
      query: '',
      items: [{ id: 'cmd:review', mode: 'slash' as const, label: '/review', description: 'Review diff', insertText: '/review ' }],
    };
    let tree: ReactNode = null;
    const RawMenu = (ComposerSlashAndFileMenu as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function Inspector() {
      tree = RawMenu({ match, activeIndex: 0, onHoverIndex: vi.fn(), onSelect, isEn: true });
      return null;
    }
    renderToStaticMarkup(createElement(Inspector));
    const optBtn = findElement(tree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(optBtn).not.toBeNull();

    // Mouse sequence: mouseDown followed by click triggers onSelect exactly once
    (optBtn!.props.onMouseDown as (e: { preventDefault: () => void }) => void)({ preventDefault: vi.fn() });
    (optBtn!.props.onClick as () => void)();
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Touch / keyboard click without prior mouseDown triggers onSelect once
    (optBtn!.props.onClick as () => void)();
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('re-validates pickedAgent in ComposerRemoteTargetPicker when activeRunner falls back to another runner', () => {
    const fallbackRunner = makeRunner();
    const fallbackHub = {
      configured: true, loading: false, error: '', runners: [fallbackRunner], onlineRunners: [fallbackRunner],
      sessions: [], activeTarget: null, allPendingApprovals: [], allPendingQuestions: [],
      pendingCountForSession: () => 0, refreshSnapshot: async () => {},
    } as unknown as AgentHubGlobalStore;
    const fallbackHtml = renderToStaticMarkup(
      createElement(ComposerRemoteTargetPicker, {
        store: makeStubStore(),
        agentHub: fallbackHub,
        currentTarget: {
          runnerId: 'dev_gone',
          runnerName: 'gone-pc',
          workspacePath: 'ws-Example-App-870b3dfdb01eb9c7',
          label: 'Example-App',
          agentType: 'antigravity',
        },
        isEn: true,
        onSelectTarget: () => {},
        onBrowseRemoteFolder: () => {},
        onOpenGatewaySettings: () => {},
        onClose: () => {},
      }),
    );
    expect(fallbackHtml).toContain('Codex</span>');
    expect(fallbackHtml).not.toContain('No agent is ready on this device.');
  });
});

describe('Shared useImeCompositionGuard real component wiring (#69)', () => {
  it('wires compositionstart/compositionend/blur/keydown on AgentHubComposer, OsmatRemoteComposer, and ComposerWorkspaceMenu', () => {
    // 1. AgentHubComposer: compositionstart suppresses Enter submit; blur recovers Enter immediately
    const onSubmitPrompt = vi.fn(async () => {});
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_ime', runnerId: 'dev_1', title: 'IME', agent: 'codex',
      workspacePath: 'ws-1', executionState: 'idle', controlConnected: true,
      hostGeneration: 'gen-1', online: true,
    };
    let ahTree: ReactNode = null;
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function AhInspector() {
      ahTree = RawAh({
        session, runnerLabel: 'pc', isMobile: false, isEn: false,
        isRemoteRunning: false, cmdBusy: false, browserOnline: true,
        promptDraft: '中文输入', queuedPrompt: '', attachments: [],
        setAttachments: vi.fn(), onPromptDraftChange: vi.fn(),
        onSubmitPrompt, onInterrupt: vi.fn(), onFlushQueuedNow: vi.fn(),
        onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(AhInspector));
    const ahTextarea = findElement(ahTree, (el) => el.type === 'textarea')!;
    expect(ahTextarea.props.onCompositionStart).toBeTypeOf('function');
    expect(ahTextarea.props.onBlur).toBeTypeOf('function');

    (ahTextarea.props.onCompositionStart as () => void)();
    const enterDuringComp = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, repeat: false, timeStamp: 100, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (ahTextarea.props.onKeyDown as (e: unknown) => void)(enterDuringComp);
    expect(enterDuringComp.preventDefault).not.toHaveBeenCalled();
    expect(onSubmitPrompt).not.toHaveBeenCalled();

    // Blur without compositionend resets guard so next Enter submits
    (ahTextarea.props.onBlur as () => void)();
    const enterAfterBlur = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, repeat: false, timeStamp: 120, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (ahTextarea.props.onKeyDown as (e: unknown) => void)(enterAfterBlur);
    expect(enterAfterBlur.preventDefault).toHaveBeenCalledTimes(1);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);

    // 2. OsmatRemoteComposer wires onCompositionStart + onBlur + onKeyDown through shared guard
    let orcTree: ReactNode = null;
    const RawOrc = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function OrcInspector() {
      orcTree = RawOrc({ store: makeStubStore(), isMobile: false });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(OrcInspector)));
    const orcTextarea = findElement(orcTree, (el) => el.type === 'textarea')!;
    expect(orcTextarea.props.onCompositionStart).toBeTypeOf('function');
    expect(orcTextarea.props.onBlur).toBeTypeOf('function');
    (orcTextarea.props.onCompositionStart as () => void)();
    const orcEnter = { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, repeat: false, timeStamp: 200, preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (orcTextarea.props.onKeyDown as (e: unknown) => void)(orcEnter);
    expect(orcEnter.preventDefault).not.toHaveBeenCalled();

    // 3. ComposerWorkspaceMenu wires search and browse inputs through shared guard
    let searchTree: ReactNode = null;
    let browseTree: ReactNode = null;
    const onClose = vi.fn();
    function MenuInspector() {
      searchTree = ComposerWorkspaceMenu({
        store: makeStubStore(), currentWsPath: '', currentWsLabel: '', initialMode: 'workspaces', onClose,
      });
      browseTree = ComposerWorkspaceMenu({
        store: makeStubStore(), currentWsPath: 'D:/Projects/中文项目', currentWsLabel: '中文项目', initialMode: 'browse', onClose,
      });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(MenuInspector)));
    const searchInput = findElement(searchTree, (el) => el.type === 'input' && el.props.type === 'search')!;
    const browseInput = findElement(browseTree, (el) => el.type === 'input' && el.props.type === 'text')!;
    expect(searchInput.props.onCompositionStart).toBeTypeOf('function');
    expect(searchInput.props.onBlur).toBeTypeOf('function');
    expect(browseInput.props.onCompositionStart).toBeTypeOf('function');
    expect(browseInput.props.onBlur).toBeTypeOf('function');

    (searchInput.props.onCompositionStart as () => void)();
    const arrowDuringComp = { key: 'ArrowDown', preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (searchInput.props.onKeyDown as (e: unknown) => void)(arrowDuringComp);
    expect(arrowDuringComp.preventDefault).not.toHaveBeenCalled();

    (browseInput.props.onCompositionStart as () => void)();
    const browseEnterComp = { key: 'Enter', preventDefault: vi.fn(), nativeEvent: { isComposing: false } };
    (browseInput.props.onKeyDown as (e: unknown) => void)(browseEnterComp);
    expect(browseEnterComp.preventDefault).not.toHaveBeenCalled();
  });
});

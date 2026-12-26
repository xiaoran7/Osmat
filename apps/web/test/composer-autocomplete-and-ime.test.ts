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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTreeFileItem } from '@osmat/protocol';

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (children: unknown) => children };
});

import { AgentHubComposer, computeOpenSlashDraft } from '../src/components/AgentHubComposer';
import { AgentHubComposerPopover } from '../src/components/ComposerRemoteControls';
import { ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import {
  applyAutocompleteSelectionWithCursor,
  ComposerSlashAndFileMenu,
  createWorkspaceFilesCacheController,
  extractActiveAtToken,
  hasAvailableSlashCommands,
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

afterEach(() => {
  vi.unstubAllGlobals();
});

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
    expect(computeOpenSlashDraft('   ')).toEqual({ nextText: '/', nextCursor: 1 });
  });

  it('preserves multi-word and single-word non-slash drafts when opening slash menu and selecting a command', () => {
    const multiDraft = computeOpenSlashDraft('fix the login bug');
    expect(multiDraft).toEqual({ nextText: '/ fix the login bug', nextCursor: 1 });
    const multiMatch = resolveComposerAutocomplete({
      text: multiDraft.nextText,
      cursorIndex: multiDraft.nextCursor,
      skills: [],
      workspaceFiles: [],
      isEn: true,
      agentId: 'codex',
      codexGoal: true,
      disableFileMention: true,
    });
    expect(multiMatch?.items[0]?.label).toBe('/goal');
    const multiApplied = applyAutocompleteSelectionWithCursor(multiDraft.nextText, multiMatch!, multiMatch!.items[0]!);
    expect(multiApplied).toEqual({ nextText: '/goal fix the login bug', nextCursor: '/goal '.length });

    const indentedDraft = computeOpenSlashDraft('  fix the login bug');
    expect(indentedDraft).toEqual({ nextText: '/ fix the login bug', nextCursor: 1 });

    const singleDraft = computeOpenSlashDraft('hello');
    expect(singleDraft).toEqual({ nextText: '/ hello', nextCursor: 1 });
    const singleMatch = resolveComposerAutocomplete({
      text: singleDraft.nextText,
      cursorIndex: singleDraft.nextCursor,
      skills: [],
      workspaceFiles: [],
      isEn: true,
      agentId: 'codex',
      codexGoal: true,
      disableFileMention: true,
    });
    const singleApplied = applyAutocompleteSelectionWithCursor(singleDraft.nextText, singleMatch!, singleMatch!.items[0]!);
    expect(singleApplied).toEqual({ nextText: '/goal hello', nextCursor: '/goal '.length });
  });

  it('excludes exact @dir/ self-entry on trailing-slash queries while ranking child files and deeper subdirectories', () => {
    const files: WorkspaceTreeFileItem[] = [
      { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'src/components', name: 'components', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 100, updatedAt: '' },
      { path: 'src/components/App.tsx', name: 'App.tsx', isDir: false, sizeBytes: 200, updatedAt: '' },
      { path: 'README.md', name: 'README.md', isDir: false, sizeBytes: 50, updatedAt: '' },
    ];

    // Without trailing slash, `@src` still offers the `src/` directory for drilling in
    const dirMatch = resolveComposerAutocomplete({
      text: 'Inspect @src',
      cursorIndex: 12,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(dirMatch?.items.some((item) => item.id === 'dir:src')).toBe(true);

    // With trailing slash, `@src/` skips `dir:src` and ranks child entries at the top (no self-loop)
    const drillMatch = resolveComposerAutocomplete({
      text: 'Inspect @src/',
      cursorIndex: 13,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(drillMatch).not.toBeNull();
    expect(drillMatch!.items.some((item) => item.id === 'dir:src')).toBe(false);
    expect(drillMatch!.items[0]?.id).toBe('file:src/index.ts');
    expect(drillMatch!.items.some((item) => item.id === 'dir:src/components')).toBe(true);

    // Case-insensitive trailing-slash query also excludes `dir:src`
    const upperDrillMatch = resolveComposerAutocomplete({
      text: 'Inspect @SRC/',
      cursorIndex: 13,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(upperDrillMatch?.items.some((item) => item.id === 'dir:src')).toBe(false);
  });

  it('supports quoted tokens for spaced directory drill-down, nested spaced paths, mid-token replacement, closed-quote dismissal, and lazy subdir loading', async () => {
    const files: WorkspaceTreeFileItem[] = [
      { path: 'My Docs', name: 'My Docs', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'My Docs/Sub Folder', name: 'Sub Folder', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'My Docs/spec v1.md', name: 'spec v1.md', isDir: false, sizeBytes: 120, updatedAt: '' },
      { path: 'My Docs/Sub Folder/final notes.md', name: 'final notes.md', isDir: false, sizeBytes: 80, updatedAt: '' },
      { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 60, updatedAt: '' },
    ];

    // 1. Spaced directory drill-down: selecting `My Docs` inserts open quoted `@"My Docs/` and keeps menu open
    const initialMatch = resolveComposerAutocomplete({
      text: 'Inspect @My',
      cursorIndex: 11,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    const myDocsItem = initialMatch?.items.find((item) => item.id === 'dir:My Docs');
    expect(myDocsItem?.insertText).toBe('@"My Docs/');
    const afterDir = applyAutocompleteSelectionWithCursor('Inspect @My', initialMatch!, myDocsItem!);
    expect(afterDir).toEqual({ nextText: 'Inspect @"My Docs/', nextCursor: 'Inspect @"My Docs/'.length });

    const drillMatch = resolveComposerAutocomplete({
      text: afterDir.nextText,
      cursorIndex: afterDir.nextCursor,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(drillMatch).not.toBeNull();
    expect(drillMatch!.query).toBe('My Docs/');
    expect(drillMatch!.items.some((item) => item.id === 'dir:My Docs')).toBe(false);
    expect(drillMatch!.items.some((item) => item.id === 'file:My Docs/spec v1.md')).toBe(true);
    expect(drillMatch!.items.some((item) => item.id === 'dir:My Docs/Sub Folder')).toBe(true);

    // 2. Nested spaced paths drill-down and file completion closes quote with trailing space
    const subDirItem = drillMatch!.items.find((item) => item.id === 'dir:My Docs/Sub Folder')!;
    expect(subDirItem.insertText).toBe('@"My Docs/Sub Folder/');
    const afterSubDir = applyAutocompleteSelectionWithCursor(afterDir.nextText, drillMatch!, subDirItem);
    expect(afterSubDir).toEqual({
      nextText: 'Inspect @"My Docs/Sub Folder/',
      nextCursor: 'Inspect @"My Docs/Sub Folder/'.length,
    });

    const nestedMatch = resolveComposerAutocomplete({
      text: afterSubDir.nextText,
      cursorIndex: afterSubDir.nextCursor,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(nestedMatch?.query).toBe('My Docs/Sub Folder/');
    const nestedFile = nestedMatch!.items.find((item) => item.id === 'file:My Docs/Sub Folder/final notes.md')!;
    expect(nestedFile.insertText).toBe('@"My Docs/Sub Folder/final notes.md" ');
    const afterFile = applyAutocompleteSelectionWithCursor(afterSubDir.nextText, nestedMatch!, nestedFile);
    expect(afterFile).toEqual({
      nextText: 'Inspect @"My Docs/Sub Folder/final notes.md" ',
      nextCursor: 'Inspect @"My Docs/Sub Folder/final notes.md" '.length,
    });

    // 3. Closed-quote dismissal & single-line boundary
    expect(extractActiveAtToken('Inspect @"My Docs/spec v1.md"')).toBeNull();
    expect(extractActiveAtToken('Inspect @"src/index.ts"')).toBeNull();
    expect(extractActiveAtToken('Inspect @"My Docs\nnext line')).toBeNull();
    expect(resolveComposerAutocomplete({
      text: 'Inspect @"My Docs/spec v1.md"',
      cursorIndex: 'Inspect @"My Docs/spec v1.md"'.length,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    })).toBeNull();

    // 4. Quoted mid-token replacement replaces through closing quote without double space & stops at newline
    const midDraft = 'Check @"My Docs/old file.md" please';
    const midMatch = resolveComposerAutocomplete({
      text: midDraft,
      cursorIndex: 'Check @"My Docs/'.length,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(midMatch?.tokenStart).toBe(6);
    expect(midMatch?.tokenEnd).toBe('Check @"My Docs/old file.md"'.length);
    const specItem = midMatch!.items.find((item) => item.id === 'file:My Docs/spec v1.md')!;
    const midApplied = applyAutocompleteSelectionWithCursor(midDraft, midMatch!, specItem);
    expect(midApplied).toEqual({
      nextText: 'Check @"My Docs/spec v1.md" please',
      nextCursor: 'Check @"My Docs/spec v1.md" '.length,
    });

    const multilineDraft = 'Check @"My Docs/old\nsecond line';
    const multilineMatch = resolveComposerAutocomplete({
      text: multilineDraft,
      cursorIndex: 'Check @"My Docs/'.length,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(multilineMatch?.tokenEnd).toBe('Check @"My Docs/old'.length);
    const multilineApplied = applyAutocompleteSelectionWithCursor(multilineDraft, multilineMatch!, specItem);
    expect(multilineApplied.nextText).toBe('Check @"My Docs/spec v1.md" \nsecond line');

    // 5. Unquoted non-spaced paths remain unquoted; explicitly quoted non-spaced token stays quoted
    const unquotedNonSpaced = resolveComposerAutocomplete({
      text: 'Check @sr',
      cursorIndex: 9,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(unquotedNonSpaced?.items.find((item) => item.id === 'dir:src')?.insertText).toBe('@src/');
    expect(unquotedNonSpaced?.items.find((item) => item.id === 'file:src/index.ts')?.insertText).toBe('@src/index.ts ');

    const quotedNonSpaced = resolveComposerAutocomplete({
      text: 'Check @"src/',
      cursorIndex: 12,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(quotedNonSpaced?.items.find((item) => item.id === 'file:src/index.ts')?.insertText).toBe('@"src/index.ts" ');

    // 6. Lazy subdirectory loading receives clean unquoted spaced subDir paths
    let latestState: WorkspaceFilesState = { path: '/ws', files: [] };
    const cache = createWorkspaceFilesCacheController('/ws', (next) => { latestState = next; });
    const listWorkspaceTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(async (subPath) => {
      if (!subPath) return [{ path: 'My Docs', name: 'My Docs', isDir: true, sizeBytes: 0, updatedAt: '' }];
      if (subPath === 'My Docs') {
        return [
          { path: 'My Docs/Sub Folder', name: 'Sub Folder', isDir: true, sizeBytes: 0, updatedAt: '' },
          { path: 'My Docs/spec v1.md', name: 'spec v1.md', isDir: false, sizeBytes: 120, updatedAt: '' },
        ];
      }
      if (subPath === 'My Docs/Sub Folder') {
        return [{ path: 'My Docs/Sub Folder/final notes.md', name: 'final notes.md', isDir: false, sizeBytes: 80, updatedAt: '' }];
      }
      return [];
    });

    const firstToken = extractActiveAtToken('Inspect @"My Docs/');
    expect(firstToken).toEqual({ tokenStart: 8, query: 'My Docs/', quoted: true });
    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: firstToken!.query,
      listWorkspaceTree,
    });
    expect(listWorkspaceTree).toHaveBeenCalledWith('My Docs', { recursive: false, workspacePath: '/ws', throwOnError: true });
    expect(latestState.files.map((f) => f.path)).toEqual(['My Docs', 'My Docs/Sub Folder', 'My Docs/spec v1.md']);

    const nestedToken = extractActiveAtToken('Inspect @"My Docs/Sub Folder/');
    expect(nestedToken).toEqual({ tokenStart: 8, query: 'My Docs/Sub Folder/', quoted: true });
    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: nestedToken!.query,
      listWorkspaceTree,
    });
    expect(listWorkspaceTree).toHaveBeenCalledWith('My Docs/Sub Folder', { recursive: false, workspacePath: '/ws', throwOnError: true });
    expect(latestState.files.map((f) => f.path)).toContain('My Docs/Sub Folder/final notes.md');
  });

  it('allows literal @ inside quoted paths during spaced directory drill-down and ignores @ inside closed quoted tokens', () => {
    const files: WorkspaceTreeFileItem[] = [
      { path: 'My Docs', name: 'My Docs', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'My Docs/Meeting @Notes', name: 'Meeting @Notes', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'My Docs/Meeting @Notes/agenda.md', name: 'agenda.md', isDir: false, sizeBytes: 64, updatedAt: '' },
      { path: 'My Docs/Notes@Home', name: 'Notes@Home', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'My Docs/Notes@Home/todo.md', name: 'todo.md', isDir: false, sizeBytes: 42, updatedAt: '' },
      { path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 60, updatedAt: '' },
    ];

    // 1. Open quoted paths containing literal @ (after space and mid-segment) preserve quoted=true and full path query
    expect(extractActiveAtToken('Inspect @"My Docs/Meeting @Notes/')).toEqual({
      tokenStart: 8,
      query: 'My Docs/Meeting @Notes/',
      quoted: true,
    });
    expect(extractActiveAtToken('Inspect @"My Docs/Notes@Home/')).toEqual({
      tokenStart: 8,
      query: 'My Docs/Notes@Home/',
      quoted: true,
    });

    // 2. Step-by-step drill-down into spaced directory containing @
    const parentMatch = resolveComposerAutocomplete({
      text: 'Inspect @"My Docs/',
      cursorIndex: 'Inspect @"My Docs/'.length,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    const atDirItem = parentMatch!.items.find((item) => item.id === 'dir:My Docs/Meeting @Notes')!;
    expect(atDirItem.insertText).toBe('@"My Docs/Meeting @Notes/');
    const afterAtDir = applyAutocompleteSelectionWithCursor('Inspect @"My Docs/', parentMatch!, atDirItem);
    expect(afterAtDir).toEqual({
      nextText: 'Inspect @"My Docs/Meeting @Notes/',
      nextCursor: 'Inspect @"My Docs/Meeting @Notes/'.length,
    });

    const childMatch = resolveComposerAutocomplete({
      text: afterAtDir.nextText,
      cursorIndex: afterAtDir.nextCursor,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(childMatch?.query).toBe('My Docs/Meeting @Notes/');
    expect(childMatch?.items.some((item) => item.id === 'dir:My Docs/Meeting @Notes')).toBe(false);
    const agendaItem = childMatch!.items.find((item) => item.id === 'file:My Docs/Meeting @Notes/agenda.md')!;
    const afterAgenda = applyAutocompleteSelectionWithCursor(afterAtDir.nextText, childMatch!, agendaItem);
    expect(afterAgenda).toEqual({
      nextText: 'Inspect @"My Docs/Meeting @Notes/agenda.md" ',
      nextCursor: 'Inspect @"My Docs/Meeting @Notes/agenda.md" '.length,
    });

    const midSegmentMatch = resolveComposerAutocomplete({
      text: 'Inspect @"My Docs/Notes@Home/',
      cursorIndex: 'Inspect @"My Docs/Notes@Home/'.length,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(midSegmentMatch?.query).toBe('My Docs/Notes@Home/');
    expect(midSegmentMatch?.items.some((item) => item.id === 'file:My Docs/Notes@Home/todo.md')).toBe(true);

    // 3. Closed quoted paths containing @ never leak internal @ as an unquoted fallback token
    expect(extractActiveAtToken('Inspect @"My Docs/Meeting @Notes/file.md"')).toBeNull();
    expect(extractActiveAtToken('Inspect @"My Docs/Meeting @Notes/file.md"foo')).toBeNull();
    expect(extractActiveAtToken('Inspect @"My Docs/Meeting @Notes/file.md"@bar')).toBeNull();
    expect(resolveComposerAutocomplete({
      text: 'Inspect @"My Docs/Meeting @Notes/agenda.md"',
      cursorIndex: 'Inspect @"My Docs/Meeting @Notes/agenda.md"'.length,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    })).toBeNull();

    // 4. Subsequent quoted/unquoted tokens after a closed quoted token with @ still parse cleanly
    const prefix = 'Inspect @"My Docs/Meeting @Notes/file.md" ';
    expect(extractActiveAtToken(`${prefix}@"My Docs/Notes@Home/`)).toEqual({
      tokenStart: prefix.length,
      query: 'My Docs/Notes@Home/',
      quoted: true,
    });
    expect(extractActiveAtToken(`${prefix}@src/in`)).toEqual({
      tokenStart: prefix.length,
      query: 'src/in',
      quoted: false,
    });

    // 5. Quoted mid-token replacement inside a path with @ replaces through closing quote
    const midDraft = 'Check @"My Docs/Meeting @Notes/old.md" please';
    const midMatch = resolveComposerAutocomplete({
      text: midDraft,
      cursorIndex: 'Check @"My Docs/Meeting @Notes/'.length,
      skills: [],
      workspaceFiles: files,
      isEn: true,
    });
    expect(midMatch?.tokenStart).toBe(6);
    expect(midMatch?.tokenEnd).toBe('Check @"My Docs/Meeting @Notes/old.md"'.length);
    const midApplied = applyAutocompleteSelectionWithCursor(midDraft, midMatch!, agendaItem);
    expect(midApplied.nextText).toBe('Check @"My Docs/Meeting @Notes/agenda.md" please');

    // 6. Unquoted tokens with embedded @ remain rejected
    expect(extractActiveAtToken('Check @foo@bar')).toBeNull();
    expect(extractActiveAtToken('Check @@foo')).toBeNull();
  });

  it('gates remote attach popover slash shortcut via hasAvailableSlashCommands', () => {
    expect(hasAvailableSlashCommands({ agentId: 'osmat' })).toBe(true);
    expect(hasAvailableSlashCommands({ agentId: 'codex', codexGoal: true, nativeCommands: [], disableFileMention: true })).toBe(true);
    expect(hasAvailableSlashCommands({
      agentId: 'claude',
      codexGoal: false,
      nativeCommands: [{ name: 'compact', description: 'Compact' }],
      disableFileMention: true,
    })).toBe(true);
    expect(hasAvailableSlashCommands({ agentId: 'claude', codexGoal: false, nativeCommands: [], disableFileMention: true })).toBe(false);
    expect(hasAvailableSlashCommands({
      agentId: 'claude',
      codexGoal: false,
      nativeCommands: [{ name: '   ', description: 'Blank' }],
      disableFileMention: true,
    })).toBe(false);

    vi.stubGlobal('document', { body: {} });
    const popoverWithoutSlash = renderToStaticMarkup(
      createElement(AgentHubComposerPopover, {
        openPopover: 'attach',
        popoverRef: { current: null },
        popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
        isEn: true,
        permissionMode: 'auto',
        onUploadImages: () => {},
        onUploadFiles: () => {},
        onOpenSlash: undefined,
        onSelectPermission: () => {},
        onClose: () => {},
      }),
    );
    expect(popoverWithoutSlash).not.toContain('Native slash commands (/)');

    const popoverWithSlash = renderToStaticMarkup(
      createElement(AgentHubComposerPopover, {
        openPopover: 'attach',
        popoverRef: { current: null },
        popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
        isEn: true,
        permissionMode: 'auto',
        onUploadImages: () => {},
        onUploadFiles: () => {},
        onOpenSlash: () => {},
        onSelectPermission: () => {},
        onClose: () => {},
      }),
    );
    expect(popoverWithSlash).toContain('Native slash commands (/)');

    // Verify AgentHubComposer omits onOpenSlash when no commands exist and passes it when commands exist
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_gate', runnerId: 'dev_1', title: 'Gate', agent: 'claude',
      workspacePath: 'ws-1', executionState: 'idle', controlConnected: true,
      hostGeneration: 'gen-1', online: true,
    };
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    let treeWithout: ReactNode = null;
    let treeWith: ReactNode = null;
    const baseProps = {
      session, runnerLabel: 'pc', isMobile: false, isEn: true,
      isRemoteRunning: false, cmdBusy: false, browserOnline: true,
      promptDraft: 'hello', queuedPrompt: '', attachments: [],
      setAttachments: vi.fn(), onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn(async () => {}), onInterrupt: vi.fn(), onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
    };
    function GateInspector() {
      treeWithout = RawAh({ ...baseProps, codexGoal: false, nativeCommands: [] });
      treeWith = RawAh({ ...baseProps, codexGoal: false, nativeCommands: [{ name: 'review', description: 'Review' }] });
      return null;
    }
    renderToStaticMarkup(createElement(GateInspector));
    const popWithout = findElement(treeWithout, (el) => el.type === AgentHubComposerPopover);
    const popWith = findElement(treeWith, (el) => el.type === AgentHubComposerPopover);
    expect(popWithout?.props.onOpenSlash).toBeUndefined();
    expect(popWith?.props.onOpenSlash).toBeTypeOf('function');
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
      const browserEl = findElement(browseTree, (el) => typeof el.type === 'function');
      if (browserEl) {
        browseTree = (browserEl.type as (p: Record<string, unknown>) => ReactNode)(browserEl.props);
      }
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

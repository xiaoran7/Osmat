/**
 * Review panel & context sidebar regression suite:
 * - Remote Git diff target guards (`localDirect` & `connectionMode === 'server-hub'`)
 * - Paired native fallback tool diff extraction, error/status filtering, `./` normalization & WeakMap caching
 * - `ContextReviewPanel` & `OsmatContextSidebar` review count badge parity
 * Author: Tanner
 */
import type { FileCheckpointRecord, PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ContextReviewPanel } from '../src/components/ContextFilesAndReview';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { I18nProvider } from '../src/i18n/messages';
import {
  extractNativeFallbackToolDiffs,
  resolveReviewGitTarget,
} from '../src/lib/reviewPanelHelpers';
import * as universalDiffParser from '../src/lib/universalDiffParser';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';

function makeEntry(overrides: Partial<SessionTreeEntry> & Pick<SessionTreeEntry, 'id' | 'kind'>): SessionTreeEntry {
  return {
    parentId: null,
    timestamp: '2026-12-25T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    ...overrides,
  };
}

function makeCheckpoint(filePath: string, overrides: Partial<FileCheckpointRecord> = {}): FileCheckpointRecord {
  return {
    checkpointId: `cp-${filePath}`,
    sessionId: 'sess-native-1',
    filePath,
    beforeHash: 'before',
    afterHash: 'after',
    additions: 1,
    deletions: 1,
    patch: `--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n-old\n+new\n`,
    createdAt: '2026-12-25T00:00:00.000Z',
    rolledBack: false,
    ...overrides,
  };
}

function makeMockStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/workspace/demo-repo',
    activeSession: null,
    checkpoints: [],
    rightSidebarOpen: true,
    rightSidebarTab: 'overview',
    rightSidebarWidth: 340,
    streamingRun: null,
    hostCapabilities: {
      platform: 'linux',
      workspaceRoot: '/workspace/fallback-root',
      hasGit: true,
      hasTermux: false,
      hasShizuku: false,
      hasAndroidLoopback: false,
      hasDesktopHost: false,
      localAgentHubSupported: true,
    },
    setRightSidebarOpen: vi.fn(),
    setRightSidebarTab: vi.fn(),
    setRightSidebarWidth: vi.fn(),
    rollbackCheckpoint: vi.fn(async () => undefined),
    refreshAgentHub: vi.fn(async () => undefined),
    refreshCompiledPrompt: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('reviewPanelHelpers — resolveReviewGitTarget', () => {
  const remoteSession = { workspacePath: '/remote/work/app' };

  it('blocks remote runners when localDirect is undefined, false, or runner is missing', () => {
    expect(
      resolveReviewGitTarget({
        connectionMode: 'server-hub',
        activeRemote: remoteSession,
        activeRunner: {},
      }),
    ).toBe('');

    expect(
      resolveReviewGitTarget({
        connectionMode: 'server-hub',
        activeRemote: remoteSession,
        activeRunner: { localDirect: false },
      }),
    ).toBe('');

    expect(
      resolveReviewGitTarget({
        connectionMode: 'server-hub',
        activeRemote: remoteSession,
        activeRunner: null,
      }),
    ).toBe('');
  });

  it('allows local-direct runners in server-hub mode and resolves workspaceLabels', () => {
    expect(
      resolveReviewGitTarget({
        connectionMode: 'server-hub',
        activeRemote: { workspacePath: 'ws-id-123' },
        activeRunner: {
          localDirect: true,
          workspaceLabels: { 'ws-id-123': '/workspace/local-direct-repo' },
        },
      }),
    ).toBe('/workspace/local-direct-repo');

    expect(
      resolveReviewGitTarget({
        connectionMode: 'server-hub',
        activeRemote: { workspacePath: '.' },
        activeRunner: { localDirect: true },
      }),
    ).toBe('');
  });

  it('enforces server-hub across all connectionMode values for both native and local-direct sessions', () => {
    const blockedModes: ConnectionRuntimeMode[] = [
      'android-standalone',
      'browser-local',
      'platform-gateway',
    ];
    for (const connectionMode of blockedModes) {
      expect(
        resolveReviewGitTarget({
          connectionMode,
          selectedWorkspacePath: '/workspace/demo-repo',
        }),
      ).toBe('');
      expect(
        resolveReviewGitTarget({
          connectionMode,
          activeRemote: { workspacePath: '/workspace/local-direct-repo' },
          activeRunner: { localDirect: true },
        }),
      ).toBe('');
    }

    expect(
      resolveReviewGitTarget({
        connectionMode: 'server-hub',
        selectedWorkspacePath: '',
        activeSessionWorkspacePath: ' /workspace/session-repo ',
        workspaceRoot: '/workspace/root',
      }),
    ).toBe('/workspace/session-repo');

    expect(
      resolveReviewGitTarget({
        connectionMode: 'server-hub',
        selectedWorkspacePath: '',
        activeSessionWorkspacePath: '',
        workspaceRoot: '/workspace/root',
      }),
    ).toBe('/workspace/root');
  });
});

describe('reviewPanelHelpers — extractNativeFallbackToolDiffs', () => {
  it('pairs tool_call and tool_result by toolCallId, parentId, and _res without double counting', () => {
    const patch = '--- a/./src/app.ts\n+++ b/./src/app.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n';
    const entries: SessionTreeEntry[] = [
      // Pair 1: matched by toolCallId (and _res)
      makeEntry({
        id: 'tc-1',
        kind: 'tool_call',
        toolCallId: 'tc-1',
        toolName: 'edit_file',
        toolInput: { path: './src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' },
        toolStatus: 'running',
      }),
      makeEntry({
        id: 'tc-1_res',
        parentId: 'tc-1',
        kind: 'tool_result',
        toolCallId: 'tc-1',
        toolName: 'edit_file',
        toolStatus: 'completed',
        isError: false,
        content: patch,
      }),
      // Pair 2: matched by parentId only (no toolCallId)
      makeEntry({
        id: 'tc-2',
        kind: 'tool_call',
        toolName: 'edit_file',
        toolInput: { path: 'src/util.ts', old_string: 'foo', new_string: 'bar' },
        toolStatus: 'running',
      }),
      makeEntry({
        id: 'res-2',
        parentId: 'tc-2',
        kind: 'tool_result',
        toolName: 'edit_file',
        toolStatus: 'completed',
        content: '--- a/src/util.ts\n+++ b/src/util.ts\n@@ -1 +1 @@\n-foo\n+bar\n',
      }),
      // Pair 3: matched by `${entry.id}_res` when another entry sits between them
      makeEntry({
        id: 'tc-3',
        kind: 'tool_call',
        toolName: 'edit_file',
        toolInput: { path: 'src/extra.ts', old_string: 'x', new_string: 'y' },
        toolStatus: 'running',
      }),
      makeEntry({
        id: 'sys-mid',
        parentId: 'tc-3',
        kind: 'system_delta',
        content: 'noop',
      }),
      makeEntry({
        id: 'tc-3_res',
        parentId: 'sys-mid',
        kind: 'tool_result',
        toolName: 'edit_file',
        toolStatus: 'completed',
        content: 'ok',
      }),
    ];

    const diffs = extractNativeFallbackToolDiffs(entries, []);
    expect(diffs).toHaveLength(3);

    const appDiff = diffs.find((d) => universalDiffParser.normalizePathKey(d.filePath) === 'src/app.ts');
    expect(appDiff).toMatchObject({ added: 1, removed: 1 });

    const utilDiff = diffs.find((d) => universalDiffParser.normalizePathKey(d.filePath) === 'src/util.ts');
    expect(utilDiff).toMatchObject({ added: 1, removed: 1 });

    const extraDiff = diffs.find((d) => universalDiffParser.normalizePathKey(d.filePath) === 'src/extra.ts');
    expect(extraDiff).toMatchObject({ added: 1, removed: 1 });
  });

  it('excludes isError, failed, blocked, and still-running tool runs (and handles orphan tool_results)', () => {
    const entries: SessionTreeEntry[] = [
      // Rejected via isError: true on paired tool_result
      makeEntry({
        id: 'err-call',
        kind: 'tool_call',
        toolCallId: 'err-call',
        toolName: 'edit_file',
        toolInput: { path: 'src/rejected.ts', old_string: 'old', new_string: 'new' },
        toolStatus: 'running',
      }),
      makeEntry({
        id: 'err-call_res',
        parentId: 'err-call',
        kind: 'tool_result',
        toolCallId: 'err-call',
        toolName: 'edit_file',
        toolStatus: 'completed',
        isError: true,
        content: 'Permission denied',
      }),
      // Failed status
      makeEntry({
        id: 'fail-call',
        kind: 'tool_call',
        toolCallId: 'fail-call',
        toolName: 'edit_file',
        toolInput: { path: 'src/failed.ts', old_string: 'a', new_string: 'b' },
        toolStatus: 'running',
      }),
      makeEntry({
        id: 'fail-call_res',
        parentId: 'fail-call',
        kind: 'tool_result',
        toolCallId: 'fail-call',
        toolName: 'edit_file',
        toolStatus: 'failed',
        content: 'Write failed',
      }),
      // Blocked status
      makeEntry({
        id: 'blocked-call',
        kind: 'tool_call',
        toolCallId: 'blocked-call',
        toolName: 'edit_file',
        toolInput: { path: 'src/blocked.ts', old_string: 'a', new_string: 'b' },
        toolStatus: 'blocked',
      }),
      // Still running without result
      makeEntry({
        id: 'running-call',
        kind: 'tool_call',
        toolCallId: 'running-call',
        toolName: 'edit_file',
        toolInput: { path: 'src/running.ts', old_string: 'a', new_string: 'b' },
        toolStatus: 'running',
      }),
      // Orphan completed tool_result (should be included)
      makeEntry({
        id: 'orphan-ok',
        kind: 'tool_result',
        toolName: 'edit_file',
        toolStatus: 'completed',
        content: '--- a/src/orphan-ok.ts\n+++ b/src/orphan-ok.ts\n@@ -1 +1 @@\n-old\n+new\n',
      }),
      // Orphan errored tool_result (should be excluded)
      makeEntry({
        id: 'orphan-err',
        kind: 'tool_result',
        toolName: 'edit_file',
        toolStatus: 'completed',
        isError: true,
        content: '--- a/src/orphan-err.ts\n+++ b/src/orphan-err.ts\n@@ -1 +1 @@\n-old\n+new\n',
      }),
    ];

    const diffs = extractNativeFallbackToolDiffs(entries, []);
    expect(diffs.map((d) => universalDiffParser.normalizePathKey(d.filePath))).toEqual(['src/orphan-ok.ts']);
  });

  it('deduplicates ./ and backslash paths against checkpoints and reuses WeakMap-cached DiffableToolItem objects', () => {
    const call = makeEntry({
      id: 'tc-cache',
      kind: 'tool_call',
      toolCallId: 'tc-cache',
      toolName: 'edit_file',
      toolInput: { path: './src/fallback-only.ts', old_string: 'v1', new_string: 'v2' },
      toolStatus: 'running',
    });
    const res = makeEntry({
      id: 'tc-cache_res',
      parentId: 'tc-cache',
      kind: 'tool_result',
      toolCallId: 'tc-cache',
      toolName: 'edit_file',
      toolStatus: 'completed',
      content: 'ok',
    });
    const dupCall = makeEntry({
      id: 'tc-dup',
      kind: 'tool_call',
      toolCallId: 'tc-dup',
      toolName: 'edit_file',
      toolInput: { path: './src/checked.ts', old_string: 'x', new_string: 'y' },
      toolStatus: 'completed',
    });

    const entries = [call, res, dupCall];
    const checkpoints = [makeCheckpoint('src\\checked.ts')];

    const spy = vi.spyOn(universalDiffParser, 'extractAllToolDiffs');
    try {
      const first = extractNativeFallbackToolDiffs(entries, checkpoints);
      const second = extractNativeFallbackToolDiffs(entries, checkpoints);

      expect(first.map((d) => universalDiffParser.normalizePathKey(d.filePath))).toEqual(['src/fallback-only.ts']);
      expect(second.map((d) => universalDiffParser.normalizePathKey(d.filePath))).toEqual(['src/fallback-only.ts']);

      // Both calls pass the exact same cached DiffableToolItem references for WeakMap hits
      expect(spy).toHaveBeenCalledTimes(4);
      expect(spy.mock.calls[0]?.[0]).toBe(spy.mock.calls[2]?.[0]);
      expect(spy.mock.calls[1]?.[0]).toBe(spy.mock.calls[3]?.[0]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('ContextReviewPanel & OsmatContextSidebar integration', () => {
  it('hides Git Tree tab for remote runners without localDirect and shows it for localDirect server-hub runners', () => {
    const store = makeMockStore({ connectionMode: 'server-hub' });
    const remoteAgentHub = {
      activeSession: {
        runnerId: 'runner-remote',
        hubSessionId: 'hub-1',
        workspacePath: '/remote/repo',
      },
      activeRunner: {
        id: 'runner-remote',
        online: true,
        hostGeneration: 'gen-1',
        workspaces: ['/remote/repo'],
        remoteFsSupported: true,
        codexTurnSteer: false,
      },
      runners: [],
      activeItems: [],
    } as unknown as AgentHubGlobalStore;

    const remoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(ContextReviewPanel, { store, agentHub: remoteAgentHub }),
      ),
    );
    expect(remoteHtml).toContain('Session');
    expect(remoteHtml).not.toContain('Git Tree');

    const localDirectAgentHub = {
      ...remoteAgentHub,
      activeRunner: {
        ...remoteAgentHub.activeRunner,
        localDirect: true,
      },
    } as unknown as AgentHubGlobalStore;

    const localDirectHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(ContextReviewPanel, { store, agentHub: localDirectAgentHub }),
      ),
    );
    expect(localDirectHtml).toContain('Git Tree');
  });

  it('aligns OsmatContextSidebar reviewCount badge with ContextReviewPanel sessionCount for native sessions', () => {
    const session: PersistentChatSession = {
      sessionId: 'sess-native-1',
      title: 'Native session',
      workspacePath: '/workspace/demo-repo',
      harnessMode: 'pi-sovereign',
      modelId: 'test-model',
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      todos: [],
      entries: [
        // Covered by checkpoint via leading ./ -> deduplicated
        makeEntry({
          id: 'tc-cp',
          kind: 'tool_call',
          toolCallId: 'tc-cp',
          toolName: 'edit_file',
          toolInput: { path: './src/checked.ts', old_string: 'old', new_string: 'new' },
          toolStatus: 'completed',
        }),
        // Valid native fallback tool diff (paired)
        makeEntry({
          id: 'tc-fb',
          kind: 'tool_call',
          toolCallId: 'tc-fb',
          toolName: 'edit_file',
          toolInput: { path: './src/fallback.ts', old_string: 'a', new_string: 'b' },
          toolStatus: 'running',
        }),
        makeEntry({
          id: 'tc-fb_res',
          parentId: 'tc-fb',
          kind: 'tool_result',
          toolCallId: 'tc-fb',
          toolName: 'edit_file',
          toolStatus: 'completed',
          content: 'ok',
        }),
        // Rejected diff -> excluded
        makeEntry({
          id: 'tc-rej',
          kind: 'tool_call',
          toolCallId: 'tc-rej',
          toolName: 'edit_file',
          toolInput: { path: 'src/rejected.ts', old_string: 'x', new_string: 'y' },
          toolStatus: 'running',
        }),
        makeEntry({
          id: 'tc-rej_res',
          parentId: 'tc-rej',
          kind: 'tool_result',
          toolCallId: 'tc-rej',
          toolName: 'edit_file',
          toolStatus: 'failed',
          isError: true,
          content: 'denied',
        }),
      ],
    };

    const store = makeMockStore({
      activeSession: session,
      checkpoints: [makeCheckpoint('src/checked.ts')],
      rightSidebarOpen: true,
      rightSidebarTab: 'overview',
    });

    const sidebarHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(OsmatContextSidebar, { store, isMobile: false }),
      ),
    );
    const reviewHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(ContextReviewPanel, { store }),
      ),
    );

    // 1 checkpoint + 1 paired fallback tool diff = 2 in both sidebar badge and review panel
    expect(sidebarHtml).toContain('<span class="sidebar-count-badge tabular">2</span>');
    expect(reviewHtml).toContain('<span class="ctx-review-tab-count tabular">2</span>');
    expect(reviewHtml).toContain('2 changes');
    expect(reviewHtml).not.toContain('src/rejected.ts');
  });

  it('aggregates repeated edits to the same file with exact header stripping, status transitions, and patch joining', () => {
    const first: universalDiffParser.ParsedDiffStats = {
      filePath: 'src/app.ts',
      status: 'added',
      added: 1,
      removed: 0,
      patch: '--- /dev/null\n+++ b/src/app.ts\n@@ -0,0 +1,1 @@\n+const v = 1;',
      lines: [
        { kind: 'meta', text: '--- /dev/null' },
        { kind: 'meta', text: '+++ b/src/app.ts' },
        { kind: 'hunk', text: '@@ -0,0 +1,1 @@' },
        { kind: 'add', text: '+const v = 1;', newLine: 1 },
      ],
    };
    const second: universalDiffParser.ParsedDiffStats = {
      filePath: './src/app.ts',
      status: 'modified',
      added: 1,
      removed: 1,
      patch: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-const v = 1;\n+const v = 2;',
      lines: [
        { kind: 'meta', text: 'diff --git a/src/app.ts b/src/app.ts' },
        { kind: 'meta', text: '--- a/src/app.ts' },
        { kind: 'meta', text: '+++ b/src/app.ts' },
        { kind: 'hunk', text: '@@ -1,1 +1,1 @@' },
        { kind: 'del', text: '-const v = 1;', oldLine: 1 },
        { kind: 'add', text: '+const v = 2;', newLine: 1 },
        { kind: 'meta', text: '\\ No newline at end of file' },
      ],
    };
    const third: universalDiffParser.ParsedDiffStats = {
      filePath: 'src\\app.ts',
      status: 'deleted',
      added: 0,
      removed: 1,
      patch: '--- a/src/app.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-const v = 2;',
      lines: [
        { kind: 'meta', text: '--- a/src/app.ts' },
        { kind: 'meta', text: '+++ /dev/null' },
        { kind: 'hunk', text: '@@ -1,1 +0,0 @@' },
        { kind: 'del', text: '-const v = 2;', oldLine: 1 },
      ],
    };

    const firstLinesSnapshot = [...first.lines];
    const addedThenModified = universalDiffParser.aggregateFileDiffs([first, second]);
    expect(addedThenModified).toHaveLength(1);
    expect(addedThenModified[0]).toMatchObject({
      filePath: 'src/app.ts',
      status: 'added',
      added: 2,
      removed: 1,
      patch: `${first.patch}\n${second.patch}`,
    });
    expect(addedThenModified[0]!.lines.map((l) => l.text)).toEqual([
      '--- /dev/null',
      '+++ b/src/app.ts',
      '@@ -0,0 +1,1 @@',
      '+const v = 1;',
      'diff --git a/src/app.ts b/src/app.ts',
      '@@ -1,1 +1,1 @@',
      '-const v = 1;',
      '+const v = 2;',
      '\\ No newline at end of file',
    ]);

    const allThree = universalDiffParser.aggregateFileDiffs([first, second, third]);
    expect(allThree).toHaveLength(1);
    expect(allThree[0]).toMatchObject({
      filePath: 'src/app.ts',
      status: 'deleted',
      added: 2,
      removed: 2,
      patch: `${first.patch}\n${second.patch}\n${third.patch}`,
    });
    expect(allThree[0]!.lines.filter((l) => l.text.startsWith('--- ') || l.text.startsWith('+++ '))).toHaveLength(2);
    // Input arrays must remain unmutated
    expect(first.lines).toEqual(firstLinesSnapshot);
  });

  it('reuses precomputed remoteSessionDiffs in ContextReviewPanel without rerunning extractSessionDiffsFromItems', () => {
    const store = makeMockStore({ rightSidebarOpen: true, rightSidebarTab: 'overview' });
    const activeItems = [
      {
        id: 't1',
        kind: 'tool' as const,
        title: 'Edit: src/demo.ts',
        command: JSON.stringify({ file_path: 'src/demo.ts', old_string: 'a', new_string: 'b' }),
      },
    ];
    const agentHub = {
      activeSession: {
        runnerId: 'runner-1',
        hubSessionId: 'hub-1',
        workspacePath: '/remote/repo',
      },
      activeRunner: {
        id: 'runner-1',
        online: true,
        hostGeneration: 'gen-1',
        workspaces: ['/remote/repo'],
        remoteFsSupported: true,
        codexTurnSteer: false,
      },
      runners: [],
      activeItems,
    } as unknown as AgentHubGlobalStore;

    const spy = vi.spyOn(universalDiffParser, 'extractSessionDiffsFromItems');
    try {
      const precomputed = universalDiffParser.extractSessionDiffsFromItems(activeItems);
      expect(spy).toHaveBeenCalledTimes(1);

      const sidebarHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en' },
          createElement(OsmatContextSidebar, { store, agentHub, isMobile: false }),
        ),
      );
      expect(spy).toHaveBeenCalledTimes(2);
      expect(sidebarHtml).toContain('<span class="sidebar-count-badge tabular">1</span>');

      // Passing precomputed remoteSessionDiffs into ContextReviewPanel must trigger 0 extra extractions
      const reviewHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en' },
          createElement(ContextReviewPanel, {
            store,
            agentHub,
            active: true,
            remoteSessionDiffs: precomputed,
          }),
        ),
      );
      expect(spy).toHaveBeenCalledTimes(2);
      expect(reviewHtml).toContain('src/demo.ts');
      expect(reviewHtml).toContain('1 files changed');
    } finally {
      spy.mockRestore();
    }
  });
});


describe('case-sensitive relative display paths', () => {
  it('keeps relative case-sensitive names apart while normalizing explicit Windows paths', () => {
    expect(universalDiffParser.normalizePathKey('src/Foo.ts')).not.toBe(universalDiffParser.normalizePathKey('./src/foo.ts'));
    expect(universalDiffParser.normalizePathKey('src\\Foo.ts')).toBe(universalDiffParser.normalizePathKey('./src/Foo.ts'));
    expect(universalDiffParser.normalizePathKey('C:\\Example\\Foo.ts')).toBe(universalDiffParser.normalizePathKey('c:/example/foo.ts'));
    const diffs = ['src/Foo.ts', 'src/foo.ts', './src/Foo.ts'].flatMap(path =>
      universalDiffParser.parseAllUnifiedDiffs('@@ -1 +1 @@\n-old\n+new', path));
    expect(universalDiffParser.aggregateFileDiffs(diffs)).toMatchObject([
      { filePath: 'src/Foo.ts', added: 2, removed: 2 },
      { filePath: 'src/foo.ts', added: 1, removed: 1 },
    ]);
  });

  it('only suppresses the exact relative checkpoint file', () => {
    const makeDiff = (path: string, id: string) => makeEntry({ id, kind: 'tool_result', toolName: 'edit_file', toolStatus: 'completed', content: ['--- a/' + path, '+++ b/' + path, '@@ -1 +1 @@', '-old', '+new'].join('\n') });
    expect(extractNativeFallbackToolDiffs([makeDiff('src/Foo.ts', 'upper'), makeDiff('src/foo.ts', 'lower')], [makeCheckpoint('./src/Foo.ts')])).toMatchObject([{ filePath: 'src/foo.ts' }]);
  });
});

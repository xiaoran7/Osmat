import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireToolCall,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  dispatchWorkspaceOrCodemodeTool,
  normalizeWorkspacePath,
  rehydratePriorReadState,
  routeTaskAndModel,
  stripLeadingSlashWindowsDrivePath,
  verifyReadBeforeWriteLock,
} from '../src/index.js';

/**
 * Regression tests for shared workspace path canonicalization across tool dispatch,
 * checkpoint caches, session read-state replay, and read-before-write lock verification.
 * Author: Tanner
 */

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier autonomy'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDecision(enabledGuards: string[] = ['read-before-write-lock']) {
  const diy: OsmatDiyProfile = {
    profileName: 'Workspace Path Canonicalization Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: enabledGuards,
    enabledPlugins: [],
  };
  const base = routeTaskAndModel(
    FRONTIER_MODEL,
    analyzeTaskPrompt('Update workspace files safely', 'desktop'),
    diy,
    'pi-sovereign',
  );
  return { ...base, enabledGuards };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

/**
 * Simulates a real POSIX workspace where equivalent path aliases resolve to the same file.
 */
function createCanonicalizingWorkspace(seed: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(seed));
  let tokSeq = 0;

  const resolveKey = (rawPath: string) => normalizeWorkspacePath(rawPath);

  const workspace: WorkspaceOperations = {
    rootDir: '/test-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-28T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile(params) {
      const key = resolveKey(params.path);
      const content = files.get(key);
      if (content === undefined) {
        return {
          ok: false,
          path: params.path,
          content: '',
          totalLines: 0,
          returnedLines: 0,
          startLine: 1,
          endLine: 0,
          truncated: false,
          lineEnding: 'LF',
          readToken: '',
          notFound: true,
          error: `ENOENT: "${params.path}"`,
        };
      }
      const lines = content.split('\n');
      return {
        ok: true,
        path: key,
        content,
        totalLines: lines.length,
        returnedLines: lines.length,
        startLine: 1,
        endLine: lines.length,
        truncated: false,
        lineEnding: 'LF',
        readToken: `tok-${++tokSeq}`,
      };
    },
    async writeFile(params) {
      const key = resolveKey(params.path);
      const existed = files.has(key);
      files.set(key, params.content);
      return {
        ok: true,
        path: key,
        bytesWritten: params.content.length,
        created: !existed,
        nextReadToken: `tok-${++tokSeq}`,
        diffStat: { additions: 1, deletions: existed ? 1 : 0 },
      };
    },
    async editFile(params) {
      const key = resolveKey(params.path);
      const existing = files.get(key);
      if (existing === undefined) {
        return {
          ok: false,
          path: params.path,
          lineEndingPreserved: 'LF',
          diffStat: { additions: 0, deletions: 0 },
          error: `ENOENT: "${params.path}"`,
        };
      }
      if (!params.oldText || !existing.includes(params.oldText)) {
        return {
          ok: false,
          path: key,
          lineEndingPreserved: 'LF',
          diffStat: { additions: 0, deletions: 0 },
          error: 'oldText not found',
        };
      }
      const updated = existing.replace(params.oldText, params.newText);
      files.set(key, updated);
      return {
        ok: true,
        path: key,
        lineEndingPreserved: 'LF',
        nextReadToken: `tok-${++tokSeq}`,
        diffStat: { additions: 1, deletions: 1 },
      };
    },
    async deleteFile(params) {
      const key = resolveKey(params.path);
      const before = files.get(key);
      if (before === undefined) {
        return {
          ok: true,
          path: key,
          existedBefore: false,
          beforeContent: '',
        };
      }
      files.delete(key);
      return {
        ok: true,
        path: key,
        existedBefore: true,
        beforeContent: before,
      };
    },
    async grepSearch() {
      return { ok: true, truncated: false, scannedFiles: 0, matches: [] };
    },
    async execShell() {
      return { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
    },
  };

  return { workspace, files };
}

function makeEntry(overrides: Partial<SessionTreeEntry>): SessionTreeEntry {
  return {
    id: 'entry-1',
    parentId: null,
    createdAt: '2026-12-28T00:00:00.000Z',
    kind: 'tool_call',
    ...overrides,
  };
}

describe('normalizeWorkspacePath', () => {
  it('canonicalizes redundant slashes, dot segments, leading prefixes, and Windows separators', () => {
    expect(normalizeWorkspacePath('src/app.ts')).toBe('src/app.ts');
    expect(normalizeWorkspacePath('./src/app.ts')).toBe('src/app.ts');
    expect(normalizeWorkspacePath('/src/app.ts')).toBe('src/app.ts');
    expect(normalizeWorkspacePath('/./src/app.ts')).toBe('src/app.ts');
    expect(normalizeWorkspacePath('src//app.ts')).toBe('src/app.ts');
    expect(normalizeWorkspacePath('src/./app.ts')).toBe('src/app.ts');
    expect(normalizeWorkspacePath('src/sub/../app.ts')).toBe('src/app.ts');
    expect(normalizeWorkspacePath('  \\src\\.\\sub\\..\\app.ts  ')).toBe('src/app.ts');
  });

  it('returns empty string for empty, whitespace-only, dot, or root-only inputs', () => {
    expect(normalizeWorkspacePath('')).toBe('');
    expect(normalizeWorkspacePath('   ')).toBe('');
    expect(normalizeWorkspacePath('.')).toBe('');
    expect(normalizeWorkspacePath('./')).toBe('');
    expect(normalizeWorkspacePath('/')).toBe('');
    expect(normalizeWorkspacePath('///')).toBe('');
    expect(normalizeWorkspacePath('/./')).toBe('');
    expect(normalizeWorkspacePath('src/..')).toBe('');
  });

  it('preserves leading and escaping parent traversal segments', () => {
    expect(normalizeWorkspacePath('../outside.ts')).toBe('../outside.ts');
    expect(normalizeWorkspacePath('/../outside.ts')).toBe('../outside.ts');
    expect(normalizeWorkspacePath('./../outside.ts')).toBe('../outside.ts');
    expect(normalizeWorkspacePath('src/../../outside.ts')).toBe('../outside.ts');
    expect(normalizeWorkspacePath('../../outside.ts')).toBe('../../outside.ts');
    expect(normalizeWorkspacePath('..')).toBe('..');
  });
});

describe('stripLeadingSlashWindowsDrivePath', () => {
  it('strips a single leading slash or backslash before a Windows drive root when platform is win32 or omitted', () => {
    expect(stripLeadingSlashWindowsDrivePath('/D:/repo/a.ts')).toBe('D:/repo/a.ts');
    expect(stripLeadingSlashWindowsDrivePath('\\D:\\repo\\a.ts')).toBe('D:\\repo\\a.ts');
    expect(stripLeadingSlashWindowsDrivePath('/d:\\repo\\a.ts', 'win32')).toBe('d:\\repo\\a.ts');
    expect(stripLeadingSlashWindowsDrivePath('\\C:/ws/a.ts', 'win32')).toBe('C:/ws/a.ts');
    expect(stripLeadingSlashWindowsDrivePath('D:/repo/a.ts', 'win32')).toBe('D:/repo/a.ts');
  });

  it('preserves UNC prefixes, double leading slashes, MSYS paths, and non-win32 POSIX paths', () => {
    expect(stripLeadingSlashWindowsDrivePath('//server/share/a.ts')).toBe('//server/share/a.ts');
    expect(stripLeadingSlashWindowsDrivePath('\\\\server\\share\\a.ts')).toBe('\\\\server\\share\\a.ts');
    expect(stripLeadingSlashWindowsDrivePath('//D:/repo/a.ts', 'win32')).toBe('//D:/repo/a.ts');
    expect(stripLeadingSlashWindowsDrivePath('\\\\D:\\repo\\a.ts', 'win32')).toBe('\\\\D:\\repo\\a.ts');
    expect(stripLeadingSlashWindowsDrivePath('/d/repo/a.ts', 'win32')).toBe('/d/repo/a.ts');
    expect(stripLeadingSlashWindowsDrivePath('/D:', 'win32')).toBe('/D:');
    expect(stripLeadingSlashWindowsDrivePath('/Users/tanner/a.ts', 'win32')).toBe('/Users/tanner/a.ts');
    expect(stripLeadingSlashWindowsDrivePath('/D:/repo/a.ts', 'linux')).toBe('/D:/repo/a.ts');
    expect(stripLeadingSlashWindowsDrivePath('\\D:\\repo\\a.ts', 'darwin')).toBe('\\D:\\repo\\a.ts');
  });
});

describe('dispatchWorkspaceOrCodemodeTool multi-alias checkpoint & read-lock integrity', () => {
  it('preserves fresh beforeContent in FileCheckpointRecord across read_file -> write_file(alias) -> edit_file', async () => {
    const { workspace } = createCanonicalizingWorkspace({ 'src/app.ts': 'const version = 1;\n' });
    const decision = makeDecision(['read-before-write-lock']);
    const readTokensByPath = new Map<string, string>();
    const lastKnownContentByPath = new Map<string, string>();
    let cpSeq = 0;
    const nextCheckpointId = () => `cp-${++cpSeq}`;

    const readOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c1', 'read_file', { path: 'src/app.ts' }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e1',
      nextCheckpointId,
    });
    expect(readOut.isError).toBe(false);
    expect(readOut.readPath).toBe('src/app.ts');

    const writeOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c2', 'write_file', { path: 'src/./app.ts', content: 'const version = 2;\n' }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e2',
      nextCheckpointId,
    });
    expect(writeOut.isError).toBe(false);
    expect(writeOut.checkpoint?.filePath).toBe('src/app.ts');
    expect(writeOut.checkpoint?.beforeContent).toBe('const version = 1;\n');
    expect(writeOut.checkpoint?.afterContent).toBe('const version = 2;\n');

    const editOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c3', 'edit_file', {
        path: 'src/app.ts',
        oldText: 'const version = 2;',
        newText: 'const version = 3;',
      }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e3',
      nextCheckpointId,
    });
    expect(editOut.isError).toBe(false);
    expect(editOut.checkpoint?.filePath).toBe('src/app.ts');
    expect(editOut.checkpoint?.beforeContent).toBe('const version = 2;\n');
    expect(editOut.checkpoint?.afterContent).toBe('const version = 3;\n');
  });

  it('allows edit_file and delete_file through equivalent path aliases and evicts canonical caches on delete', async () => {
    const { workspace } = createCanonicalizingWorkspace({ 'src/app.ts': 'alpha\n' });
    const decision = makeDecision(['read-before-write-lock']);
    const readTokensByPath = new Map<string, string>();
    const lastKnownContentByPath = new Map<string, string>();
    let cpSeq = 0;
    const nextCheckpointId = () => `cp-${++cpSeq}`;

    const readOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c1', 'read_file', { path: 'src/app.ts' }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e1',
      nextCheckpointId,
    });
    expect(readOut.isError).toBe(false);

    const editSlashOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c2', 'edit_file', { path: 'src//app.ts', oldText: 'alpha', newText: 'beta' }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e2',
      nextCheckpointId,
    });
    expect(editSlashOut.isError).toBe(false);
    expect(editSlashOut.checkpoint?.filePath).toBe('src/app.ts');
    expect(editSlashOut.checkpoint?.beforeContent).toBe('alpha\n');
    expect(editSlashOut.checkpoint?.afterContent).toBe('beta\n');

    const editDotDotOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c3', 'edit_file', { path: 'src/sub/../app.ts', oldText: 'beta', newText: 'gamma' }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e3',
      nextCheckpointId,
    });
    expect(editDotDotOut.isError).toBe(false);
    expect(editDotDotOut.checkpoint?.filePath).toBe('src/app.ts');
    expect(editDotDotOut.checkpoint?.beforeContent).toBe('beta\n');
    expect(editDotDotOut.checkpoint?.afterContent).toBe('gamma\n');

    const deleteOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c4', 'delete_file', { path: '/./src\\sub\\..\\app.ts' }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e4',
      nextCheckpointId,
    });
    expect(deleteOut.isError).toBe(false);
    expect(deleteOut.checkpoint?.filePath).toBe('src/app.ts');
    expect(deleteOut.checkpoint?.beforeContent).toBe('gamma\n');
    expect(readTokensByPath.has('src/app.ts')).toBe(false);
    expect(lastKnownContentByPath.has('src/app.ts')).toBe(false);

    const postDeleteEdit = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c5', 'edit_file', { path: 'src/app.ts', oldText: 'gamma', newText: 'delta' }),
      decision,
      workspace,
      readTokensByPath,
      lastKnownContentByPath,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      entryId: 'e5',
      nextCheckpointId,
    });
    expect(postDeleteEdit.toolStatus).toBe('blocked');
    expect(postDeleteEdit.guardTriggered).toBe('read-before-write-lock');
  });
});

describe('rehydratePriorReadState path canonicalization', () => {
  it('canonicalizes compaction read/modified lists and tool_call paths including delete_file aliases', () => {
    const entries: SessionTreeEntry[] = [
      makeEntry({
        id: 'e1',
        parentId: null,
        kind: 'compaction',
        compaction: {
          summary: 'Compacted prior session',
          firstKeptEntryId: 'e2',
          tokensBefore: 1000,
          tokensAfter: 200,
          readFiles: ['./src//a.ts', '/./src/sub/../b.ts', '.', ''],
          modifiedFiles: ['src\\dir\\..\\c.ts', '/'],
        },
      }),
      makeEntry({
        id: 'e2',
        parentId: 'e1',
        kind: 'tool_call',
        toolName: 'read_file',
        toolStatus: 'completed',
        toolInput: { path: 'src//d.ts' },
      }),
      makeEntry({
        id: 'e3',
        parentId: 'e2',
        kind: 'tool_call',
        toolName: 'write_file',
        toolStatus: 'completed',
        toolInput: { path: '/./src/sub/../e.ts' },
      }),
      makeEntry({
        id: 'e4',
        parentId: 'e3',
        kind: 'tool_call',
        toolName: 'delete_file',
        toolStatus: 'completed',
        toolInput: { path: 'src/sub/../a.ts' },
      }),
    ];

    const state = rehydratePriorReadState(entries, 'e4');
    expect(Array.from(state.readPaths).sort()).toEqual(['src/b.ts', 'src/d.ts', 'src/e.ts']);
    expect(Array.from(state.modifiedPaths).sort()).toEqual(['src/c.ts', 'src/e.ts']);
  });
});

describe('verifyReadBeforeWriteLock path canonicalization', () => {
  it('matches equivalent path aliases across toolInput and tool_result headers', () => {
    const toolCallEntries: SessionTreeEntry[] = [
      makeEntry({
        id: 'r1',
        kind: 'tool_call',
        toolName: 'read_file',
        toolStatus: 'completed',
        toolInput: { path: '/./src\\sub\\..\\app.ts' },
      }),
    ];
    expect(verifyReadBeforeWriteLock('src/app.ts', toolCallEntries).allowed).toBe(true);
    expect(verifyReadBeforeWriteLock('src//app.ts', toolCallEntries).allowed).toBe(true);
    expect(verifyReadBeforeWriteLock('src/sub/../app.ts', toolCallEntries).allowed).toBe(true);

    const headerEntries: SessionTreeEntry[] = [
      makeEntry({
        id: 'r2',
        kind: 'tool_result',
        toolName: 'read_file',
        toolStatus: 'completed',
        content: '[/./src//app.ts lines 1-3/3 LF]\nline 1',
      }),
    ];
    expect(verifyReadBeforeWriteLock('src/sub/../app.ts', headerEntries).allowed).toBe(true);
  });

  it('does not allow escaping traversal paths to alias workspace files', () => {
    const entries: SessionTreeEntry[] = [
      makeEntry({
        id: 'r1',
        kind: 'tool_call',
        toolName: 'read_file',
        toolStatus: 'completed',
        toolInput: { path: 'outside.ts' },
      }),
    ];
    expect(verifyReadBeforeWriteLock('../outside.ts', entries).allowed).toBe(false);
    expect(verifyReadBeforeWriteLock('src/../../outside.ts', entries).allowed).toBe(false);
  });
});

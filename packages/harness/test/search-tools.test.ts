/**
 * Osmat — Native Search Tools Regression Suite (`subPath`, `AbortSignal`, nested brace globs).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type {
  ExtendedHostToolHandlers,
  HarnessDecision,
  WireToolCall,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SkillsRegistry,
  dispatchExtendedProductionTool,
  globToRegExp,
  normalizeSearchSubPath,
} from '../src/index.js';

const TEST_DECISION: HarnessDecision = {
  resolvedMode: 'pi-minimal',
  modelTier: 'strong',
  activeTools: ['glob_files', 'grep_search', 'symbol_search'],
  enabledGuards: [],
  effectiveExecutionPlane: 'host-server',
  reasoning: 'test',
};

function makeCall(name: string, input: Record<string, unknown>): WireToolCall {
  return { id: `call-${name}`, name, input, inputJson: JSON.stringify(input) };
}

function createMockWorkspace(
  seed: Record<string, string>,
  hooks?: {
    onListFiles?: (subPath?: string) => void;
    onReadFile?: (path: string, count: number) => void;
  },
) {
  const files = new Map<string, string>(Object.entries(seed));
  let listCount = 0;
  let readCount = 0;

  const workspace: WorkspaceOperations = {
    rootDir: '/workspace/search-test',
    async listFiles(subPath) {
      listCount += 1;
      hooks?.onListFiles?.(subPath);
      const clean = normalizeSearchSubPath(subPath);
      const prefix = clean ? `${clean}/` : '';
      return Array.from(files.entries())
        .filter(([p]) => !prefix || p.startsWith(prefix))
        .map(([path, text]) => ({
          path,
          sizeBytes: text.length,
          updatedAt: '2026-12-24T00:00:00.000Z',
          lineCount: text.split('\n').length,
        }));
    },
    async readFile({ path, offsetLine = 1, limitLines = 5000 }) {
      readCount += 1;
      hooks?.onReadFile?.(path, readCount);
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false,
          path,
          content: '',
          totalLines: 0,
          returnedLines: 0,
          startLine: 1,
          endLine: 0,
          truncated: false,
          lineEnding: 'LF',
          readToken: '',
          error: `ENOENT: ${path}`,
        };
      }
      const allLines = content.split('\n');
      const slice = allLines.slice(offsetLine - 1, offsetLine - 1 + limitLines);
      return {
        ok: true,
        path,
        content: slice.join('\n'),
        totalLines: allLines.length,
        returnedLines: slice.length,
        startLine: offsetLine,
        endLine: offsetLine - 1 + slice.length,
        truncated: offsetLine - 1 + slice.length < allLines.length,
        lineEnding: 'LF',
        readToken: `tok-${readCount}`,
      };
    },
    async writeFile() {
      throw new Error('not implemented');
    },
    async editFile() {
      throw new Error('not implemented');
    },
  };

  return {
    workspace,
    getCounts: () => ({ listCount, readCount }),
  };
}

async function runTool(
  call: WireToolCall,
  workspace: WorkspaceOperations,
  options?: { signal?: AbortSignal; hostHandlers?: ExtendedHostToolHandlers },
) {
  return dispatchExtendedProductionTool({
    call,
    decision: TEST_DECISION,
    workspace,
    hostHandlers: options?.hostHandlers,
    memoryStore: new DeclarativeMemoryStore(),
    skillsRegistry: new SkillsRegistry(),
    signal: options?.signal,
  });
}

describe('normalizeSearchSubPath', () => {
  it('normalizes slashes, ./ prefixes, backslashes, and dot root while preserving dotdirs', () => {
    expect(normalizeSearchSubPath(undefined)).toBe('');
    expect(normalizeSearchSubPath('')).toBe('');
    expect(normalizeSearchSubPath('   ')).toBe('');
    expect(normalizeSearchSubPath('.')).toBe('');
    expect(normalizeSearchSubPath('./')).toBe('');
    expect(normalizeSearchSubPath('././.')).toBe('');
    expect(normalizeSearchSubPath('src')).toBe('src');
    expect(normalizeSearchSubPath('src/')).toBe('src');
    expect(normalizeSearchSubPath('./src')).toBe('src');
    expect(normalizeSearchSubPath('./src/')).toBe('src');
    expect(normalizeSearchSubPath('src\\nested')).toBe('src/nested');
    expect(normalizeSearchSubPath('  .\\src\\\\nested\\  ')).toBe('src/nested');
    expect(normalizeSearchSubPath('/./src//nested///')).toBe('src/nested');
    expect(normalizeSearchSubPath('.github')).toBe('.github');
    expect(normalizeSearchSubPath('./.github/')).toBe('.github');
  });
});

describe('globToRegExp nested brace expressions', () => {
  it('compiles nested and sibling brace groups recursively', () => {
    const rx = globToRegExp('src/{a,{b,c}}.ts');
    expect(rx.test('src/a.ts')).toBe(true);
    expect(rx.test('src/b.ts')).toBe(true);
    expect(rx.test('src/c.ts')).toBe(true);
    expect(rx.test('src/d.ts')).toBe(false);

    const deep = globToRegExp('{src,lib}/{a,{b,{c,d}}}.{ts,tsx}');
    expect(deep.test('src/a.ts')).toBe(true);
    expect(deep.test('lib/d.tsx')).toBe(true);
    expect(deep.test('lib/e.tsx')).toBe(false);

    const optional = globToRegExp('src/foo{,.test}.ts');
    expect(optional.test('src/foo.ts')).toBe(true);
    expect(optional.test('src/foo.test.ts')).toBe(true);
  });

  it('keeps unmatched opening braces literal without throwing', () => {
    const rx = globToRegExp('src/{a.ts');
    expect(rx.test('src/{a.ts')).toBe(true);
    expect(rx.test('src/a.ts')).toBe(false);

    const partial = globToRegExp('src/{{a,b}.ts');
    expect(partial.test('src/{a.ts')).toBe(true);
    expect(partial.test('src/{b.ts')).toBe(true);
    expect(partial.test('src/a.ts')).toBe(false);
  });
});

describe('harness search tools subPath normalization and AbortSignal handling', () => {
  it('returns identical glob_files results for normalized subPath variants', async () => {
    const { workspace } = createMockWorkspace({
      'README.md': '# root',
      'src/a.ts': 'export const a = 1;',
      'src/b.ts': 'export const b = 2;',
      'src/nested/c.ts': 'export const c = 3;',
    });

    for (const subPath of ['src', 'src/', './src', './src/']) {
      const res = await runTool(makeCall('glob_files', { pattern: '*.ts', subPath }), workspace);
      expect(res?.toolStatus).toBe('completed');
      const parsed = JSON.parse(res!.content) as { files: string[] };
      expect(parsed.files).toEqual(['src/a.ts', 'src/b.ts']);
    }

    const nestedRes = await runTool(
      makeCall('glob_files', { pattern: '*.ts', subPath: 'src\\nested' }),
      workspace,
    );
    expect(JSON.parse(nestedRes!.content).files).toEqual(['src/nested/c.ts']);

    const dotRes = await runTool(
      makeCall('glob_files', { pattern: 'src/{a,{b,nested/c}}.ts', subPath: '.' }),
      workspace,
    );
    expect(JSON.parse(dotRes!.content).files).toEqual(['src/a.ts', 'src/b.ts', 'src/nested/c.ts']);
  });

  it('performs zero listFiles and zero readFile calls when passed an already-aborted signal', async () => {
    const { workspace, getCounts } = createMockWorkspace({
      'src/a.ts': 'export function alpha() { return 1; }',
      'src/b.ts': 'export function beta() { return 2; }',
    });
    const ac = new AbortController();
    ac.abort();

    const globRes = await runTool(makeCall('glob_files', { pattern: '**/*.ts' }), workspace, { signal: ac.signal });
    const grepRes = await runTool(makeCall('grep_search', { query: 'alpha' }), workspace, { signal: ac.signal });
    const symRes = await runTool(makeCall('symbol_search', { query: 'alpha' }), workspace, { signal: ac.signal });

    for (const res of [globRes, grepRes, symRes]) {
      expect(res?.toolStatus).toBe('failed');
      expect(res?.isError).toBe(true);
      expect(JSON.parse(res!.content)).toMatchObject({ ok: false, aborted: true });
    }
    expect(getCounts()).toEqual({ listCount: 0, readCount: 0 });
  });

  it('stops grep_search before the next batch when aborted mid-scan', async () => {
    const seed: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      seed[`src/file-${String(i).padStart(2, '0')}.ts`] = `export const v${i} = 'needle';`;
    }
    const ac = new AbortController();
    const { workspace, getCounts } = createMockWorkspace(seed, {
      onReadFile: (_path, count) => {
        if (count === 1) ac.abort();
      },
    });

    const res = await runTool(makeCall('grep_search', { query: 'needle' }), workspace, { signal: ac.signal });
    expect(res?.toolStatus).toBe('failed');
    expect(res?.isError).toBe(true);
    expect(JSON.parse(res!.content)).toMatchObject({ ok: false, aborted: true });
    // First batch is 16 files; second and third batches must never be started.
    expect(getCounts().readCount).toBeLessThanOrEqual(16);
  });

  it('stops symbol_search before the next file when aborted mid-scan and forwards signal to hostHandlers', async () => {
    const ac = new AbortController();
    const { workspace, getCounts } = createMockWorkspace(
      {
        'src/f1.ts': 'export function targetOne() {}',
        'src/f2.ts': 'export function targetTwo() {}',
        'src/f3.ts': 'export function targetThree() {}',
      },
      {
        onReadFile: (_path, count) => {
          if (count === 1) ac.abort();
        },
      },
    );

    const res = await runTool(makeCall('symbol_search', { query: 'target' }), workspace, { signal: ac.signal });
    expect(res?.toolStatus).toBe('failed');
    expect(res?.isError).toBe(true);
    expect(JSON.parse(res!.content)).toMatchObject({ ok: false, aborted: true });
    expect(getCounts().readCount).toBe(1);

    const hostAc = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const receivedHostSubPaths: Record<string, string | undefined> = {};
    const hostHandlers: ExtendedHostToolHandlers = {
      async globFiles(params) {
        receivedHostSubPaths.globFiles = params.subPath;
        return { files: [] };
      },
      async grepSearch(params) {
        receivedHostSubPaths.grepSearch = params.subPath;
        return { matches: [] };
      },
      async symbolSearch(params) {
        receivedSignal = params.signal;
        receivedHostSubPaths.symbolSearch = params.subPath;
        return { ok: true, query: params.query, hits: [] };
      },
    };
    const hostRes = await runTool(makeCall('symbol_search', { query: 'target', subPath: '/src/' }), workspace, {
      signal: hostAc.signal,
      hostHandlers,
    });
    expect(hostRes?.toolStatus).toBe('completed');
    expect(receivedSignal).toBe(hostAc.signal);
    expect(receivedHostSubPaths.symbolSearch).toBe('src');

    await runTool(makeCall('glob_files', { pattern: '*.ts', subPath: '/apps/web/' }), workspace, { hostHandlers });
    await runTool(makeCall('grep_search', { query: 'target', subPath: '/apps/web/' }), workspace, { hostHandlers });
    expect(receivedHostSubPaths.globFiles).toBe('apps/web');
    expect(receivedHostSubPaths.grepSearch).toBe('apps/web');

    const listedSubPaths: Array<string | undefined> = [];
    const tracking = createMockWorkspace(
      { 'apps/web/a.ts': 'export function targetWeb() {}' },
      { onListFiles: (sub) => listedSubPaths.push(sub) },
    );
    await runTool(makeCall('glob_files', { pattern: '*.ts', subPath: '/apps/web/' }), tracking.workspace);
    await runTool(makeCall('grep_search', { query: 'targetWeb', subPath: '/apps/web/' }), tracking.workspace);
    await runTool(makeCall('symbol_search', { query: 'targetWeb', subPath: '/apps/web/' }), tracking.workspace);
    expect(listedSubPaths).toEqual(['apps/web', 'apps/web', 'apps/web']);
  });
});

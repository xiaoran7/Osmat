/**
 * Osmat — Server Production Executors Search Parity & AbortSignal Regression Suite.
 * Author: Tanner
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessDecision } from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SkillsRegistry,
  dispatchExtendedProductionTool,
} from '@osmat/harness';
import { createServerHostToolHandlers } from '../src/production-executors.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const TEST_DECISION: HarnessDecision = {
  resolvedMode: 'pi-minimal',
  modelTier: 'strong',
  activeTools: ['glob_files', 'grep_search', 'symbol_search'],
  enabledGuards: [],
  effectiveExecutionPlane: 'host-server',
  reasoning: 'test',
};

describe('@osmat/server production executors search subPath, nested braces, and AbortSignal', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function createFixtureWorkspace(): Promise<NodeWorkspaceOperations> {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-search-exec-'));
    tempDirs.push(dir);
    await mkdir(join(dir, 'src', 'nested'), { recursive: true });
    await writeFile(join(dir, 'README.md'), '# root\n', 'utf8');
    await writeFile(join(dir, 'src', 'a.ts'), 'export function alphaSymbol() { return 1; }\n', 'utf8');
    await writeFile(join(dir, 'src', 'b.ts'), 'export function betaSymbol() { return 2; }\n', 'utf8');
    await writeFile(join(dir, 'src', 'c.ts'), 'export function gammaSymbol() { return 3; }\n', 'utf8');
    await writeFile(join(dir, 'src', 'nested', 'deep.ts'), 'export function deepSymbol() { return 4; }\n', 'utf8');
    return new NodeWorkspaceOperations(dir);
  }

  it('matches harness glob_files and server globFiles identically across subPath variants and nested braces', async () => {
    const workspace = await createFixtureWorkspace();
    const handlers = createServerHostToolHandlers({ workspace });
    const memoryStore = new DeclarativeMemoryStore();
    const skillsRegistry = new SkillsRegistry();

    const cases: Array<{ pattern: string; subPath: string; expected: string[] }> = [
      { pattern: '*.ts', subPath: 'src', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { pattern: '*.ts', subPath: 'src/', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { pattern: '*.ts', subPath: '/src', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { pattern: '*.ts', subPath: '/src/', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { pattern: '*.ts', subPath: './src', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { pattern: '*.ts', subPath: './src/', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { pattern: '*.ts', subPath: 'src\\nested', expected: ['src/nested/deep.ts'] },
      { pattern: '*.ts', subPath: '/src/nested', expected: ['src/nested/deep.ts'] },
      { pattern: 'src/{a,{b,c}}.ts', subPath: '.', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { pattern: 'src/{a,{b,c}}.ts', subPath: '/', expected: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
    ];

    for (const tc of cases) {
      const serverRes = await handlers.globFiles!({ pattern: tc.pattern, subPath: tc.subPath });
      const serverFiles = Array.isArray(serverRes) ? serverRes : serverRes.files;
      const harnessOutcome = await dispatchExtendedProductionTool({
        call: {
          id: `glob-${tc.subPath}`,
          name: 'glob_files',
          input: { pattern: tc.pattern, subPath: tc.subPath },
          inputJson: JSON.stringify({ pattern: tc.pattern, subPath: tc.subPath }),
        },
        decision: TEST_DECISION,
        workspace,
        memoryStore,
        skillsRegistry,
      });
      expect(harnessOutcome?.toolStatus).toBe('completed');
      const harnessFiles = (JSON.parse(harnessOutcome!.content) as { files: string[] }).files;
      expect(serverFiles).toEqual(tc.expected);
      expect(harnessFiles).toEqual(tc.expected);
    }
  });

  it('normalizes leading-slash subPath for real NodeWorkspaceOperations in grepSearch and symbolSearch while still rejecting escapes', async () => {
    const workspace = await createFixtureWorkspace();
    const handlers = createServerHostToolHandlers({ workspace });
    const memoryStore = new DeclarativeMemoryStore();
    const skillsRegistry = new SkillsRegistry();

    const serverGrep = await handlers.grepSearch!({ query: 'deepSymbol', subPath: '/src/nested' });
    const serverGrepMatches = Array.isArray(serverGrep) ? serverGrep : serverGrep.matches;
    expect(serverGrepMatches.map((m) => m.path)).toEqual(['src/nested/deep.ts']);

    const harnessGrep = await dispatchExtendedProductionTool({
      call: {
        id: 'grep-leading-slash',
        name: 'grep_search',
        input: { query: 'deepSymbol', subPath: '/src/nested' },
        inputJson: JSON.stringify({ query: 'deepSymbol', subPath: '/src/nested' }),
      },
      decision: TEST_DECISION,
      workspace,
      memoryStore,
      skillsRegistry,
    });
    expect(harnessGrep?.toolStatus).toBe('completed');
    expect((JSON.parse(harnessGrep!.content) as { matches: Array<{ path: string }> }).matches.map((m) => m.path)).toEqual([
      'src/nested/deep.ts',
    ]);

    const serverSym = await handlers.symbolSearch!({ query: 'deepSymbol', subPath: '/src/nested' });
    expect(serverSym.ok).toBe(true);
    expect(serverSym.hits.map((h) => h.path)).toEqual(['src/nested/deep.ts']);

    const harnessSym = await dispatchExtendedProductionTool({
      call: {
        id: 'sym-leading-slash',
        name: 'symbol_search',
        input: { query: 'deepSymbol', subPath: '/src/nested' },
        inputJson: JSON.stringify({ query: 'deepSymbol', subPath: '/src/nested' }),
      },
      decision: TEST_DECISION,
      workspace,
      memoryStore,
      skillsRegistry,
    });
    expect(harnessSym?.toolStatus).toBe('completed');
    expect((JSON.parse(harnessSym!.content) as { hits: Array<{ path: string }> }).hits.map((h) => h.path)).toEqual([
      'src/nested/deep.ts',
    ]);

    await expect(handlers.globFiles!({ pattern: '*.ts', subPath: '../outside' })).rejects.toThrow('WorkspaceBoundaryError');
    await expect(handlers.grepSearch!({ query: 'deepSymbol', subPath: '/../outside' })).rejects.toThrow('WorkspaceBoundaryError');
    await expect(handlers.symbolSearch!({ query: 'deepSymbol', subPath: '../outside' })).rejects.toThrow('WorkspaceBoundaryError');
  });

  it('aborts server symbolSearch when either options.signal or per-call signal fires', async () => {
    const workspace = await createFixtureWorkspace();

    const optsAc = new AbortController();
    optsAc.abort(new Error('options-aborted'));
    const optsHandlers = createServerHostToolHandlers({ workspace, signal: optsAc.signal });
    await expect(optsHandlers.symbolSearch!({ query: 'Symbol' })).rejects.toThrow('options-aborted');

    const callAc = new AbortController();
    callAc.abort(new Error('call-aborted'));
    const callHandlers = createServerHostToolHandlers({ workspace });
    await expect(callHandlers.symbolSearch!({ query: 'Symbol', signal: callAc.signal })).rejects.toThrow('call-aborted');
  });

  it('stops server symbolSearch before reading files when aborted during listFilePaths', async () => {
    const workspace = await createFixtureWorkspace();
    const callAc = new AbortController();
    let listCalls = 0;
    const wrappedWorkspace = Object.create(workspace) as NodeWorkspaceOperations;
    wrappedWorkspace.listFilePaths = async (subPath?: string) => {
      listCalls += 1;
      const paths = await workspace.listFilePaths(subPath);
      callAc.abort(new Error('aborted-after-list'));
      return paths;
    };

    const handlers = createServerHostToolHandlers({ workspace: wrappedWorkspace });
    await expect(handlers.symbolSearch!({ query: 'Symbol', signal: callAc.signal })).rejects.toThrow('aborted-after-list');
    expect(listCalls).toBe(1);
  });
});

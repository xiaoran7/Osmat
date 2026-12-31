import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const readFileCalls: string[] = [];
let onBeforeReadFile: ((filePath: string) => void) | null = null;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn((...args: Parameters<typeof actual.readFile>) => {
      const target = String(args[0]);
      onBeforeReadFile?.(target);
      readFileCalls.push(target);
      return actual.readFile(...args);
    }),
  };
});

import { extractCodeOutlineFromText, searchWorkspaceSymbols } from '../src/code-intel-and-edit.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('code-intel-and-edit outline extraction & symbol search', () => {
  it('locates AuthService.verify and all 18 qualified methods from product-run-registry.ts', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-ts-'));
    try {
      const sampleCode = [
        'export class AuthService {',
        '  async verify(token: string): Promise<boolean> {',
        '    return token.length > 0;',
        '  }',
        '}',
        'export function bootApp() { return true; }',
      ].join('\n');
      writeFileSync(join(tmp, 'sample.ts'), sampleCode, 'utf8');

      const sampleOutline = extractCodeOutlineFromText('sample.ts', sampleCode);
      const verifySym = sampleOutline.symbols.find((s) => s.name === 'AuthService.verify');
      expect(verifySym).toBeDefined();
      expect(verifySym?.line).toBe(2);

      const authHits = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['sample.ts'],
        query: 'AuthService.verify',
      });
      expect(authHits.hits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'sample.ts',
            name: 'AuthService.verify',
            kind: 'method',
            line: 2,
          }),
        ]),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const relRegistry = 'apps/server/src/product-run-registry.ts';
    const rawRegistry = readFileSync(join(REPO_ROOT, relRegistry), 'utf8');
    const registryOutline = extractCodeOutlineFromText(relRegistry, rawRegistry);
    const qualifiedMethods = registryOutline.symbols.filter(
      (s) => s.kind === 'method' && s.name.startsWith('ProductRunRegistry.'),
    );
    expect(qualifiedMethods.length).toBeGreaterThanOrEqual(18);

    for (const method of qualifiedMethods) {
      const res = await searchWorkspaceSymbols({
        rootDir: REPO_ROOT,
        relPaths: [relRegistry],
        query: method.name,
      });
      expect(res.hits, `expected hit for ${method.name}`).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: relRegistry,
            name: method.name,
            kind: 'method',
            line: method.line,
          }),
        ]),
      );
    }
  });

  it('finds a Kotlin extension function by its name in CrossDeviceUrlSanitizer.kt', async () => {
    const path = 'apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/agenthub/CrossDeviceUrlSanitizer.kt';
    const query = 'asJsonObjectOrNull';
    const result = await searchWorkspaceSymbols({ rootDir: REPO_ROOT, relPaths: [path], query });
    expect(result.hits).toMatchObject([{ path, name: query, kind: 'function', exported: false }]);
  });

  it('extracts all 5 data classes and all 8 modified fun declarations from AndroidRunRegistry.kt', async () => {
    const relKt = 'apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/keepalive/AndroidRunRegistry.kt';
    const rawKt = readFileSync(join(REPO_ROOT, relKt), 'utf8');
    const outline = extractCodeOutlineFromText(relKt, rawKt);

    const byName = new Map(outline.symbols.map((s) => [s.name, s]));
    const expectedDataClasses = [
      'BufferedRunEvent',
      'ApprovalDecision',
      'PendingApproval',
      'ResolveApprovalResult',
      'SubscriptionResult',
    ];
    for (const cls of expectedDataClasses) {
      expect(byName.get(cls), `missing data class ${cls}`).toMatchObject({
        name: cls,
        kind: 'class',
        exported: true,
      });
    }

    expect(byName.get('close')).toMatchObject({ name: 'close', kind: 'function', exported: true });
    expect(byName.get('ActiveRunEntry')).toMatchObject({ name: 'ActiveRunEntry', kind: 'class', exported: false });
    expect(byName.get('RunHandle')).toMatchObject({ name: 'RunHandle', kind: 'class', exported: true });

    const expectedPrivateFuns = [
      'publishEventInternal',
      'cancelEntryExecution',
      'clearPendingApproval',
      'finishRun',
      'dismissApprovalNotification',
      'findActiveEntryLocked',
      'pruneRecentFinishedLocked',
    ];
    for (const fnName of expectedPrivateFuns) {
      expect(byName.get(fnName), `missing private fun ${fnName}`).toMatchObject({
        name: fnName,
        kind: 'function',
        exported: false,
      });
    }

    const searchRes = await searchWorkspaceSymbols({
      rootDir: REPO_ROOT,
      relPaths: [relKt],
      query: 'pruneRecentFinishedLocked',
    });
    expect(searchRes.hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: relKt,
          name: 'pruneRecentFinishedLocked',
          kind: 'function',
          exported: false,
        }),
      ]),
    );
  });

  it('extracts Go, Kotlin, Java, Rust, and Python symbols with accurate kinds and exported flags', async () => {
    const goCode = [
      'package server',
      'const DefaultPort = 8080',
      'const maxRetries = 3',
      'type Server struct {}',
      'type localState struct {}',
      'func NewServer() *Server { return nil }',
      'func helper() {}',
      'func (s *Server) Start() error { return nil }',
      'func (s Server) stop() {}',
    ].join('\n');
    const goSymbols = new Map(extractCodeOutlineFromText('server.go', goCode).symbols.map((s) => [s.name, s]));
    expect(goSymbols.get('DefaultPort')).toMatchObject({ kind: 'const', exported: true });
    expect(goSymbols.get('maxRetries')).toMatchObject({ kind: 'const', exported: false });
    expect(goSymbols.get('Server')).toMatchObject({ kind: 'type', exported: true });
    expect(goSymbols.get('localState')).toMatchObject({ kind: 'type', exported: false });
    expect(goSymbols.get('NewServer')).toMatchObject({ kind: 'function', exported: true });
    expect(goSymbols.get('helper')).toMatchObject({ kind: 'function', exported: false });
    expect(goSymbols.get('Start')).toMatchObject({ kind: 'method', exported: true });
    expect(goSymbols.get('stop')).toMatchObject({ kind: 'method', exported: false });

    const ktCode = [
      'internal suspend fun syncState(force: Boolean) {}',
      'sealed class SyncOutcome',
      'enum class SyncPhase { IDLE, RUNNING }',
      'companion object Factory {}',
    ].join('\n');
    const ktSymbols = new Map(extractCodeOutlineFromText('Sync.kt', ktCode).symbols.map((s) => [s.name, s]));
    expect(ktSymbols.get('syncState')).toMatchObject({ kind: 'function', exported: false });
    expect(ktSymbols.get('SyncOutcome')).toMatchObject({ kind: 'class', exported: true });
    expect(ktSymbols.get('SyncPhase')).toMatchObject({ kind: 'enum', exported: true });
    expect(ktSymbols.get('Factory')).toMatchObject({ kind: 'class', exported: true });

    const javaCode = [
      'public static final class HttpUtil {}',
      'protected abstract class BaseClient {}',
      'private enum InternalMode { FAST }',
    ].join('\n');
    const javaSymbols = new Map(extractCodeOutlineFromText('HttpUtil.java', javaCode).symbols.map((s) => [s.name, s]));
    expect(javaSymbols.get('HttpUtil')).toMatchObject({ kind: 'class', exported: true });
    expect(javaSymbols.get('BaseClient')).toMatchObject({ kind: 'class', exported: true });
    expect(javaSymbols.get('InternalMode')).toMatchObject({ kind: 'enum', exported: false });

    const rustCode = [
      'pub fn start() {}',
      'pub(crate) async fn run_loop() {}',
      'fn helper() {}',
      'pub struct Engine;',
      'pub enum Event { Ready }',
      'pub trait Transport {}',
      'pub type BoxError = String;',
      'pub const MAX_FRAMES: usize = 64;',
      'impl Engine {}',
      'impl<T> Wrapper<T> {}',
    ].join('\n');
    const rustSymbols = new Map(extractCodeOutlineFromText('lib.rs', rustCode).symbols.map((s) => [s.name, s]));
    expect(rustSymbols.get('start')).toMatchObject({ kind: 'function', exported: true });
    expect(rustSymbols.get('run_loop')).toMatchObject({ kind: 'function', exported: true });
    expect(rustSymbols.get('helper')).toMatchObject({ kind: 'function', exported: false });
    expect(rustSymbols.get('Engine')).toMatchObject({ kind: 'impl', exported: false });
    expect(extractCodeOutlineFromText('lib.rs', rustCode).symbols.some((s) => s.name === 'Engine' && s.kind === 'struct' && s.exported)).toBe(true);
    expect(rustSymbols.get('Event')).toMatchObject({ kind: 'enum', exported: true });
    expect(rustSymbols.get('Transport')).toMatchObject({ kind: 'trait', exported: true });
    expect(rustSymbols.get('BoxError')).toMatchObject({ kind: 'type', exported: true });
    expect(rustSymbols.get('MAX_FRAMES')).toMatchObject({ kind: 'const', exported: true });
    expect(rustSymbols.get('Wrapper')).toMatchObject({ kind: 'impl', exported: false });

    const pyCode = [
      'def public_task():',
      '    pass',
      'async def fetch_remote():',
      '    pass',
      'def _private_helper():',
      '    pass',
      'class Runner:',
      '    def execute(self):',
      '        pass',
      'class _InternalState:',
      '    pass',
    ].join('\n');
    const pySymbols = new Map(extractCodeOutlineFromText('worker.py', pyCode).symbols.map((s) => [s.name, s]));
    expect(pySymbols.get('public_task')).toMatchObject({ kind: 'function', exported: true });
    expect(pySymbols.get('fetch_remote')).toMatchObject({ kind: 'function', exported: true });
    expect(pySymbols.get('_private_helper')).toMatchObject({ kind: 'function', exported: false });
    expect(pySymbols.get('Runner')).toMatchObject({ kind: 'class', exported: true });
    expect(pySymbols.get('execute')).toMatchObject({ kind: 'function', exported: false });
    expect(pySymbols.get('_InternalState')).toMatchObject({ kind: 'class', exported: false });

    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-multi-'));
    try {
      writeFileSync(join(tmp, 'server.go'), goCode, 'utf8');
      writeFileSync(join(tmp, 'Sync.kt'), ktCode, 'utf8');
      writeFileSync(join(tmp, 'lib.rs'), rustCode, 'utf8');
      writeFileSync(join(tmp, 'worker.py'), pyCode, 'utf8');

      const goHits = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['server.go', 'Sync.kt', 'lib.rs', 'worker.py'],
        query: 'Start',
      });
      expect(goHits.hits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'server.go', name: 'Start', kind: 'method', exported: true }),
          expect.objectContaining({ path: 'lib.rs', name: 'start', kind: 'function', exported: true }),
        ]),
      );

      const ktHits = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['server.go', 'Sync.kt', 'lib.rs', 'worker.py'],
        query: 'syncState',
      });
      expect(ktHits.hits).toEqual([
        expect.objectContaining({ path: 'Sync.kt', name: 'syncState', kind: 'function', exported: false }),
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('searchWorkspaceSymbols outline LRU cache', () => {
  beforeEach(() => {
    readFileCalls.length = 0;
    onBeforeReadFile = null;
  });

  it.each(['ts', 'py'])('searches past the 250-symbol outline preview in .%s files', async (ext) => {
    const rootDir = mkdtempSync(join(tmpdir(), 'osmat-sym-long-'));
    try {
      const file = `many.${ext}`;
      const names = [...Array.from({ length: 250 }, (_, i) => `k${i}`), 'finalPayment', 'finalReceipt'];
      const source = names.map((name) => ext === 'ts' ? `export const ${name} = 1;` : `def ${name}(): pass`).join('\n');
      writeFileSync(join(rootDir, file), source, 'utf8');
      expect(extractCodeOutlineFromText(file, source).symbols).toHaveLength(250);
      const search = (query: string, maxResults = 10) => searchWorkspaceSymbols({ rootDir, relPaths: [file], query, maxResults });
      const first = await search('finalPayment');
      expect(first).toMatchObject({ hits: [{ name: 'finalPayment', line: 251 }], truncated: false });
      expect((await search('k249')).hits).toMatchObject([{ name: 'k249', line: 250 }]);
      expect((await search('finalReceipt')).hits).toMatchObject([{ name: 'finalReceipt', line: 252 }]);
      expect(await search('finalPayment')).toEqual(first);
      expect(await search('final', 1)).toMatchObject({ hits: [{ name: 'finalPayment' }], truncated: true });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reuses cached outlines across repeated searches without re-reading unchanged files', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-cache-hit-'));
    try {
      const filePath = join(tmp, 'service.ts');
      writeFileSync(
        filePath,
        [
          'export class SessionManager {',
          '  handleStart(): boolean { return true; }',
          '}',
        ].join('\n'),
        'utf8',
      );

      const first = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['service.ts'],
        query: 'SessionManager',
      });
      expect(first.hits.map((h) => h.name)).toEqual(['SessionManager', 'SessionManager.handleStart']);
      expect(readFileCalls.filter((p) => p === resolve(filePath))).toHaveLength(1);

      readFileCalls.length = 0;
      const second = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['service.ts'],
        query: 'SessionManager',
      });
      expect(second).toEqual(first);
      expect(readFileCalls).toHaveLength(0);

      const third = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['service.ts'],
        query: 'handleStart',
      });
      expect(third.hits.map((h) => h.name)).toEqual(['SessionManager.handleStart']);
      expect(readFileCalls).toHaveLength(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not cache files that fail the query prefilter on cold searches', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-cache-cold-'));
    try {
      const filePath = join(tmp, 'cold.ts');
      writeFileSync(filePath, 'export function alphaWidget() { return 1; }\n', 'utf8');

      const miss1 = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['cold.ts'],
        query: 'nonexistentToken',
      });
      expect(miss1.hits).toEqual([]);
      expect(readFileCalls).toHaveLength(1);

      const miss2 = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['cold.ts'],
        query: 'nonexistentToken',
      });
      expect(miss2.hits).toEqual([]);
      expect(readFileCalls).toHaveLength(2);

      const hit1 = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['cold.ts'],
        query: 'alphaWidget',
      });
      expect(hit1.hits.map((h) => h.name)).toEqual(['alphaWidget']);
      expect(readFileCalls).toHaveLength(3);

      const hit2 = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['cold.ts'],
        query: 'alphaWidget',
      });
      expect(hit2.hits.map((h) => h.name)).toEqual(['alphaWidget']);
      expect(readFileCalls).toHaveLength(3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('invalidates cached outlines when file size or mtimeMs changes', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-cache-inv-'));
    try {
      const filePath = join(tmp, 'mutable.ts');
      writeFileSync(filePath, 'export function beforeEdit() { return 1; }\n', 'utf8');

      const initial = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['mutable.ts'],
        query: 'beforeEdit',
      });
      expect(initial.hits.map((h) => h.name)).toEqual(['beforeEdit']);

      // Content length change invalidates even on coarse-mtime filesystems.
      writeFileSync(filePath, 'export function afterLongerEdit() { return 2; }\n', 'utf8');
      readFileCalls.length = 0;
      const staleCheck = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['mutable.ts'],
        query: 'beforeEdit',
      });
      expect(staleCheck.hits).toEqual([]);
      expect(readFileCalls).toHaveLength(1);

      const updated = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['mutable.ts'],
        query: 'afterLongerEdit',
      });
      expect(updated.hits.map((h) => h.name)).toEqual(['afterLongerEdit']);

      // Same byte length with advanced mtimeMs also invalidates.
      const prevStat = statSync(filePath);
      writeFileSync(filePath, 'export function afterSameLenEdt() { return 2; }\n', 'utf8');
      const nextTime = new Date(prevStat.mtimeMs + 2_000);
      utimesSync(filePath, nextTime, nextTime);

      readFileCalls.length = 0;
      const sameLenRes = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['mutable.ts'],
        query: 'afterSameLenEdt',
      });
      expect(sameLenRes.hits.map((h) => h.name)).toEqual(['afterSameLenEdt']);
      expect(readFileCalls).toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('drops cached entries when files are deleted or fail the size check', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-cache-del-'));
    try {
      const filePath = join(tmp, 'ephemeral.ts');
      writeFileSync(filePath, 'export function alphaOne() { return 1; }\n', 'utf8');
      const origStat = statSync(filePath);

      const first = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['ephemeral.ts'],
        query: 'alphaOne',
      });
      expect(first.hits.map((h) => h.name)).toEqual(['alphaOne']);

      unlinkSync(filePath);
      const afterDelete = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['ephemeral.ts'],
        query: 'alphaOne',
      });
      expect(afterDelete.hits).toEqual([]);

      // Recreate with identical byte size and mtimeMs to prove the deleted entry was dropped.
      writeFileSync(filePath, 'export function bravoTwo() { return 1; }\n', 'utf8');
      utimesSync(filePath, origStat.atime, origStat.mtime);

      const recreated = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['ephemeral.ts'],
        query: 'bravoTwo',
      });
      expect(recreated.hits.map((h) => h.name)).toEqual(['bravoTwo']);

      // Shrinking to 0 bytes also drops the cached entry.
      writeFileSync(filePath, '', 'utf8');
      const emptied = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['ephemeral.ts'],
        query: 'bravoTwo',
      });
      expect(emptied.hits).toEqual([]);

      writeFileSync(filePath, 'export function deltaSix() { return 1; }\n', 'utf8');
      utimesSync(filePath, origStat.atime, origStat.mtime);
      const afterEmptyRecreate = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['ephemeral.ts'],
        query: 'deltaSix',
      });
      expect(afterEmptyRecreate.hits.map((h) => h.name)).toEqual(['deltaSix']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('isolates cache entries across separate workspaces with identical relative paths', async () => {
    const wsA = mkdtempSync(join(tmpdir(), 'osmat-sym-ws-a-'));
    const wsB = mkdtempSync(join(tmpdir(), 'osmat-sym-ws-b-'));
    try {
      const codeA = 'export function fromWorkspaceA() { return 1; }\n';
      const codeB = 'export function fromWorkspaceB() { return 1; }\n';
      writeFileSync(join(wsA, 'index.ts'), codeA, 'utf8');
      writeFileSync(join(wsB, 'index.ts'), codeB, 'utf8');
      const stA = statSync(join(wsA, 'index.ts'));
      utimesSync(join(wsB, 'index.ts'), stA.atime, stA.mtime);

      const resA = await searchWorkspaceSymbols({ rootDir: wsA, relPaths: ['index.ts'], query: 'fromWorkspace' });
      const resB = await searchWorkspaceSymbols({ rootDir: wsB, relPaths: ['index.ts'], query: 'fromWorkspace' });
      expect(resA.hits.map((h) => h.name)).toEqual(['fromWorkspaceA']);
      expect(resB.hits.map((h) => h.name)).toEqual(['fromWorkspaceB']);
    } finally {
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    }
  });

  it('enforces the 2,000-entry LRU cap and refreshes recency on cache hits', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-cache-lru-'));
    try {
      const totalFiles = 2_001;
      const relPaths: string[] = [];
      for (let i = 0; i < totalFiles; i += 1) {
        const rel = `f_${String(i).padStart(4, '0')}.ts`;
        relPaths.push(rel);
        writeFileSync(join(tmp, rel), `export function fn${String(i).padStart(4, '0')}() { /* lruProbe */ }\n`, 'utf8');
      }

      // Fill the cache to its 2,000-entry cap (prefilter matches lruProbe, 0 symbol hits so no truncation).
      const fill = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: relPaths.slice(0, 2_000),
        query: 'lruProbe',
      });
      expect(fill.hits).toEqual([]);

      // Touch f_0000.ts to refresh its LRU order without hitting disk.
      readFileCalls.length = 0;
      const touchZero = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['f_0000.ts'],
        query: 'fn0000',
      });
      expect(touchZero.hits.map((h) => h.name)).toEqual(['fn0000']);
      expect(readFileCalls).toHaveLength(0);

      // Insert the 2,001st entry, which must evict f_0001.ts (oldest untouched) while retaining f_0000.ts.
      await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['f_2000.ts'],
        query: 'lruProbe',
      });

      readFileCalls.length = 0;
      const check = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['f_0000.ts', 'f_0001.ts', 'f_2000.ts'],
        query: 'fn',
      });
      expect(check.hits.map((h) => h.name)).toEqual(['fn0000', 'fn0001', 'fn2000']);
      expect(readFileCalls).toEqual([resolve(tmp, 'f_0001.ts')]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('invalidates cached outlines when a file is replaced with identical size and preserved mtimeMs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-cache-replace-'));
    try {
      const filePath = join(tmp, 'replaced.ts');
      const stagingPath = join(tmp, 'replaced.ts.tmp');
      const fixedTime = new Date('2025-01-01T00:00:00.000Z');

      writeFileSync(filePath, 'export function alpha() {}\n', 'utf8');
      utimesSync(filePath, fixedTime, fixedTime);
      const beforeStat = statSync(filePath);

      const first = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['replaced.ts'],
        query: 'alpha',
      });
      expect(first.hits.map((h) => h.name)).toEqual(['alpha']);

      // Atomic replacement with identical byte length and preserved mtime (ctimeMs/ino change).
      writeFileSync(stagingPath, 'export function bravo() {}\n', 'utf8');
      utimesSync(stagingPath, fixedTime, fixedTime);
      renameSync(stagingPath, filePath);
      const afterStat = statSync(filePath);
      expect(afterStat.size).toBe(beforeStat.size);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

      readFileCalls.length = 0;
      const staleAlpha = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['replaced.ts'],
        query: 'alpha',
      });
      expect(staleAlpha.hits).toEqual([]);
      expect(readFileCalls).toEqual([resolve(filePath)]);

      const freshBravo = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['replaced.ts'],
        query: 'bravo',
      });
      expect(freshBravo.hits.map((h) => h.name)).toEqual(['bravo']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not cache outlines when the file changes between stat and readFile', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'osmat-sym-cache-race-'));
    try {
      const filePath = join(tmp, 'racy.ts');
      const stagingPath = join(tmp, 'racy.ts.tmp');
      const fixedTime = new Date('2025-01-01T00:00:00.000Z');

      writeFileSync(filePath, 'export function alpha() {}\n', 'utf8');
      utimesSync(filePath, fixedTime, fixedTime);

      onBeforeReadFile = (target) => {
        if (target !== resolve(filePath)) return;
        onBeforeReadFile = null;
        writeFileSync(stagingPath, 'export function bravo() {}\n', 'utf8');
        utimesSync(stagingPath, fixedTime, fixedTime);
        renameSync(stagingPath, filePath);
      };

      const first = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['racy.ts'],
        query: 'bravo',
      });
      expect(first.hits.map((h) => h.name)).toEqual(['bravo']);
      expect(readFileCalls).toEqual([resolve(filePath)]);

      // Second search must re-read from disk because the racy first read was not cached.
      readFileCalls.length = 0;
      const second = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['racy.ts'],
        query: 'bravo',
      });
      expect(second.hits.map((h) => h.name)).toEqual(['bravo']);
      expect(readFileCalls).toEqual([resolve(filePath)]);

      // Third search hits the cache written by the stable second read.
      readFileCalls.length = 0;
      const third = await searchWorkspaceSymbols({
        rootDir: tmp,
        relPaths: ['racy.ts'],
        query: 'bravo',
      });
      expect(third.hits.map((h) => h.name)).toEqual(['bravo']);
      expect(readFileCalls).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

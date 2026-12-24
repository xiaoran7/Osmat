import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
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

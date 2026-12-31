import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessDecision, WorkspaceOperations } from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SkillsRegistry,
  dispatchExtendedProductionTool,
  extractRegexCodeOutline,
  isCodeOutlinePath,
  matchesSymbolQueryPrefilter,
  splitSymbolQueryTokens,
} from '../src/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const MOCK_DECISION: HarnessDecision = {
  requestedMode: 'pi-sovereign',
  resolvedMode: 'pi-sovereign',
  executionPlane: 'workstation-remote',
  recommendedEffort: 'medium',
  activeTools: ['code_outline', 'symbol_search'],
  deferredTools: [],
  enabledGuards: [],
  selfCompactionEnabled: false,
  hashlineEnabled: false,
  rationale: ['test'],
  cacheStrategy: 'transcript-incremental-system',
};

function makeToolCall(id: string, name: string, input: Record<string, unknown>) {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function createMemWorkspace(files: Record<string, string>): WorkspaceOperations {
  const map = new Map(Object.entries(files));
  return {
    rootDir: '/mock-ws',
    async listFiles() {
      return [...map.keys()].map((path) => ({
        path,
        sizeBytes: map.get(path)!.length,
        isDir: false,
        updatedAt: '2026-12-24T00:00:00Z',
      }));
    },
    async readFile({ path }) {
      const content = map.get(path);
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
          error: 'ENOENT',
        };
      }
      const totalLines = content.length === 0 ? 0 : content.split('\n').length;
      return {
        ok: true,
        path,
        content,
        totalLines,
        returnedLines: totalLines,
        startLine: 1,
        endLine: totalLines,
        truncated: false,
        lineEnding: 'LF',
        readToken: 'tok_1',
      };
    },
    async writeFile({ path }) {
      return { ok: false, path, bytesWritten: 0, created: false, lineEnding: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, nextReadToken: '' };
    },
    async editFile({ path }) {
      return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, nextReadToken: '' };
    },
    async deleteFile({ path }) {
      return { ok: false, path, existedBefore: false, beforeContent: '' };
    },
    async execShell({ command }) {
      return { ok: false, command, exitCode: 1, stdout: '', stderr: '', durationMs: 0, truncated: false, timedOut: false, treeKilled: false, windowsHideApplied: false };
    },
  };
}

describe('isomorphic code-outline & token prefilter', () => {
  it('distinguishes Rust const functions from ordinary constants', () => {
    const { symbols } = extractRegexCodeOutline('power.rs', [
      'pub const RESUME: u32 = 7;',
      'pub const fn is_resume(event: u32) -> bool { event == RESUME }',
      'const unsafe fn read_raw() -> u32 { 0 }',
    ].join('\n'));
    expect(symbols).toMatchObject([
      { name: 'RESUME', kind: 'const', line: 1, exported: true },
      { name: 'is_resume', kind: 'function', line: 2, exported: true },
      { name: 'read_raw', kind: 'function', line: 3, exported: false },
    ]);
  });

  it('splits dotted queries into lowercased tokens and prefilters text accurately', () => {
    expect(splitSymbolQueryTokens('AuthService.verify')).toEqual(['authservice', 'verify']);
    expect(splitSymbolQueryTokens('  ProductRunRegistry.pruneRecentFinished  ')).toEqual([
      'productrunregistry',
      'prunerecentfinished',
    ]);
    expect(splitSymbolQueryTokens('   ')).toEqual([]);
    expect(splitSymbolQueryTokens('.')).toEqual(['.']);

    const tsText = 'export class AuthService {\n  verify(token: string) { return true; }\n}\n';
    expect(matchesSymbolQueryPrefilter(tsText, 'AuthService.verify')).toBe(true);
    expect(matchesSymbolQueryPrefilter(tsText, 'AuthService.missing')).toBe(false);
    expect(matchesSymbolQueryPrefilter(tsText, '')).toBe(false);

    expect(isCodeOutlinePath('src/server.go')).toBe(true);
    expect(isCodeOutlinePath('AndroidRunRegistry.kt')).toBe(true);
    expect(isCodeOutlinePath('README.md')).toBe(false);
  });

  it('extracts AndroidRunRegistry.kt declarations via harness code_outline fallback', async () => {
    const relKt = 'apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/keepalive/AndroidRunRegistry.kt';
    const rawKt = readFileSync(resolve(REPO_ROOT, relKt), 'utf8');
    const workspace = createMemWorkspace({ [relKt]: rawKt });

    const res = await dispatchExtendedProductionTool({
      call: makeToolCall('tc_1', 'code_outline', { path: relKt }),
      decision: MOCK_DECISION,
      workspace,
      memoryStore: new DeclarativeMemoryStore(),
      skillsRegistry: new SkillsRegistry(),
    });
    expect(res?.toolStatus).toBe('completed');
    const parsed = JSON.parse(res!.content) as {
      ok: boolean;
      language: string;
      symbols: Array<{ name: string; kind: string; exported?: boolean }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.language).toBe('kt');

    const byName = new Map(parsed.symbols.map((s) => [s.name, s]));
    for (const cls of [
      'BufferedRunEvent',
      'ApprovalDecision',
      'PendingApproval',
      'ResolveApprovalResult',
      'SubscriptionResult',
    ]) {
      expect(byName.get(cls)).toMatchObject({ name: cls, kind: 'class', exported: true });
    }
    expect(byName.get('close')).toMatchObject({ name: 'close', kind: 'function', exported: true });
    for (const fnName of [
      'publishEventInternal',
      'cancelEntryExecution',
      'clearPendingApproval',
      'finishRun',
      'dismissApprovalNotification',
      'findActiveEntryLocked',
      'pruneRecentFinishedLocked',
    ]) {
      expect(byName.get(fnName)).toMatchObject({ name: fnName, kind: 'function', exported: false });
    }
  });

  it('extracts Kotlin extension function names without their receivers and preserves ordinary declarations', () => {
    const source = [
      'internal fun JsonElement?.asJsonObjectOrNull() = this as? JsonObject',
      'fun State.activeTopics() = topics',
      'data class State(val topics: List<String>)',
      'private fun reset() {}',
    ].join('\n');
    expect(extractRegexCodeOutline('State.kt', source).symbols).toMatchObject([
      { name: 'asJsonObjectOrNull', kind: 'function', line: 1, exported: false },
      { name: 'activeTopics', kind: 'function', line: 2, exported: true, signature: 'fun State.activeTopics() = topics' },
      { name: 'State', kind: 'class', line: 3, exported: true },
      { name: 'reset', kind: 'function', line: 4, exported: false },
    ]);
    expect(extractRegexCodeOutline('State.java', 'public final class State {}').symbols).toMatchObject([
      { name: 'State', kind: 'class', exported: true },
    ]);
  });

  it('finds declarations beyond the outline preview in fallback symbol_search', async () => {
    const source = [...Array.from({ length: 250 }, (_, i) => `def k${i}(): pass`), 'def finalPayment(): pass'].join('\n');
    expect(extractRegexCodeOutline('payments.py', source).symbols).toHaveLength(250);
    const result = await dispatchExtendedProductionTool({
      call: makeToolCall('tc_late', 'symbol_search', { query: 'payment', maxResults: 10 }),
      decision: MOCK_DECISION,
      workspace: createMemWorkspace({ 'payments.py': source }),
      memoryStore: new DeclarativeMemoryStore(),
      skillsRegistry: new SkillsRegistry(),
    });
    expect(JSON.parse(result!.content)).toMatchObject({ hits: [{ name: 'finalPayment', line: 251 }], truncated: false });
  });

  it('supports Go, Kotlin, Rust, and Python in harness fallback code_outline and symbol_search', async () => {
    const files: Record<string, string> = {
      'server.go': [
        'package server',
        'func (s *Server) Start() error { return nil }',
        'func (s Server) stop() {}',
      ].join('\n'),
      'Sync.kt': 'internal suspend fun syncState() {}\n',
      'lib.rs': 'pub fn boot_engine() {}\nfn internal_step() {}\n',
      'worker.py': [
        'def run_job():',
        '    pass',
        'def _hidden():',
        '    pass',
        'class Worker:',
        '    def step(self):',
        '        pass',
      ].join('\n'),
    };
    const workspace = createMemWorkspace(files);
    const memoryStore = new DeclarativeMemoryStore();
    const skillsRegistry = new SkillsRegistry();

    const goSearch = await dispatchExtendedProductionTool({
      call: makeToolCall('tc_go', 'symbol_search', { query: 'Start' }),
      decision: MOCK_DECISION,
      workspace,
      memoryStore,
      skillsRegistry,
    });
    expect(goSearch?.toolStatus).toBe('completed');
    expect(JSON.parse(goSearch!.content).hits).toEqual([
      expect.objectContaining({ path: 'server.go', name: 'Start', kind: 'method', exported: true }),
    ]);

    const ktSearch = await dispatchExtendedProductionTool({
      call: makeToolCall('tc_kt', 'symbol_search', { query: 'syncState' }),
      decision: MOCK_DECISION,
      workspace,
      memoryStore,
      skillsRegistry,
    });
    expect(JSON.parse(ktSearch!.content).hits).toEqual([
      expect.objectContaining({ path: 'Sync.kt', name: 'syncState', kind: 'function', exported: false }),
    ]);

    const rsSearch = await dispatchExtendedProductionTool({
      call: makeToolCall('tc_rs', 'symbol_search', { query: 'boot_engine' }),
      decision: MOCK_DECISION,
      workspace,
      memoryStore,
      skillsRegistry,
    });
    expect(JSON.parse(rsSearch!.content).hits).toEqual([
      expect.objectContaining({ path: 'lib.rs', name: 'boot_engine', kind: 'function', exported: true }),
    ]);

    const pyOutline = extractRegexCodeOutline('worker.py', files['worker.py']!);
    const pyByName = new Map(pyOutline.symbols.map((s) => [s.name, s]));
    expect(pyByName.get('run_job')?.exported).toBe(true);
    expect(pyByName.get('_hidden')?.exported).toBe(false);
    expect(pyByName.get('Worker')?.exported).toBe(true);
    expect(pyByName.get('step')?.exported).toBe(false);
  });
});

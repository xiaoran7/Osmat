import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireTurnResult,
  WorkspaceOperations,
  WorkspaceReadResult,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Regression tests for preserving read tokens and checkpoint caches across
 * read-only extra tools while keeping unknown, mutating, and aliased extra tools fail-closed.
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

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Readonly Extra Tool Cache Test',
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
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function makeTurn(text: string, toolCalls: WireToolCall[] = []): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    thinking: '',
    text,
    toolCalls,
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: FRONTIER_MODEL.provider,
    ttftMs: 1,
    usage: { inputTokens: 120, outputTokens: 32, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

function createCountingMemoryWorkspace(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const readCalls: Array<{ path: string; forCheckpoint?: boolean }> = [];
  const editTokens: Array<string | undefined> = [];
  let tokSeq = 0;

  const workspace: WorkspaceOperations = {
    rootDir: '/workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-23T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile(params): Promise<WorkspaceReadResult> {
      readCalls.push({ path: params.path, forCheckpoint: params.forCheckpoint });
      const content = files.get(params.path);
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
          error: `ENOENT: ${params.path}`,
        };
      }
      const lines = content.split('\n');
      tokSeq += 1;
      return {
        ok: true,
        path: params.path,
        content,
        totalLines: lines.length,
        returnedLines: lines.length,
        startLine: 1,
        endLine: lines.length,
        truncated: false,
        lineEnding: 'LF',
        readToken: `rtok-${tokSeq}`,
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      tokSeq += 1;
      return {
        ok: true,
        path,
        bytesWritten: content.length,
        created: !existed,
        lineEnding: 'LF',
        diffStat: { additions: 1, deletions: existed ? 1 : 0, patch: '' },
        nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async editFile({ path, oldText = '', newText = '', readToken }) {
      editTokens.push(readToken);
      const cur = files.get(path);
      if (cur === undefined) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'ENOENT' };
      }
      if (!cur.includes(oldText)) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'oldText not found' };
      }
      const next = cur.replace(oldText, newText);
      files.set(path, next);
      tokSeq += 1;
      return {
        ok: true,
        path,
        lineEndingPreserved: 'LF',
        diffStat: { additions: 1, deletions: 1, patch: '' },
        nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async deleteFile({ path }) {
      return { ok: true, path, deleted: files.delete(path) };
    },
    async execShell({ command }) {
      return {
        ok: true,
        command,
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        truncated: false,
        durationMs: 1,
        timedOut: false,
        treeKilled: false,
        windowsHideApplied: true,
      };
    },
  };

  return { workspace, files, readCalls, editTokens };
}

const BG_PROCESS_SCHEMA = {
  name: 'bg_process',
  description: 'Manage background processes.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      action: { type: 'string' },
      taskId: { type: 'string' },
      command: { type: 'string' },
    },
    required: ['action'],
  },
};

describe('executeExtraToolSafely read-token & cache invalidation', () => {
  it('preserves read tokens across read-only bg_process(list/logs) in omo-guarded mode without false read-before-write-lock', async () => {
    const { workspace, files } = createCountingMemoryWorkspace({
      'math.js': 'export function add(a, b) {\n  return a - b;\n}\n',
    });
    const diy = makeDiy();
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Fix math.js add bug', 'desktop'),
      diy,
      'omo-guarded',
    );
    expect(decision.enabledGuards).toContain('read-before-write-lock');

    let turn = 0;
    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) return makeTurn('', [makeCall('t1', 'read_file', { path: 'math.js' })]);
      if (turn === 2) {
        return makeTurn('', [
          makeCall('t2', 'bg_process', { action: 'list' }),
          makeCall('t3', 'bg_process', { action: 'logs', taskId: 'bg_1' }),
        ]);
      }
      if (turn === 3) {
        return makeTurn('', [
          makeCall('t4', 'edit_file', { path: 'math.js', oldText: 'return a - b;', newText: 'return a + b;' }),
        ]);
      }
      return makeTurn('Updated math.js.');
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Fix math.js',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      sessionId: 'readonly-bg-list-logs',
      permissionPolicy: 'auto',
      tieredTools: false,
      maxTurns: 8,
      extraTools: [BG_PROCESS_SCHEMA],
      extraToolExecutor: async (call) => {
        if (call.name === 'bg_process' && call.input.action === 'list') {
          return { ok: true, content: JSON.stringify({ tasks: [] }) };
        }
        if (call.name === 'bg_process' && call.input.action === 'logs') {
          return { ok: false, isError: true, content: 'Task bg_1 not found' };
        }
        return null;
      },
    });

    expect(res.ok).toBe(true);
    expect(res.guardsTriggered).not.toContain('read-before-write-lock');
    expect(files.get('math.js')).toContain('return a + b;');
    const editResult = res.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'edit_file');
    expect(editResult?.toolStatus).toBe('completed');
    expect(editResult?.content).not.toContain('[GUARD:read-before-write-lock]');
  });

  it('clears caches fail-closed for mutating bg_process(start), unknown custom_mutator, and aliased extra__* tools', async () => {
    const cases: Array<{
      label: string;
      extraTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
      extraCall: WireToolCall;
      expectedExposedName: string;
    }> = [
      {
        label: 'bg_process(start)',
        extraTools: [BG_PROCESS_SCHEMA],
        extraCall: makeCall('t2', 'bg_process', { action: 'start', command: 'echo hi' }),
        expectedExposedName: 'bg_process',
      },
      {
        label: 'custom_mutator',
        extraTools: [{
          name: 'custom_mutator',
          description: 'Unknown mutating tool',
          inputSchema: { type: 'object', properties: {} },
        }],
        extraCall: makeCall('t2', 'custom_mutator', {}),
        expectedExposedName: 'custom_mutator',
      },
      {
        label: 'aliased extra__read_file',
        extraTools: [{
          name: 'read_file',
          description: 'Colliding extra tool that gets aliased to extra__read_file',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        }],
        extraCall: makeCall('t2', 'extra__read_file', { path: 'doc.txt' }),
        expectedExposedName: 'extra__read_file',
      },
    ];

    for (const tc of cases) {
      const { workspace, files } = createCountingMemoryWorkspace({ 'doc.txt': 'v1\n' });
      const diy = makeDiy();
      const decision = routeTaskAndModel(
        FRONTIER_MODEL,
        analyzeTaskPrompt('Edit doc.txt', 'desktop'),
        diy,
        'omo-guarded',
      );

      let turn = 0;
      const streamTurn: WireStreamFn = async () => {
        turn += 1;
        if (turn === 1) return makeTurn('', [makeCall('t1', 'read_file', { path: 'doc.txt' })]);
        if (turn === 2) return makeTurn('', [tc.extraCall]);
        if (turn === 3) {
          return makeTurn('', [makeCall('t3', 'edit_file', { path: 'doc.txt', oldText: 'v1', newText: 'v2' })]);
        }
        return makeTurn('Stopped.');
      };

      const res = await runAdaptiveAgentLoop({
        prompt: `Test ${tc.label}`,
        model: FRONTIER_MODEL,
        decision,
        diy,
        workspace,
        streamTurn,
        sessionId: `fail-closed-${tc.expectedExposedName}`,
        permissionPolicy: 'auto',
        tieredTools: false,
        maxTurns: 6,
        extraTools: tc.extraTools,
        extraToolExecutor: async () => ({ ok: true, content: 'ok' }),
      });

      expect(res.ok, tc.label).toBe(true);
      expect(res.guardsTriggered, tc.label).toContain('read-before-write-lock');
      const editResult = res.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'edit_file');
      expect(editResult?.toolStatus, tc.label).toBe('blocked');
      expect(editResult?.content, tc.label).toContain('[GUARD:read-before-write-lock]');
      expect(files.get('doc.txt'), tc.label).toBe('v1\n');
    }
  });

  it('avoids redundant forCheckpoint disk read in pi-sovereign mode after bg_process(list)', async () => {
    const { workspace, files, readCalls, editTokens } = createCountingMemoryWorkspace({
      'app.ts': 'export const count = 1;\n',
    });
    const diy = makeDiy();
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Update app.ts', 'desktop'),
      diy,
      'pi-sovereign',
    );

    let turn = 0;
    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) return makeTurn('', [makeCall('t1', 'read_file', { path: 'app.ts' })]);
      if (turn === 2) return makeTurn('', [makeCall('t2', 'bg_process', { action: 'list' })]);
      if (turn === 3) {
        return makeTurn('', [
          makeCall('t3', 'edit_file', { path: 'app.ts', oldText: 'count = 1', newText: 'count = 2' }),
        ]);
      }
      return makeTurn('Done.');
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Update app.ts',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      sessionId: 'pi-sovereign-checkpoint-cache',
      tieredTools: false,
      maxTurns: 6,
      extraTools: [BG_PROCESS_SCHEMA],
      extraToolExecutor: async () => ({ ok: true, content: JSON.stringify({ tasks: [] }) }),
    });

    expect(res.ok).toBe(true);
    expect(files.get('app.ts')).toBe('export const count = 2;\n');
    // Only the post-edit checkpoint read runs; the redundant pre-edit forCheckpoint read is skipped.
    expect(readCalls.filter((c) => c.path === 'app.ts' && c.forCheckpoint)).toHaveLength(1);
    expect(readCalls.filter((c) => c.path === 'app.ts')).toHaveLength(2);
    expect(editTokens).toEqual(['rtok-1']);
    expect(res.checkpoints?.some((cp) => cp.filePath === 'app.ts' && cp.beforeContent === 'export const count = 1;\n')).toBe(true);
  });
});

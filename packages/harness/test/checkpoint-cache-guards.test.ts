import { describe, expect, it } from 'vitest';
import type {
  FileCheckpointRecord,
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
  WorkspaceReadResult,
} from '@osmat/protocol';
import {
  MAX_CHECKPOINT_CACHE_CHARS,
  analyzeTaskPrompt,
  dispatchWorkspaceOrCodemodeTool,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Regression tests for targeted cache invalidation and checkpoint truncation guards.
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
    profileName: 'Cache & Checkpoint Guard Test',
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
    forcedGuards: ['read-before-write-lock'],
    enabledPlugins: [],
    ...overrides,
  };
}

function makeDecision(enabledGuards: string[] = ['read-before-write-lock']) {
  const diy = makeDiy({ forcedGuards: enabledGuards });
  const base = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Update workspace files safely', 'desktop'), diy, 'pi-sovereign');
  return { ...base, enabledGuards };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function makeTurn(text: string, toolCalls: WireToolCall[] = []): WireTurnResult {
  return {
    ok: true,
    protocolUsed: FRONTIER_MODEL.preferredWireApi,
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    text,
    thinking: '',
    toolCalls,
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: FRONTIER_MODEL.provider,
    ttftMs: 1,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

function createMemoryWorkspace(
  seed: Record<string, string> = {},
  readOverride?: (params: { path: string; offsetLine?: number; limitLines?: number; forCheckpoint?: boolean }) => WorkspaceReadResult | undefined,
) {
  const files = new Map<string, string>(Object.entries(seed));
  let tokSeq = 0;

  const workspace: WorkspaceOperations = {
    rootDir: '/test-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-23T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile(params) {
      const overridden = readOverride?.(params);
      if (overridden) return overridden;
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
          error: `ENOENT: "${params.path}"`,
        };
      }
      const allLines = content.split('\n');
      const startIdx = Math.max(0, (params.offsetLine ?? 1) - 1);
      const limit = params.limitLines ?? 200;
      const slice = allLines.slice(startIdx, startIdx + limit);
      const joined = slice.join('\n');
      const truncated = startIdx + slice.length < allLines.length;
      tokSeq += 1;
      return {
        ok: true,
        path: params.path,
        content: joined,
        totalLines: allLines.length,
        returnedLines: slice.length,
        startLine: startIdx + 1,
        endLine: startIdx + slice.length,
        truncated,
        ...(truncated ? { nextOffsetLine: startIdx + slice.length + 1 } : {}),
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
    async editFile({ path, oldText = '', newText = '' }) {
      const prev = files.get(path);
      if (prev === undefined) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'ENOENT' };
      }
      if (!prev.includes(oldText)) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'oldText not found' };
      }
      const next = prev.replace(oldText, newText);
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

  return { workspace, files };
}

describe('targeted cache invalidation and checkpoint truncation guards', () => {
  it('clears parent caches after writable delegate_subagent and records subagent edits as beforeContent', async () => {
    const { workspace, files } = createMemoryWorkspace({ 'notes.txt': 'v1-initial' });
    const diy = makeDiy();
    const decision = makeDecision(['read-before-write-lock']);
    let parentTurn = 0;
    let subTurn = 0;

    const streamTurn: WireStreamFn = async (req: WireTurnRequest) => {
      const firstUser = req.messages.find((m) => m.role === 'user')?.content ?? '';
      if (firstUser.includes('SUBAGENT_WRITE_NOTES')) {
        subTurn += 1;
        if (subTurn === 1) {
          return makeTurn('', [
            makeCall('sub-1', 'read_file', { path: 'notes.txt' }),
            makeCall('sub-2', 'write_file', { path: 'notes.txt', content: 'v2-from-subagent' }),
          ]);
        }
        return makeTurn('Subagent updated notes.txt.');
      }

      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurn('', [makeCall('p-1', 'read_file', { path: 'notes.txt' })]);
      }
      if (parentTurn === 2) {
        return makeTurn('', [
          makeCall('p-2', 'delegate_subagent', { role: 'Writer', task: 'SUBAGENT_WRITE_NOTES', readonly: false }),
        ]);
      }
      if (parentTurn === 3) {
        // Attempt write_file without re-reading; must be blocked by read-before-write-lock.
        return makeTurn('', [makeCall('p-3', 'write_file', { path: 'notes.txt', content: 'v3-parent' })]);
      }
      if (parentTurn === 4) {
        // Re-read then write; checkpoint must capture v2-from-subagent as beforeContent.
        return makeTurn('', [
          makeCall('p-4', 'read_file', { path: 'notes.txt' }),
          makeCall('p-5', 'write_file', { path: 'notes.txt', content: 'v3-parent' }),
        ]);
      }
      return makeTurn('Parent finished updating notes.txt.');
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read notes.txt, delegate writable update, then update again.',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      sessionId: 'subagent-cache-test',
      tieredTools: false,
      maxTurns: 8,
    });

    expect(res.ok).toBe(true);
    expect(res.guardsTriggered).toContain('read-before-write-lock');
    expect(files.get('notes.txt')).toBe('v3-parent');
    const parentCp = res.checkpoints.at(-1);
    expect(parentCp).toBeDefined();
    expect(parentCp?.filePath).toBe('notes.txt');
    expect(parentCp?.beforeContent).toBe('v2-from-subagent');
    expect(parentCp?.afterContent).toBe('v3-parent');
  });

  it('clears lastKnownContentByPath and readTokensByPath after termux_exec, exec_shell, and codemode', async () => {
    const { workspace, files } = createMemoryWorkspace({ 'a.txt': 'v1' });
    const decision = makeDecision(['read-before-write-lock']);
    const readTokens = new Map<string, string>();
    const lastKnown = new Map<string, string>();

    // Seed caches via read_file
    const r1 = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c1', 'read_file', { path: 'a.txt' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(r1.isError).toBe(false);
    expect(readTokens.has('a.txt')).toBe(true);
    expect(lastKnown.get('a.txt')).toBe('v1');

    // termux_exec mutates disk via host handler
    const termuxOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c2', 'termux_exec', { command: 'echo v2 > a.txt' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
      hostHandlers: {
        execTermux: async () => {
          files.set('a.txt', 'v2-termux');
          return { ok: true, engine: 'termux', exitCode: 0, stdout: 'done', stderr: '' };
        },
      },
    });
    expect(termuxOut.isError).toBe(false);
    expect(readTokens.size).toBe(0);
    expect(lastKnown.size).toBe(0);

    // Re-seed then run exec_shell
    await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c3', 'read_file', { path: 'a.txt' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(readTokens.has('a.txt')).toBe(true);
    await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c4', 'exec_shell', { command: 'echo hi' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(readTokens.size).toBe(0);
    expect(lastKnown.size).toBe(0);

    // Re-seed then run codemode
    await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c5', 'read_file', { path: 'a.txt' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(readTokens.has('a.txt')).toBe(true);
    await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('c6', 'codemode', { code: 'return 1;' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
      codemodeRunner: async () => ({ ok: true, engine: 'quickjs-wasi', finalOutput: '1', consoleLogs: [], journal: [] }),
    });
    expect(readTokens.size).toBe(0);
    expect(lastKnown.size).toBe(0);
  });

  it('clears caches and read tokens after extraToolExecutor runs a custom tool', async () => {
    const { workspace, files } = createMemoryWorkspace({ 'doc.txt': 'v1' });
    const diy = makeDiy();
    const decision = makeDecision(['read-before-write-lock']);
    let turn = 0;

    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) {
        return makeTurn('', [makeCall('t1', 'read_file', { path: 'doc.txt' })]);
      }
      if (turn === 2) {
        return makeTurn('', [makeCall('t2', 'custom_mutator', {})]);
      }
      if (turn === 3) {
        // Must be blocked by read-before-write-lock because custom_mutator cleared readTokensByPath.
        return makeTurn('', [makeCall('t3', 'write_file', { path: 'doc.txt', content: 'v3' })]);
      }
      if (turn === 4) {
        return makeTurn('', [
          makeCall('t4', 'read_file', { path: 'doc.txt' }),
          makeCall('t5', 'write_file', { path: 'doc.txt', content: 'v3' }),
        ]);
      }
      return makeTurn('Done.');
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run custom tool then update doc.txt.',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      sessionId: 'extra-tool-cache-test',
      tieredTools: false,
      maxTurns: 8,
      extraTools: [{
        name: 'custom_mutator',
        description: 'Mutates doc.txt out-of-band.',
        inputSchema: { type: 'object', properties: {} },
      }],
      extraToolExecutor: async (call) => {
        if (call.name !== 'custom_mutator') return null;
        files.set('doc.txt', 'v2-custom');
        return { ok: true, content: 'mutated' };
      },
    });

    expect(res.ok).toBe(true);
    expect(res.guardsTriggered).toContain('read-before-write-lock');
    expect(res.checkpoints.at(-1)?.beforeContent).toBe('v2-custom');
    expect(res.checkpoints.at(-1)?.afterContent).toBe('v3');
  });

  it('blocks write_file on binary/non-ENOENT preRead errors and never emits existedBefore: false', async () => {
    const binaryError = (path: string): WorkspaceReadResult => ({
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
      error: `File "${path}" appears to be binary (contains NUL bytes) and cannot be read as UTF-8 text.`,
    });

    const { workspace, files } = createMemoryWorkspace({ 'image.bin': '\x00\x01\x02' }, ({ path }) => binaryError(path));

    // With read-before-write-lock enabled: must block overwrite.
    const blocked = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('w1', 'write_file', { path: 'image.bin', content: 'corrupted' }),
      decision: makeDecision(['read-before-write-lock']),
      workspace,
      readTokensByPath: new Map(),
      lastKnownContentByPath: new Map(),
    });
    expect(blocked.toolStatus).toBe('blocked');
    expect(blocked.guardTriggered).toBe('read-before-write-lock');
    expect(files.get('image.bin')).toBe('\x00\x01\x02');

    // With read-before-write-lock disabled: skips checkpoint instead of emitting existedBefore: false.
    const unguarded = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('w2', 'write_file', { path: 'image.bin', content: 'replacement' }),
      decision: makeDecision([]),
      workspace,
      readTokensByPath: new Map(),
      lastKnownContentByPath: new Map(),
    });
    expect(unguarded.toolStatus).toBe('completed');
    expect(unguarded.checkpoint).toBeUndefined();
    const payload = JSON.parse(unguarded.content) as { checkpointId: string | null; checkpointSkippedReason?: string };
    expect(payload.checkpointId).toBeNull();
    expect(payload.checkpointSkippedReason).toBe('pre_read_unavailable');
  });

  it('skips edit_file checkpoint instead of persisting empty afterContent when postRead is truncated or oversized', async () => {
    const readTokens = new Map<string, string>([['big.txt', 'rtok-1']]);
    const lastKnown = new Map<string, string>([['big.txt', 'hello']]);

    // Case 1: postRead.truncated === true
    const truncatedWs = createMemoryWorkspace({ 'big.txt': 'hello' }, ({ path, forCheckpoint }) => {
      if (forCheckpoint) {
        return {
          ok: true,
          path,
          content: '',
          totalLines: 0,
          returnedLines: 0,
          startLine: 1,
          endLine: 0,
          truncated: true,
          lineEnding: 'LF',
          readToken: 'rtok-2',
        };
      }
      return undefined;
    });

    const outTrunc = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('e1', 'edit_file', { path: 'big.txt', oldText: 'hello', newText: 'expanded' }),
      decision: makeDecision(['read-before-write-lock']),
      workspace: truncatedWs.workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(outTrunc.toolStatus).toBe('completed');
    expect(outTrunc.checkpoint).toBeUndefined();
    expect(lastKnown.has('big.txt')).toBe(false);
    const truncPayload = JSON.parse(outTrunc.content) as { checkpointId: string | null; checkpointSkippedReason?: string };
    expect(truncPayload.checkpointId).toBeNull();
    expect(truncPayload.checkpointSkippedReason).toBe('file_exceeds_8mib_checkpoint_limit');

    // Case 2: postRead returns untruncated string larger than MAX_CHECKPOINT_CACHE_CHARS
    const oversizedContent = 'x'.repeat(MAX_CHECKPOINT_CACHE_CHARS + 16);
    const oversizedWs = createMemoryWorkspace({ 'huge.txt': 'hello' }, ({ path, forCheckpoint }) => {
      if (forCheckpoint) {
        return {
          ok: true,
          path,
          content: oversizedContent,
          totalLines: 1,
          returnedLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
          lineEnding: 'LF',
          readToken: 'rtok-3',
        };
      }
      return undefined;
    });
    const readTokens2 = new Map<string, string>([['huge.txt', 'rtok-1']]);
    const lastKnown2 = new Map<string, string>([['huge.txt', 'hello']]);
    const outHuge = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('e2', 'edit_file', { path: 'huge.txt', oldText: 'hello', newText: 'world' }),
      decision: makeDecision(['read-before-write-lock']),
      workspace: oversizedWs.workspace,
      readTokensByPath: readTokens2,
      lastKnownContentByPath: lastKnown2,
    });
    expect(outHuge.toolStatus).toBe('completed');
    expect(outHuge.checkpoint).toBeUndefined();
    expect(lastKnown2.has('huge.txt')).toBe(false);
    const hugePayload = JSON.parse(outHuge.content) as { checkpointId: string | null; checkpointSkippedReason?: string };
    expect(hugePayload.checkpointId).toBeNull();
    expect(hugePayload.checkpointSkippedReason).toBe('file_exceeds_8mib_checkpoint_limit');
  });

  it('bounds read_file cache to 8 MiB and propagates evictions from concurrent readonly prefetch batches', async () => {
    // Part 1: Direct oversized read_file evicts prior cached snapshot and refuses to cache > 8 MiB
    const oversized = 'a'.repeat(MAX_CHECKPOINT_CACHE_CHARS + 1);
    const lastKnown = new Map<string, string>([['large.txt', 'old-small-content']]);
    const readTokens = new Map<string, string>();
    const oversizedWs = createMemoryWorkspace({ 'large.txt': oversized });

    const rOversized = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('r1', 'read_file', { path: 'large.txt' }),
      decision: makeDecision(['read-before-write-lock']),
      workspace: oversizedWs.workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(rOversized.isError).toBe(false);
    expect(readTokens.has('large.txt')).toBe(true);
    expect(lastKnown.has('large.txt')).toBe(false);

    // Part 2: Concurrent prefetch batch with partial read_file evicts stale lastKnownContentByPath
    const { workspace, files } = createMemoryWorkspace({ 'target.txt': 'line1-v1\nline2-v1' });
    const diy = makeDiy();
    const decision = makeDecision(['read-before-write-lock']);
    let turn = 0;

    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) {
        // Full read caches 'line1-v1\nline2-v1'
        return makeTurn('', [makeCall('p1', 'read_file', { path: 'target.txt' })]);
      }
      if (turn === 2) {
        // External edit happens before a concurrent read-only prefetch batch (2+ readonly tools)
        files.set('target.txt', 'line1-v2\nline2-v2');
        return makeTurn('', [
          makeCall('p2', 'read_file', { path: 'target.txt', offsetLine: 2, limitLines: 1 }),
          makeCall('p3', 'list_files', {}),
        ]);
      }
      if (turn === 3) {
        // Write must NOT use stale 'line1-v1\nline2-v1'; it must preRead fresh 'line1-v2\nline2-v2'
        return makeTurn('', [makeCall('p4', 'write_file', { path: 'target.txt', content: 'line1-v3\nline2-v3' })]);
      }
      return makeTurn('Updated target.txt.');
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read target.txt, prefetch partial slice, then write.',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      sessionId: 'prefetch-evict-test',
      tieredTools: false,
      maxTurns: 6,
    });

    expect(res.ok).toBe(true);
    const cp = res.checkpoints.at(-1);
    expect(cp).toBeDefined();
    expect(cp?.beforeContent).toBe('line1-v2\nline2-v2');
    expect(cp?.afterContent).toBe('line1-v3\nline2-v3');
  });

  it('invalidates caches in finally when exec_shell or termux_exec throws and restores codemode Map prototype methods cleanly', async () => {
    const { workspace } = createMemoryWorkspace({ 'a.txt': 'v1' });
    const decision = makeDecision(['read-before-write-lock']);
    const readTokens = new Map<string, string>();
    const lastKnown = new Map<string, string>();

    // 1. exec_shell throwing mid-execution must still clear both caches
    await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('t-r1', 'read_file', { path: 'a.txt' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(readTokens.has('a.txt')).toBe(true);
    expect(lastKnown.get('a.txt')).toBe('v1');

    const throwingShellWorkspace: WorkspaceOperations = {
      ...workspace,
      async execShell() {
        throw new Error('simulated shell abort after disk mutation');
      },
    };
    const shellErrOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('t-sh', 'exec_shell', { command: 'echo mutate > a.txt' }),
      decision,
      workspace: throwingShellWorkspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(shellErrOut.isError).toBe(true);
    expect(readTokens.size).toBe(0);
    expect(lastKnown.size).toBe(0);

    // 2. termux_exec throwing mid-execution must still clear both caches
    await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('t-r2', 'read_file', { path: 'a.txt' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
    });
    expect(readTokens.has('a.txt')).toBe(true);
    expect(lastKnown.get('a.txt')).toBe('v1');

    const termuxErrOut = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('t-tx', 'termux_exec', { command: 'echo mutate > a.txt' }),
      decision,
      workspace,
      readTokensByPath: readTokens,
      lastKnownContentByPath: lastKnown,
      hostHandlers: {
        execTermux: async () => {
          throw new Error('simulated termux abort after disk mutation');
        },
      },
    });
    expect(termuxErrOut.isError).toBe(true);
    expect(readTokens.size).toBe(0);
    expect(lastKnown.size).toBe(0);

    // 3. Repeated codemode calls must not leave own set/delete properties on a plain Map
    for (let i = 0; i < 3; i += 1) {
      readTokens.set('stale.txt', `old-${i}`);
      await dispatchWorkspaceOrCodemodeTool({
        call: makeCall(`t-cm-${i}`, 'codemode', { code: 'return 1;' }),
        decision,
        workspace,
        readTokensByPath: readTokens,
        lastKnownContentByPath: lastKnown,
        codemodeRunner: async (_code, opts) => {
          opts?.readTokensByPath?.set('fresh.txt', `tok-${i}`);
          return { ok: true, engine: 'quickjs-wasi', finalOutput: '1', consoleLogs: [], journal: [] };
        },
      });
      expect(Object.prototype.hasOwnProperty.call(readTokens, 'set')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(readTokens, 'delete')).toBe(false);
      expect(readTokens.set).toBe(Map.prototype.set);
      expect(readTokens.delete).toBe(Map.prototype.delete);
      expect(readTokens.has('stale.txt')).toBe(false);
      expect(readTokens.get('fresh.txt')).toBe(`tok-${i}`);
    }
  });

  it('forwards codemode checkpoints through dispatchWorkspaceOrCodemodeTool and runAdaptiveAgentLoop with stripped SSE payloads', async () => {
    const { workspace } = createMemoryWorkspace({ 'a.txt': 'v1\n' });
    const decision = makeDecision(['read-before-write-lock']);
    const cp1: FileCheckpointRecord = {
      checkpointId: 'persisted-cm-1',
      sessionId: 'cm-sse-test',
      filePath: 'new.txt',
      existedBefore: false,
      existsAfter: true,
      beforeContent: '',
      afterContent: 'hello\n',
      additions: 1,
      deletions: 0,
      diffPatch: '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello',
      createdAt: '2026-12-26T00:00:00.000Z',
      rolledBack: false,
    };
    const cp2: FileCheckpointRecord = {
      checkpointId: 'persisted-cm-2',
      sessionId: 'cm-sse-test',
      filePath: 'a.txt',
      existedBefore: true,
      existsAfter: true,
      beforeContent: 'v1\n',
      afterContent: 'v2\n',
      additions: 1,
      deletions: 1,
      diffPatch: '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-v1\n+v2',
      createdAt: '2026-12-26T00:00:01.000Z',
      rolledBack: false,
    };
    const codemodeRunner = async () => ({
      ok: true,
      engine: 'quickjs-wasi' as const,
      warmStartMs: 1,
      totalDurationMs: 2,
      finalOutput: 'ok',
      consoleLogs: [],
      journal: [],
      checkpoints: [cp1, cp2],
      telemetry: {
        classicReactTurns: 3,
        classicContextTokens: 2200,
        classicEstimatedLatencyMs: 2800,
        codemodeTurns: 1 as const,
        codemodeContextTokens: 64,
        contextSavedPct: 97,
        latencySavedPct: 65,
      },
    });

    // 1. Direct dispatch forwards cmRes.checkpoints onto ToolDispatchOutcome
    const outcome = await dispatchWorkspaceOrCodemodeTool({
      call: makeCall('cm-1', 'codemode', { code: 'return "ok";' }),
      decision,
      workspace,
      readTokensByPath: new Map(),
      codemodeRunner,
    });
    expect(outcome.checkpoints).toEqual([cp1, cp2]);

    // 2. Agent loop appends checkpoints in order and emits stripped checkpoint_created SSE events
    const events: RunStreamSseEvent[] = [];
    let turn = 0;
    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) return makeTurn('', [makeCall('cm-loop', 'codemode', { code: 'return "ok";' })]);
      return makeTurn('Done.');
    };
    const loopRes = await runAdaptiveAgentLoop({
      prompt: 'Run codemode edits.',
      model: FRONTIER_MODEL,
      decision,
      diy: makeDiy(),
      workspace,
      codemodeRunner,
      streamTurn,
      sessionId: 'cm-sse-test',
      tieredTools: false,
      maxTurns: 4,
      onLoopEvent: (ev) => events.push(ev),
    });
    expect(loopRes.ok).toBe(true);
    expect(loopRes.checkpoints).toEqual([cp1, cp2]);
    const cpEvents = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'checkpoint_created' }> => e.type === 'checkpoint_created');
    expect(cpEvents.map((e) => e.checkpoint.checkpointId)).toEqual(['persisted-cm-1', 'persisted-cm-2']);
    expect(cpEvents.every((e) => e.checkpoint.beforeContent === '' && e.checkpoint.afterContent === '')).toBe(true);
  });

  it('evicts lastKnownContentByPath on failed edit_file, write_file, and delete_file so retries checkpoint live content', async () => {
    const { workspace, files } = createMemoryWorkspace({ 'doc.txt': 'line1\nline2\n' });
    const decision = makeDecision(['read-before-write-lock']);
    const readTokens = new Map<string, string>();
    const lastKnown = new Map<string, string>();
    let staleEditOnce = true;

    const guardedWs: WorkspaceOperations = {
      ...workspace,
      async editFile(params) {
        if (staleEditOnce) {
          staleEditOnce = false;
          return { ok: false, path: params.path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'stale readToken', nextReadToken: 'rtok-fresh' };
        }
        return workspace.editFile(params);
      },
      writeFile: async (params) => ({ ok: false, path: params.path, bytesWritten: 0, created: false, lineEnding: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'stale readToken' }),
      deleteFile: async (params) => ({ ok: false, path: params.path, existedBefore: true, beforeContent: '', error: 'stale readToken' }),
    };
    const dispatch = (id: string, name: string, input: Record<string, unknown>) =>
      dispatchWorkspaceOrCodemodeTool({ call: makeCall(id, name, input), decision, workspace: guardedWs, readTokensByPath: readTokens, lastKnownContentByPath: lastKnown });

    await dispatch('r0', 'read_file', { path: 'doc.txt' });
    expect(lastKnown.get('doc.txt')).toBe('line1\nline2\n');

    // External edit mutates disk to v2 before stale edit_file fails with nextReadToken.
    files.set('doc.txt', 'line1\nline2-ext\nline3-ext\n');
    const failedEdit = await dispatch('e-fail', 'edit_file', { path: 'doc.txt', oldText: 'line2', newText: 'line2-new' });
    expect(failedEdit.toolStatus).toBe('failed');
    expect(readTokens.get('doc.txt')).toBe('rtok-fresh');
    expect(lastKnown.has('doc.txt')).toBe(false);

    // Retry uses nextReadToken and pre-reads live v2 from disk instead of stale v1.
    const retriedEdit = await dispatch('e-ok', 'edit_file', { path: 'doc.txt', oldText: 'line2-ext', newText: 'line2-v3' });
    expect(retriedEdit.toolStatus).toBe('completed');
    expect(retriedEdit.checkpoint?.beforeContent).toBe('line1\nline2-ext\nline3-ext\n');
    expect(retriedEdit.checkpoint?.afterContent).toBe('line1\nline2-v3\nline3-ext\n');
    expect(retriedEdit.diffStat).toMatchObject({ additions: 1, deletions: 1 });
    expect(lastKnown.get('doc.txt')).toBe('line1\nline2-v3\nline3-ext\n');

    const failedWrite = await dispatch('w-fail', 'write_file', { path: 'doc.txt', content: 'v4' });
    expect(failedWrite.toolStatus).toBe('failed');
    expect(lastKnown.has('doc.txt')).toBe(false);

    lastKnown.set('doc.txt', 'line1\nline2-v3\nline3-ext\n');
    const failedDelete = await dispatch('d-fail', 'delete_file', { path: 'doc.txt' });
    expect(failedDelete.toolStatus).toBe('failed');
    expect(lastKnown.has('doc.txt')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  formatHashlines,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Regression tests for strict 1:1 `tool_start` -> `tool_end` and `tool_call` -> `tool_result`
 * lifecycle pairing across batch skips (live steer / post-tool approval pause) and non-approval aborts.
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
    profileName: 'Tanner Tool Pairing Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'pi-sovereign',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: 'Maintain strict LF line endings.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function createMemoryWorkspace(
  seed: Record<string, string> = {},
  hooks?: { onReadFile?: (path: string, signal?: AbortSignal) => Promise<void> | void },
): WorkspaceOperations {
  const files = new Map<string, string>(Object.entries(seed));
  let tokSeq = 0;

  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-27T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile({ path, offsetLine = 1, limitLines = 200, withHashlines }) {
      await hooks?.onReadFile?.(path);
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
          error: `ENOENT: "${path}"`,
        };
      }
      const allLines = content.split('\n');
      const startIdx = Math.max(0, offsetLine - 1);
      const slice = allLines.slice(startIdx, startIdx + limitLines);
      const joined = slice.join('\n');
      const truncated = startIdx + slice.length < allLines.length;
      tokSeq += 1;
      return {
        ok: true,
        path,
        content: joined,
        totalLines: allLines.length,
        returnedLines: slice.length,
        startLine: startIdx + 1,
        endLine: startIdx + slice.length,
        truncated,
        ...(truncated ? { nextOffsetLine: startIdx + slice.length + 1 } : {}),
        lineEnding: content.includes('\r\n') ? 'CRLF' : 'LF',
        readToken: `rtok-${tokSeq}`,
        ...(withHashlines
          ? { hashlineFormatted: formatHashlines(path, joined).lines.map((l) => l.formatted).join('\n') }
          : {}),
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      tokSeq += 1;
      return {
        ok: true,
        path,
        created: !existed,
        bytesWritten: content.length,
        lineCount: content.split('\n').length,
        lineEnding: 'LF',
        readToken: `rtok-${tokSeq}`,
      };
    },
    async editFile() {
      return { ok: false, path: '', replacedCount: 0, error: 'not implemented in mock' };
    },
    async grepSearch() {
      return { ok: true, matches: [], truncated: false };
    },
    async execShell({ command }) {
      return { ok: true, command, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, truncated: false };
    },
  };
}

function assertStrictToolLifecyclePairing(events: RunStreamSseEvent[], entries: SessionTreeEntry[]): void {
  const started = new Map<string, Extract<RunStreamSseEvent, { type: 'tool_start' }>>();
  const ended = new Map<string, Extract<RunStreamSseEvent, { type: 'tool_end' }>>();

  for (const ev of events) {
    if (ev.type === 'tool_start') {
      expect(started.has(ev.toolCallId), `duplicate tool_start for ${ev.toolCallId}`).toBe(false);
      expect(ev.entryId).toBeTruthy();
      started.set(ev.toolCallId, ev);
    } else if (ev.type === 'tool_end') {
      expect(started.has(ev.toolCallId), `orphan tool_end without prior tool_start for ${ev.toolCallId}`).toBe(true);
      expect(ended.has(ev.toolCallId), `duplicate tool_end for ${ev.toolCallId}`).toBe(false);
      expect(ev.entryId).toBeTruthy();
      ended.set(ev.toolCallId, ev);
    }
  }

  expect(Array.from(ended.keys())).toEqual(Array.from(started.keys()));

  const callEntries = new Map(entries.filter((e) => e.kind === 'tool_call').map((e) => [e.toolCallId!, e]));
  const resultEntries = new Map(entries.filter((e) => e.kind === 'tool_result').map((e) => [e.toolCallId!, e]));

  for (const [callId, startEv] of started) {
    const endEv = ended.get(callId)!;
    const callEntry = callEntries.get(callId);
    const resultEntry = resultEntries.get(callId);
    expect(callEntry, `missing persisted tool_call entry for ${callId}`).toBeDefined();
    expect(resultEntry, `missing persisted tool_result entry for ${callId}`).toBeDefined();
    expect(callEntry!.id).toBe(startEv.entryId);
    expect(resultEntry!.id).toBe(endEv.entryId);
  }
}

describe('@osmat/harness tool_start / tool_end pairing on batch skip and abort', () => {
  it('emits paired tool_start -> tool_end with aligned entryIds when mid-turn live steer skips remaining batch calls', async () => {
    const events: RunStreamSseEvent[] = [];
    const pendingSteers: Array<{ content: string; steerId: string }> = [];
    const readPaths: string[] = [];
    let turnCount = 0;

    const workspace = createMemoryWorkspace(
      { 'a.txt': 'alpha', 'b.txt': 'beta' },
      {
        onReadFile(path) {
          readPaths.push(path);
          if (path === 'a.txt' && pendingSteers.length === 0) {
            pendingSteers.push({ content: 'Switch plan immediately', steerId: 'steer-1' });
          }
        },
      },
    );

    const streamTurn: WireStreamFn = async () => {
      turnCount += 1;
      if (turnCount === 1) {
        const calls: WireToolCall[] = [
          { id: 'batch-1', name: 'read_file', input: { path: 'a.txt' }, inputJson: '{"path":"a.txt"}' },
          { id: 'batch-2', name: 'read_file', input: { path: 'b.txt' }, inputJson: '{"path":"b.txt"}' },
        ];
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: '',
          text: '',
          toolCalls: calls,
          resolvedModel: FRONTIER_MODEL.id,
          resolvedProvider: FRONTIER_MODEL.provider,
          ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: 'Followed live steer.',
        toolCalls: [],
        resolvedModel: FRONTIER_MODEL.id,
        resolvedProvider: FRONTIER_MODEL.provider,
        ttftMs: 1,
        usage: { inputTokens: 12, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Read both files', 'desktop'), diy, 'pi-sovereign');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-steer-pair',
      prompt: 'Read both files',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      maxTurns: 4,
      onLoopEvent: (ev) => events.push(ev),
      hostHandlers: {
        drainSteerMessages: () => pendingSteers.splice(0, pendingSteers.length),
      },
    });

    expect(result.ok).toBe(true);
    expect(readPaths).toContain('a.txt');
    const starts = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_start' }> => e.type === 'tool_start');
    const ends = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    expect(starts.map((e) => e.toolCallId)).toEqual(['batch-1', 'batch-2']);
    expect(ends.map((e) => e.toolCallId)).toEqual(['batch-1', 'batch-2']);
    expect(ends[1]!.status).toBe('blocked');
    expect(ends[1]!.outputPreview).toContain('Skipped due to live user steer instruction');
    assertStrictToolLifecyclePairing(events, result.entries);
  });

  it('emits paired tool_start -> tool_end when post-tool approval pause skips remaining batch calls', async () => {
    const events: RunStreamSseEvent[] = [];
    const readPaths: string[] = [];
    const workspace = createMemoryWorkspace(
      { 'after.txt': 'should not run' },
      { onReadFile: (path) => { readPaths.push(path); } },
    );

    const streamTurn: WireStreamFn = async () => ({
      ok: true,
      protocolUsed: 'anthropic-messages',
      stopReason: 'tool_use',
      thinking: '',
      text: '',
      toolCalls: [
        {
          id: 'pause-1',
          name: 'phone_screen_act',
          input: { actions: ['tap pay now'] },
          inputJson: '{"actions":["tap pay now"]}',
        },
        {
          id: 'pause-2',
          name: 'read_file',
          input: { path: 'after.txt' },
          inputJson: '{"path":"after.txt"}',
        },
      ],
      resolvedModel: FRONTIER_MODEL.id,
      resolvedProvider: FRONTIER_MODEL.provider,
      ttftMs: 1,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Checkout and read file', 'desktop'), diy, 'pi-sovereign');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-pause-pair',
      prompt: 'Checkout and read file',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      maxTurns: 3,
      tieredTools: false,
      hostCapabilities: { platform: 'darwin', workspaceRoot: workspace.rootDir, adbDevicesCount: 1 },
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(result.ok).toBe(true);
    expect(result.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');
    expect(readPaths).toEqual([]);
    const starts = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_start' }> => e.type === 'tool_start');
    const ends = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    expect(starts.map((e) => e.toolCallId)).toEqual(['pause-1', 'pause-2']);
    expect(ends.map((e) => e.toolCallId)).toEqual(['pause-1', 'pause-2']);
    expect(ends[1]!.status).toBe('blocked');
    expect(ends[1]!.isError).toBe(true);
    expect(ends[1]!.outputPreview).toContain('Skipped due to approval pause: CASHIER_HARD_FENCE_BLOCKED');
    assertStrictToolLifecyclePairing(events, result.entries);
  });

  it('settles paired tool_end and tool_result when signal aborts right after tool_start on a non-approval tool', async () => {
    const events: RunStreamSseEvent[] = [];
    const abortController = new AbortController();
    const readPaths: string[] = [];
    const workspace = createMemoryWorkspace(
      { 'doc.txt': 'hello' },
      { onReadFile: (path) => { readPaths.push(path); } },
    );

    const streamTurn: WireStreamFn = async () => ({
      ok: true,
      protocolUsed: 'anthropic-messages',
      stopReason: 'tool_use',
      thinking: '',
      text: '',
      toolCalls: [
        { id: 'abort-no-approval-1', name: 'read_file', input: { path: 'doc.txt' }, inputJson: '{"path":"doc.txt"}' },
      ],
      resolvedModel: FRONTIER_MODEL.id,
      resolvedProvider: FRONTIER_MODEL.provider,
      ttftMs: 1,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Read doc.txt', 'desktop'), diy, 'pi-sovereign');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-abort-non-approval',
      prompt: 'Read doc.txt',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      maxTurns: 3,
      signal: abortController.signal,
      onLoopEvent: (ev) => {
        events.push(ev);
        if (ev.type === 'tool_start' && ev.toolCallId === 'abort-no-approval-1') {
          abortController.abort();
        }
      },
    });

    expect(result.ok).toBe(false);
    expect(readPaths).toEqual([]);
    const starts = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_start' }> => e.type === 'tool_start');
    const ends = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    expect(starts.map((e) => e.toolCallId)).toEqual(['abort-no-approval-1']);
    expect(ends.map((e) => e.toolCallId)).toEqual(['abort-no-approval-1']);
    expect(ends[0]!.status).toBe('failed');
    expect(ends[0]!.isError).toBe(true);
    assertStrictToolLifecyclePairing(events, result.entries);
  });

  it('does not double-settle when signal aborts during pre-tool approval wait', async () => {
    const events: RunStreamSseEvent[] = [];
    const abortController = new AbortController();
    const workspace = createMemoryWorkspace();

    const streamTurn: WireStreamFn = async () => ({
      ok: true,
      protocolUsed: 'anthropic-messages',
      stopReason: 'tool_use',
      thinking: '',
      text: '',
      toolCalls: [
        { id: 'abort-approval-1', name: 'exec_shell', input: { command: 'echo hi' }, inputJson: '{"command":"echo hi"}' },
      ],
      resolvedModel: FRONTIER_MODEL.id,
      resolvedProvider: FRONTIER_MODEL.provider,
      ttftMs: 1,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Run echo', 'desktop'), diy, 'pi-sovereign');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-abort-approval',
      prompt: 'Run echo',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      maxTurns: 3,
      permissionPolicy: 'strict',
      signal: abortController.signal,
      awaitToolApproval: async () => {
        abortController.abort();
        return { approved: false, reason: 'User cancelled run' };
      },
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(result.ok).toBe(false);
    const ends = events.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_end' }> => e.type === 'tool_end');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.toolCallId).toBe('abort-approval-1');
    expect(ends[0]!.status).toBe('failed');
    expect(ends[0]!.outputPreview).toBe('User cancelled run');
    assertStrictToolLifecyclePairing(events, result.entries);
  });

  it('emits paired tool_start and tool_end on truncated-tool-reject (single and multi-tool) with zero workspace mutations', async () => {
    const events: RunStreamSseEvent[] = [];
    const mutated: string[] = [];
    const baseWorkspace = createMemoryWorkspace();
    const workspace: WorkspaceOperations = {
      ...baseWorkspace,
      async writeFile(args) {
        mutated.push(`write:${args.path}`);
        return baseWorkspace.writeFile(args);
      },
      async execShell(args) {
        mutated.push(`shell:${args.command}`);
        return baseWorkspace.execShell(args);
      },
    };

    let turn = 0;
    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'length',
          thinking: '',
          text: '',
          toolCalls: [
            { id: 'trunc-1', name: 'write_file', input: { path: 'a.ts', content: 'export const a =' }, inputJson: '{"path":"a.ts","content":"export const a ="}' },
            { id: 'trunc-2', name: 'exec_shell', input: { command: 'echo partial' }, inputJson: '{"command":"echo partial"}' },
          ],
          resolvedModel: FRONTIER_MODEL.id,
          resolvedProvider: FRONTIER_MODEL.provider,
          ttftMs: 1,
          usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: 'Split into smaller steps.',
        toolCalls: [],
        resolvedModel: FRONTIER_MODEL.id,
        resolvedProvider: FRONTIER_MODEL.provider,
        ttftMs: 1,
        usage: { inputTokens: 110, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Update files', 'desktop'), diy, 'omo-guarded');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-trunc-pair',
      prompt: 'Update files',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      maxTurns: 3,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(result.ok).toBe(true);
    expect(result.guardsTriggered).toContain('truncated-tool-reject');
    expect(mutated).toEqual([]);

    const toolEvents = events.filter((e) => e.type === 'tool_start' || e.type === 'tool_end');
    expect(toolEvents.map((e) => `${e.type}:${e.toolCallId}`)).toEqual([
      'tool_start:trunc-1',
      'tool_end:trunc-1',
      'tool_start:trunc-2',
      'tool_end:trunc-2',
    ]);
    for (const endEv of toolEvents.filter((e): e is Extract<RunStreamSseEvent, { type: 'tool_end' }> => e.type === 'tool_end')) {
      expect(endEv.status).toBe('blocked');
      expect(endEv.isError).toBe(true);
      expect(endEv.outputPreview).toContain('[GUARD:truncated-tool-reject]');
    }
    assertStrictToolLifecyclePairing(events, result.entries);
  });
});

import { describe, expect, it, vi } from 'vitest';
import type {
  AgentHookInput,
  AgentHookRunner,
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  WireStreamFn,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  runPreToolUseHook,
} from '../src/index.js';
import { ABORTED_LOOP_MESSAGE } from '../src/agent-loop-helpers.js';

const MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'Hook Test',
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
};

function createWorkspace(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  const execShell = vi.fn(async ({ command }: { command: string }) => ({
    command,
    exitCode: 0,
    stdout: `ran:${command}`,
    stderr: '',
    durationMs: 1,
    timedOut: false,
  }));
  const workspace: WorkspaceOperations = {
    rootDir: '/mock/workspace',
    readFile: async ({ path }) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      const lines = content.split('\n');
      return {
        ok: true,
        path,
        content,
        totalLines: lines.length,
        startLine: 1,
        endLine: lines.length,
        truncated: false,
        lineEnding: 'LF',
        readToken: `tok-${path}`,
        hashlined: false,
      };
    },
    writeFile: async ({ path, content }) => {
      files.set(path, content);
      return { path, bytesWritten: content.length, created: true };
    },
    editFile: async ({ path, oldText, newText }) => {
      const cur = files.get(path) ?? '';
      files.set(path, cur.replace(oldText ?? '', newText ?? ''));
      return { path, applied: true, mode: 'replace', replacements: 1 };
    },
    listFiles: async () => [...files.keys()].map((p) => ({ path: p, kind: 'file' as const, sizeBytes: (files.get(p) ?? '').length })),
    execShell,
  };
  return { workspace, files, execShell };
}

function makeDecision() {
  const analysis = analyzeTaskPrompt('Edit file and verify', 'desktop');
  return routeTaskAndModel(MODEL, analysis, DIY, 'pi-sovereign');
}

describe('adaptive agent loop lifecycle hooks', () => {
  it('runs TaskStart once, injects PostToolUse contextModification into the next turn, and runs TaskComplete once', async () => {
    const { workspace } = createWorkspace({ 'README.md': 'hello\n' });
    const seenEvents: AgentHookInput[] = [];
    const seenMessagesByTurn: Array<WireTurnRequest['messages']> = [];

    const hookRunner: AgentHookRunner = async (input) => {
      seenEvents.push(input);
      if (input.hookName === 'TaskStart') {
        return { contextModification: 'Remember team lint rule #1' };
      }
      if (input.hookName === 'PostToolUse') {
        return { contextModification: `Lint OK after ${input.toolName}` };
      }
      return {};
    };

    let turn = 0;
    const streamTurn: WireStreamFn = async (req): Promise<WireTurnResult> => {
      seenMessagesByTurn.push(req.messages.map((m) => ({ ...m })));
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          text: 'Reading README.md',
          thinking: '',
          toolCalls: [{ id: 'tc-1', name: 'read_file', inputJson: '{"path":"README.md"}', input: { path: 'README.md' } }],
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          ttftMs: 5,
          protocolUsed: 'anthropic-messages',
        };
      }
      return {
        ok: true,
        text: 'All done.',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttftMs: 5,
        protocolUsed: 'anthropic-messages',
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read README.md',
      sessionId: 'sess-hooks-1',
      model: MODEL,
      decision: makeDecision(),
      diy: DIY,
      streamTurn,
      workspace,
      hookRunner,
      permissionPolicy: 'auto',
    });

    expect(res.ok).toBe(true);
    expect(seenEvents.map((e) => e.hookName)).toEqual(['TaskStart', 'PreToolUse', 'PostToolUse', 'TaskComplete']);
    expect(seenMessagesByTurn[0]!.some((m) => typeof m.content === 'string' && m.content.includes('Remember team lint rule #1'))).toBe(true);
    expect(seenMessagesByTurn[1]!.some((m) => typeof m.content === 'string' && m.content.includes('Lint OK after read_file'))).toBe(true);
  });

  it('blocks tool dispatch when PreToolUse returns cancel: true and reports reason to the model', async () => {
    const { workspace, execShell } = createWorkspace();
    const seenEvents: string[] = [];
    const seenMessagesByTurn: Array<WireTurnRequest['messages']> = [];

    const hookRunner: AgentHookRunner = async (input) => {
      seenEvents.push(input.hookName);
      if (input.hookName === 'PreToolUse') {
        return { cancel: true, errorMessage: 'Policy violation: protected path' };
      }
      return {};
    };

    let turn = 0;
    const streamTurn: WireStreamFn = async (req): Promise<WireTurnResult> => {
      seenMessagesByTurn.push(req.messages.map((m) => ({ ...m })));
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          text: 'Running shell',
          thinking: '',
          toolCalls: [{ id: 'tc-block', name: 'exec_shell', inputJson: '{"command":"echo hi"}', input: { command: 'echo hi' } }],
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          ttftMs: 5,
          protocolUsed: 'anthropic-messages',
        };
      }
      return {
        ok: true,
        text: 'Adjusted after block.',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttftMs: 5,
        protocolUsed: 'anthropic-messages',
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run echo hi',
      sessionId: 'sess-hooks-block',
      model: MODEL,
      decision: makeDecision(),
      diy: DIY,
      streamTurn,
      workspace,
      hookRunner,
      permissionPolicy: 'full',
    });

    expect(res.ok).toBe(true);
    expect(execShell).not.toHaveBeenCalled();
    expect(seenEvents).toEqual(['TaskStart', 'PreToolUse', 'TaskComplete']);
    const turn2ToolMsg = seenMessagesByTurn[1]!.find((m) => m.role === 'tool_result');
    expect(turn2ToolMsg?.content).toContain('[HOOK_BLOCKED:PreToolUse] Policy violation: protected path');
  });

  it('fails closed when PreToolUse throws and surfaces PostToolUse errors as warnings without aborting', async () => {
    const { workspace } = createWorkspace({ 'a.txt': 'ok', 'b.txt': 'second' });
    let callCount = 0;

    const hookRunner: AgentHookRunner = async (input) => {
      if (input.hookName === 'PreToolUse') {
        callCount += 1;
        if (callCount === 1) throw new Error('PreToolUse timeout');
        return {};
      }
      if (input.hookName === 'PostToolUse') {
        throw new Error('PostToolUse linter crashed');
      }
      return {};
    };

    let turn = 0;
    const streamTurn: WireStreamFn = async (): Promise<WireTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          text: 'Read twice',
          thinking: '',
          toolCalls: [
            { id: 'tc-1', name: 'read_file', inputJson: '{"path":"a.txt"}', input: { path: 'a.txt' } },
            { id: 'tc-2', name: 'read_file', inputJson: '{"path":"b.txt"}', input: { path: 'b.txt' } },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          ttftMs: 5,
          protocolUsed: 'anthropic-messages',
        };
      }
      return {
        ok: true,
        text: 'Done',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttftMs: 5,
        protocolUsed: 'anthropic-messages',
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read a.txt',
      sessionId: 'sess-hooks-err',
      model: MODEL,
      decision: makeDecision(),
      diy: DIY,
      streamTurn,
      workspace,
      hookRunner,
      permissionPolicy: 'full',
    });

    expect(res.ok).toBe(true);
    const toolResults = res.entries.filter((e) => e.kind === 'tool_result');
    expect(toolResults[0]?.toolStatus).toBe('blocked');
    expect(toolResults[0]?.content).toContain('PreToolUse timeout');
    expect(toolResults[1]?.toolStatus).toBe('completed');
    expect(toolResults[1]?.content).toContain('second');
    expect(res.entries.some((e) => e.title === 'Hook Warning (PostToolUse)' && e.content.includes('PostToolUse linter crashed'))).toBe(true);
  });

  it('never allows PreToolUse hook to bypass built-in approval gates', async () => {
    const { workspace, execShell } = createWorkspace();
    const preToolSpy = vi.fn(async () => ({ cancel: false }));

    let turn = 0;
    const streamTurn: WireStreamFn = async (): Promise<WireTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          text: 'Dangerous shell',
          thinking: '',
          toolCalls: [{ id: 'tc-rm', name: 'exec_shell', inputJson: '{"command":"rm -rf /"}', input: { command: 'rm -rf /' } }],
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          ttftMs: 5,
          protocolUsed: 'anthropic-messages',
        };
      }
      return {
        ok: true,
        text: 'Stopped.',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttftMs: 5,
        protocolUsed: 'anthropic-messages',
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run destructive command',
      sessionId: 'sess-hooks-approval',
      model: MODEL,
      decision: makeDecision(),
      diy: DIY,
      streamTurn,
      workspace,
      permissionPolicy: 'full',
      awaitToolApproval: async () => ({ approved: false, reason: 'Catastrophic shell denied' }),
      hookRunner: async (input) => (input.hookName === 'PreToolUse' ? preToolSpy() : {}),
    });

    expect(res.ok).toBe(true);
    expect(execShell).not.toHaveBeenCalled();
    expect(preToolSpy).not.toHaveBeenCalled();
  });

  it('settles tool_end and tool_result before run_error when PreToolUse aborts and resolves', async () => {
    const { workspace, execShell } = createWorkspace();
    const controller = new AbortController();
    const events: RunStreamSseEvent[] = [];

    const hookRunner: AgentHookRunner = async (input) => {
      if (input.hookName === 'PreToolUse') {
        controller.abort();
        return { errorMessage: 'PreToolUse cancelled by user' };
      }
      return {};
    };

    const streamTurn: WireStreamFn = async (): Promise<WireTurnResult> => ({
      ok: true,
      text: 'Running shell',
      thinking: '',
      toolCalls: [{ id: 'tc-pre-resolve', name: 'exec_shell', inputJson: '{"command":"echo hi"}', input: { command: 'echo hi' } }],
      stopReason: 'tool_use',
      usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ttftMs: 5,
      protocolUsed: 'anthropic-messages',
    });

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run echo hi',
      sessionId: 'sess-hooks-abort-resolve',
      model: MODEL,
      decision: makeDecision(),
      diy: DIY,
      streamTurn,
      workspace,
      hookRunner,
      permissionPolicy: 'full',
      signal: controller.signal,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(false);
    expect(execShell).not.toHaveBeenCalled();
    const toolStarts = events.filter((e) => e.type === 'tool_start');
    const toolEnds = events.filter((e) => e.type === 'tool_end');
    const runErrors = events.filter((e) => e.type === 'run_error');
    expect(toolStarts).toHaveLength(1);
    expect(toolEnds).toHaveLength(1);
    expect(runErrors).toHaveLength(1);
    expect(toolEnds[0]!.toolCallId).toBe('tc-pre-resolve');
    expect(toolEnds[0]!.status).toBe('failed');
    expect(toolEnds[0]!.isError).toBe(true);
    expect(toolEnds[0]!.outputPreview).toContain('PreToolUse cancelled by user');
    expect(events.findIndex((e) => e.type === 'tool_end')).toBeLessThan(events.findIndex((e) => e.type === 'run_error'));
    expect(runErrors[0]!.aborted).toBe(true);
    expect(res.entries.filter((e) => e.kind === 'tool_call' && e.toolCallId === 'tc-pre-resolve' && e.toolStatus === 'failed')).toHaveLength(1);
    expect(res.entries.filter((e) => e.kind === 'tool_result' && e.toolCallId === 'tc-pre-resolve' && e.toolStatus === 'failed' && e.isError === true)).toHaveLength(1);
  });

  it('settles tool_end and tool_result before run_error when PreToolUse aborts and throws', async () => {
    const { workspace, execShell } = createWorkspace();
    const controller = new AbortController();
    const events: RunStreamSseEvent[] = [];

    const hookRunner: AgentHookRunner = async (input) => {
      if (input.hookName === 'PreToolUse') {
        controller.abort();
        throw new Error('Hook runner aborted');
      }
      return {};
    };

    const streamTurn: WireStreamFn = async (): Promise<WireTurnResult> => ({
      ok: true,
      text: 'Running shell',
      thinking: '',
      toolCalls: [{ id: 'tc-pre-throw', name: 'exec_shell', inputJson: '{"command":"echo hi"}', input: { command: 'echo hi' } }],
      stopReason: 'tool_use',
      usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ttftMs: 5,
      protocolUsed: 'anthropic-messages',
    });

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run echo hi',
      sessionId: 'sess-hooks-abort-throw',
      model: MODEL,
      decision: makeDecision(),
      diy: DIY,
      streamTurn,
      workspace,
      hookRunner,
      permissionPolicy: 'full',
      signal: controller.signal,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(false);
    expect(execShell).not.toHaveBeenCalled();
    const toolEnds = events.filter((e) => e.type === 'tool_end');
    const runErrors = events.filter((e) => e.type === 'run_error');
    expect(events.filter((e) => e.type === 'tool_start')).toHaveLength(1);
    expect(toolEnds).toHaveLength(1);
    expect(runErrors).toHaveLength(1);
    expect(toolEnds[0]!.toolCallId).toBe('tc-pre-throw');
    expect(toolEnds[0]!.status).toBe('failed');
    expect(toolEnds[0]!.isError).toBe(true);
    expect(toolEnds[0]!.outputPreview).toContain('Hook runner aborted');
    expect(events.findIndex((e) => e.type === 'tool_end')).toBeLessThan(events.findIndex((e) => e.type === 'run_error'));
    expect(runErrors[0]!.aborted).toBe(true);
    const toolResults = res.entries.filter((e) => e.kind === 'tool_result' && e.toolCallId === 'tc-pre-throw');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.toolStatus).toBe('failed');
    expect(toolResults[0]?.isError).toBe(true);
    expect(toolResults[0]?.content).toContain('Hook runner aborted');
  });

  it('settles aborted tool call when signal is already aborted before PreToolUse runs or aborted during warning recording', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const hookSpy = vi.fn(async () => ({}));
    const emitToolExchange = vi.fn();
    const emitToolEnd = vi.fn();
    const appendEntry = vi.fn((partial) => ({ id: 'e-1', parentId: null, timestamp: '', harnessMode: 'pi-sovereign' as const, ...partial }));

    const outcome = await runPreToolUseHook({
      hookRunner: hookSpy,
      sessionId: 'sess-pre-aborted',
      signal: preAborted.signal,
      appendEntry,
      call: { id: 'tc-already-aborted', name: 'exec_shell', inputJson: '{}', input: {} },
      deferredPostToolNotes: [],
      emitToolExchange,
      emitToolEnd,
    });

    expect(outcome).toBe('aborted');
    expect(hookSpy).not.toHaveBeenCalled();
    expect(emitToolExchange).toHaveBeenCalledTimes(1);
    expect(emitToolExchange).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tc-already-aborted' }),
      'failed',
      ABORTED_LOOP_MESSAGE,
      true,
      undefined,
    );
    expect(emitToolEnd).toHaveBeenCalledTimes(1);
    expect(emitToolEnd).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tc-already-aborted' }),
      'failed',
      true,
      ABORTED_LOOP_MESSAGE,
    );

    const warnController = new AbortController();
    const warnExchange = vi.fn();
    const warnEnd = vi.fn();
    const warnOutcome = await runPreToolUseHook({
      hookRunner: async () => ({ warnings: ['Slow hook warning'] }),
      sessionId: 'sess-warn-aborted',
      signal: warnController.signal,
      appendEntry: (partial) => {
        warnController.abort();
        return { id: 'e-2', parentId: null, timestamp: '', harnessMode: 'pi-sovereign' as const, ...partial };
      },
      call: { id: 'tc-warn-aborted', name: 'exec_shell', inputJson: '{}', input: {} },
      deferredPostToolNotes: [],
      emitToolExchange: warnExchange,
      emitToolEnd: warnEnd,
    });

    expect(warnOutcome).toBe('aborted');
    expect(warnExchange).toHaveBeenCalledTimes(1);
    expect(warnEnd).toHaveBeenCalledTimes(1);
  });

  it('does not double-emit tool_end or tool_result when PreToolUse cancel: true coincides with an abort', async () => {
    const { workspace, execShell } = createWorkspace();
    const controller = new AbortController();
    const events: RunStreamSseEvent[] = [];

    const hookRunner: AgentHookRunner = async (input) => {
      if (input.hookName === 'PreToolUse') {
        return { cancel: true, errorMessage: 'Blocked by security hook' };
      }
      return {};
    };

    const streamTurn: WireStreamFn = async (): Promise<WireTurnResult> => ({
      ok: true,
      text: 'Running shell',
      thinking: '',
      toolCalls: [{ id: 'tc-block-abort', name: 'exec_shell', inputJson: '{"command":"echo hi"}', input: { command: 'echo hi' } }],
      stopReason: 'tool_use',
      usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ttftMs: 5,
      protocolUsed: 'anthropic-messages',
    });

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run echo hi',
      sessionId: 'sess-hooks-block-abort',
      model: MODEL,
      decision: makeDecision(),
      diy: DIY,
      streamTurn,
      workspace,
      hookRunner,
      permissionPolicy: 'full',
      signal: controller.signal,
      onLoopEvent: (ev) => {
        events.push(ev);
        if (ev.type === 'tool_end' && ev.toolCallId === 'tc-block-abort') {
          controller.abort();
        }
      },
    });

    expect(res.ok).toBe(false);
    expect(execShell).not.toHaveBeenCalled();
    const toolStarts = events.filter((e) => e.type === 'tool_start');
    const toolEnds = events.filter((e) => e.type === 'tool_end');
    const runErrors = events.filter((e) => e.type === 'run_error');
    expect(toolStarts).toHaveLength(1);
    expect(toolEnds).toHaveLength(1);
    expect(toolEnds[0]!.status).toBe('blocked');
    expect(toolEnds[0]!.isError).toBe(true);
    expect(runErrors).toHaveLength(1);
    expect(runErrors[0]!.aborted).toBe(true);
    const toolCalls = res.entries.filter((e) => e.kind === 'tool_call' && e.toolCallId === 'tc-block-abort');
    const toolResults = res.entries.filter((e) => e.kind === 'tool_result' && e.toolCallId === 'tc-block-abort');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.toolStatus).toBe('blocked');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.toolStatus).toBe('blocked');
  });
});

import { describe, expect, it, vi } from 'vitest';
import type {
  AgentHookInput,
  AgentHookRunner,
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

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
});

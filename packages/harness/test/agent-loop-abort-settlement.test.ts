import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  WireStreamFn,
  WorkspaceOperations,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '../src/index.js';

/**
 * Regression tests for settling aborted tool calls in `runAdaptiveAgentLoop`
 * (pre-tool approval abort & `delegate_subagent` abort).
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
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'Abort Settlement Test',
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

function createWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return [{ path: 'README.md', sizeBytes: 12, updatedAt: '2026-12-25T00:00:00.000Z' }];
    },
    async readFile(path) {
      return { path, content: 'hello world\n', readToken: 'tok-1', totalLines: 1 };
    },
    async writeFile(path, content) {
      return { path, bytesWritten: content.length };
    },
    async editFile(path) {
      return { path, applied: true };
    },
    async execShell(command) {
      return { ok: true, exitCode: 0, stdout: command, stderr: '' };
    },
  };
}

describe('runAdaptiveAgentLoop abort tool settlement', () => {
  it('settles delegate_subagent with tool_end and tool_result before run_error when aborted', async () => {
    const controller = new AbortController();
    const events: RunStreamSseEvent[] = [];
    let callCount = 0;

    const streamTurn: WireStreamFn = async (req) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: '',
          text: '',
          toolCalls: [
            {
              id: 'tc_sub_1',
              name: 'delegate_subagent',
              input: { role: 'Reviewer', task: 'Inspect slow task', readonly: true },
              inputJson: JSON.stringify({ role: 'Reviewer', task: 'Inspect slow task', readonly: true }),
            },
          ],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      // Subagent turn: abort the shared parent signal while delegated subagent is executing.
      controller.abort();
      return {
        ok: false,
        protocolUsed: 'anthropic-messages',
        stopReason: 'error',
        thinking: '',
        text: '',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        errorMessage: 'aborted',
      };
    };

    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Delegate an inspection task'),
      DIY,
      'pi-sovereign',
    );

    const result = await runAdaptiveAgentLoop({
      prompt: 'Delegate an inspection task',
      sessionId: 'sess-sub-abort',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      streamTurn,
      workspace: createWorkspace(),
      signal: controller.signal,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(result.ok).toBe(false);
    const toolStarts = events.filter((e) => e.type === 'tool_start');
    const toolEnds = events.filter((e) => e.type === 'tool_end');
    const runErrors = events.filter((e) => e.type === 'run_error');

    expect(toolStarts).toHaveLength(1);
    expect(toolEnds).toHaveLength(1);
    expect(runErrors).toHaveLength(1);

    const endEv = toolEnds[0]!;
    expect(endEv.toolCallId).toBe('tc_sub_1');
    expect(endEv.toolName).toBe('delegate_subagent');
    expect(endEv.status).toBe('failed');
    expect(endEv.isError).toBe(true);

    const endIdx = events.findIndex((e) => e.type === 'tool_end');
    const errIdx = events.findIndex((e) => e.type === 'run_error');
    expect(endIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeLessThan(errIdx);
    expect(runErrors[0]!.aborted).toBe(true);

    expect(result.entries.some((e) => e.kind === 'tool_call' && e.toolCallId === 'tc_sub_1' && e.toolStatus === 'failed')).toBe(true);
    expect(result.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_sub_1' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);
  });

  it('settles pre-tool approval abort as failed while keeping explicit user denial blocked', async () => {
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Run a shell command'),
      DIY,
      'omo-guarded',
    );

    // 1) Abort during awaitToolApproval
    const abortCtrl = new AbortController();
    const abortEvents: RunStreamSseEvent[] = [];
    const abortResult = await runAdaptiveAgentLoop({
      prompt: 'Run a shell command',
      sessionId: 'sess-approval-abort',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: createWorkspace(),
      signal: abortCtrl.signal,
      onLoopEvent: (ev) => abortEvents.push(ev),
      awaitToolApproval: async () => {
        abortCtrl.abort();
        return { approved: false, reason: 'Run aborted while waiting for approval.' };
      },
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_shell_abort',
            name: 'exec_shell',
            input: { command: 'echo hi' },
            inputJson: JSON.stringify({ command: 'echo hi' }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    expect(abortResult.ok).toBe(false);
    const abortEnds = abortEvents.filter((e) => e.type === 'tool_end');
    expect(abortEvents.filter((e) => e.type === 'tool_start')).toHaveLength(1);
    expect(abortEnds).toHaveLength(1);
    expect(abortEnds[0]).toMatchObject({
      toolCallId: 'tc_shell_abort',
      toolName: 'exec_shell',
      status: 'failed',
      isError: true,
    });
    expect(abortEvents.findIndex((e) => e.type === 'tool_end')).toBeLessThan(
      abortEvents.findIndex((e) => e.type === 'run_error'),
    );
    expect(abortResult.entries.some((e) => e.kind === 'approval_gate')).toBe(false);
    expect(abortResult.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_shell_abort' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);

    // 2) Control: explicit user denial remains blocked + approval_gate
    const denyEvents: RunStreamSseEvent[] = [];
    let denyTurn = 0;
    const denyResult = await runAdaptiveAgentLoop({
      prompt: 'Run a shell command',
      sessionId: 'sess-approval-deny',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: createWorkspace(),
      onLoopEvent: (ev) => denyEvents.push(ev),
      awaitToolApproval: async () => ({ approved: false, reason: 'User declined command' }),
      streamTurn: async (req) => {
        denyTurn += 1;
        if (denyTurn === 1) {
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'tool_use',
            thinking: '',
            text: '',
            toolCalls: [
              {
                id: 'tc_shell_deny',
                name: 'exec_shell',
                input: { command: 'echo hi' },
                inputJson: JSON.stringify({ command: 'echo hi' }),
              },
            ],
            resolvedModel: req.model.id,
            resolvedProvider: req.model.provider,
            ttftMs: 1,
            usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          thinking: '',
          text: 'Understood, skipping command.',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 20, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    expect(denyResult.ok).toBe(true);
    const denyEnds = denyEvents.filter((e) => e.type === 'tool_end');
    expect(denyEnds).toHaveLength(1);
    expect(denyEnds[0]).toMatchObject({
      toolCallId: 'tc_shell_deny',
      status: 'blocked',
      isError: true,
    });
    expect(denyResult.entries.some((e) => e.kind === 'approval_gate' && e.toolCallId === 'tc_shell_deny' && e.toolStatus === 'blocked')).toBe(true);
  });
});

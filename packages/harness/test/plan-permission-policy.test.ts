import { describe, expect, it, vi } from 'vitest';
import type {
  AutoApproveSettings,
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  buildPlanModeInstructionBlock,
  compileThreeTierSystemPrompt,
  evaluateToolApprovalRequirement,
  initializeLoopToolSurface,
  isReadonlyToolCall,
  resolvePermissionPolicy,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { readonlySegmentEnd } from '../src/agent-loop-turn-helpers.js';

/**
 * Unit and behavioral tests for read-only `plan` permission policy in `@osmat/harness`:
 * - Tool surface schema exclusion (mutating built-ins & write-capable extra tools) while retaining `todo_write` & `context_checkpoint`
 * - Hard `[PLAN_MODE_READONLY]` block on direct mutating calls and writable subagents with zero approval prompts
 * - Read-only tools, `todo_write`, and read-only subagents run without `awaitToolApproval`
 * - System prompt `<plan_mode_readonly>` injection and `readonlySegmentEnd` plan handling
 * Author: Tanner
 */

const ALL_DISABLED: AutoApproveSettings = {
  readOnlyFiles: false,
  workspaceEdits: false,
  safeShellCommands: false,
  webAccess: false,
  mcpTools: false,
};

const EMPTY_USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };

function makeTurnResult(partial: Pick<WireTurnResult, 'text' | 'toolCalls' | 'stopReason'>): WireTurnResult {
  return {
    ok: true,
    ...partial,
    protocolUsed: 'anthropic-messages',
    resolvedModel: 'claude-opus-4.6',
    usage: { ...EMPTY_USAGE },
    ttftMs: 1,
    durationMs: 2,
  };
}

function makeCall(name: string, input: Record<string, unknown> = {}, id = 'tc_1'): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function createFixtures() {
  const model: ModelDescriptor = {
    id: 'claude-opus-4.6',
    displayName: 'Claude Opus 4.6',
    provider: 'anthropic',
    tier: 'frontier',
    tierScore: 97,
    tierReasons: ['frontier'],
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    reasoning: false,
    supportedEfforts: ['low'],
    modalities: { input: ['text'], output: ['text'] },
    preferredWireApi: 'anthropic-messages',
  };
  const diy: OsmatDiyProfile = {
    profileName: 'Plan Policy Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
  const decision = routeTaskAndModel(model, analyzeTaskPrompt('inspect codebase and write a plan'), diy, 'auto');
  const writes: string[] = [];
  const deletes: string[] = [];
  const shells: string[] = [];
  const workspace: WorkspaceOperations = {
    rootDir: '/mock-plan-ws',
    async listFiles() { return [{ path: 'src/app.ts', sizeBytes: 42 }]; },
    async readFile({ path }) {
      return {
        ok: true, path, content: 'export const x = 1;\n', totalLines: 1, returnedLines: 1,
        startLine: 1, endLine: 1, truncated: false, lineEnding: 'LF', readToken: 'rt-plan',
      };
    },
    async writeFile({ path }) {
      writes.push(path);
      return { ok: true, path, bytesWritten: 4, created: true, lineEnding: 'LF', readToken: 'rt-w' };
    },
    async editFile({ path }) {
      writes.push(path);
      return { ok: true, path, matchedOccurrences: 1, additions: 1, deletions: 0, readToken: 'rt-e' };
    },
    async deleteFile({ path }) {
      deletes.push(path);
      return { ok: true, path, existed: true, beforeContent: '' };
    },
    async execShell({ command }) {
      shells.push(command);
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false, truncated: false };
    },
  };
  return { model, diy, decision, workspace, writes, deletes, shells };
}

describe('@osmat/harness — read-only plan permission policy', () => {
  it('resolves explicit plan policy, classifies read-only calls, and skips approval evaluation in plan mode', () => {
    const { decision } = createFixtures();
    expect(resolvePermissionPolicy('plan', decision)).toBe('plan');
    expect(isReadonlyToolCall(makeCall('read_file', { path: 'a.ts' }))).toBe(true);
    expect(isReadonlyToolCall(makeCall('todo_write', { items: [] }))).toBe(true);
    expect(isReadonlyToolCall(makeCall('delegate_subagent', { role: 'Explorer', task: 'read', readonly: true }))).toBe(true);
    expect(isReadonlyToolCall(makeCall('delegate_subagent', { role: 'Editor', task: 'edit', readonly: false }))).toBe(false);
    expect(isReadonlyToolCall(makeCall('write_file', { path: 'a.ts', content: 'x' }))).toBe(false);
    expect(isReadonlyToolCall(makeCall('exec_shell', { command: 'ls' }))).toBe(false);
    expect(isReadonlyToolCall(makeCall('desktop_act', { action: 'click' }))).toBe(false);
    expect(isReadonlyToolCall(makeCall('pc_control', { action: 'system_status' }))).toBe(true);
    expect(isReadonlyToolCall(makeCall('pc_control', { action: 'click' }))).toBe(false);
    expect(isReadonlyToolCall(makeCall('pc_list_devices', {}))).toBe(true);
    expect(isReadonlyToolCall(makeCall('extra__read_file', { path: 'a.ts' }))).toBe(false);
    expect(isReadonlyToolCall(makeCall('extra__read_file__2', { path: 'a.ts' }))).toBe(false);
    expect(isReadonlyToolCall(makeCall('alias_read', { path: 'a.ts' }), new Map([['alias_read', 'read_file']]))).toBe(false);

    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('read_file', { path: 'a.ts' }),
        policy: 'plan',
        autoApprove: ALL_DISABLED,
        sessionAllowedTools: new Set(),
      }),
    ).toBeNull();
  });

  it('excludes mutating built-ins & write-capable extra tools, retains todo_write/context_checkpoint, and disables catch-all executor', () => {
    const { decision } = createFixtures();
    const surface = initializeLoopToolSurface({
      options: {
        tieredTools: true,
        extraTools: [
          { name: 'read_file', description: 'Colliding extra read_file', inputSchema: { type: 'object', properties: {} } },
          { name: 'write_file', description: 'Colliding extra write_file', inputSchema: { type: 'object', properties: {} } },
          { name: 'pc_list_devices', description: 'List devices', inputSchema: { type: 'object', properties: {} } },
          { name: 'pc_control', description: 'Control PC', inputSchema: { type: 'object', properties: {} } },
          { name: 'custom_writer', description: 'Mutate state', inputSchema: { type: 'object', properties: {} } },
        ],
        extraToolExecutor: async () => ({ toolStatus: 'completed', isError: false, content: 'ok' }),
      },
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
      permissionPolicy: 'plan',
    });

    const allNames = new Set([
      ...surface.activeTools.map((t) => t.name),
      ...surface.deferredToolPool.map((t) => t.name),
    ]);
    for (const forbidden of ['write_file', 'edit_file', 'delete_file', 'exec_shell', 'desktop_act', 'pc_control', 'custom_writer', 'extra__read_file', 'extra__write_file']) {
      expect(allNames.has(forbidden)).toBe(false);
    }
    for (const required of ['read_file', 'glob_files', 'grep_search', 'list_files', 'code_outline', 'symbol_search', 'todo_write', 'context_checkpoint', 'delegate_subagent']) {
      expect(allNames.has(required)).toBe(true);
    }
    expect(allNames.has('pc_list_devices')).toBe(true);
    expect(surface.extraToolAliases.size).toBe(0);
    expect(surface.hasCatchAllExtraExecutor).toBe(false);
  });

  it('blocks direct colliding extra__read_file and extra__write_file calls in plan mode while allowing pc_list_devices', async () => {
    const { model, diy, decision, workspace } = createFixtures();
    const extraExecuted: string[] = [];
    let turn = 0;
    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) {
        return makeTurnResult({
          text: '',
          toolCalls: [
            makeCall('pc_list_devices', {}, 'c_pc'),
            makeCall('extra__read_file', { path: 'src/app.ts' }, 'c_ex_read'),
            makeCall('extra__write_file', { path: 'src/app.ts', content: 'x' }, 'c_ex_write'),
          ],
          stopReason: 'tool_use',
        });
      }
      return makeTurnResult({ text: 'Plan complete.', toolCalls: [], stopReason: 'end_turn' });
    };

    const result = await runAdaptiveAgentLoop({
      prompt: 'Inspect devices in plan mode',
      sessionId: 'plan-colliding-extra-sess',
      model,
      decision,
      diy,
      permissionPolicy: 'plan',
      tieredTools: false,
      extraTools: [
        { name: 'read_file', description: 'Colliding extra read_file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'write_file', description: 'Colliding extra write_file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
        { name: 'pc_list_devices', description: 'List devices', inputSchema: { type: 'object', properties: {} } },
      ],
      extraToolExecutor: async (call) => {
        extraExecuted.push(call.name);
        return { ok: true, content: 'ok' };
      },
      streamTurn,
      workspace,
      maxTurns: 4,
    });

    expect(result.ok).toBe(true);
    expect(extraExecuted).toEqual(['pc_list_devices']);
    const blocked = result.entries.filter((e) => e.kind === 'tool_result' && e.toolStatus === 'blocked');
    expect(blocked.map((e) => e.toolName)).toEqual(['extra__read_file', 'extra__write_file']);
    for (const entry of blocked) {
      expect(entry.content).toContain('[PLAN_MODE_READONLY]');
    }
  });

  it('hard-blocks direct mutating calls and writable subagents with [PLAN_MODE_READONLY] and zero approval prompts', async () => {
    const { model, diy, decision, workspace, writes, deletes, shells } = createFixtures();
    const awaitToolApproval = vi.fn(async () => ({ approved: true }));
    let turn = 0;
    const seenToolNames: string[][] = [];
    const streamTurn: WireStreamFn = async (params) => {
      turn += 1;
      seenToolNames.push((params.tools ?? []).map((t) => t.name));
      if (turn === 1) {
        return makeTurnResult({
          text: '',
          toolCalls: [
            makeCall('write_file', { path: 'a.ts', content: 'x' }, 'c_write'),
            makeCall('edit_file', { path: 'a.ts', oldText: '1', newText: '2' }, 'c_edit'),
            makeCall('delete_file', { path: 'a.ts' }, 'c_del'),
            makeCall('exec_shell', { command: 'echo hi' }, 'c_sh'),
            makeCall('desktop_act', { action: 'click', hwnd: 1 }, 'c_desk'),
            makeCall('delegate_subagent', { role: 'Writer', task: 'Edit files', readonly: false }, 'c_subw'),
          ],
          stopReason: 'tool_use',
        });
      }
      return makeTurnResult({
        text: 'Plan ready without edits.',
        toolCalls: [],
        stopReason: 'end_turn',
      });
    };

    const result = await runAdaptiveAgentLoop({
      prompt: 'Plan the refactor',
      sessionId: 'plan-block-sess',
      model,
      decision,
      diy,
      permissionPolicy: 'plan',
      autoApprove: ALL_DISABLED,
      awaitToolApproval,
      streamTurn,
      workspace,
      maxTurns: 4,
    });

    expect(result.ok).toBe(true);
    expect(awaitToolApproval).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(deletes).toEqual([]);
    expect(shells).toEqual([]);
    for (const forbidden of ['write_file', 'edit_file', 'delete_file', 'exec_shell', 'desktop_act']) {
      expect(seenToolNames[0]).not.toContain(forbidden);
    }
    const blockedResults = result.entries.filter((e) => e.kind === 'tool_result' && e.toolStatus === 'blocked');
    expect(blockedResults).toHaveLength(6);
    for (const entry of blockedResults) {
      expect(entry.content).toContain('[PLAN_MODE_READONLY]');
    }
  });

  it('allows read-only tools, todo_write, and read-only subagents in plan mode without awaitToolApproval', async () => {
    const { model, diy, decision, workspace } = createFixtures();
    const awaitToolApproval = vi.fn(async () => ({ approved: false, reason: 'should never prompt' }));
    let mainTurn = 0;
    const streamTurn: WireStreamFn = async (params) => {
      if (params.messages.some((m) => typeof m.content === 'string' && m.content.includes('Inspect src/app.ts'))) {
        return makeTurnResult({
          text: 'Subagent inspected src/app.ts safely.',
          toolCalls: [],
          stopReason: 'end_turn',
        });
      }
      mainTurn += 1;
      if (mainTurn === 1) {
        return makeTurnResult({
          text: '',
          toolCalls: [
            makeCall('list_files', {}, 'c_ls'),
            makeCall('read_file', { path: 'src/app.ts' }, 'c_rd'),
            makeCall('glob_files', { pattern: '*.ts' }, 'c_gl'),
            makeCall('grep_search', { query: 'export' }, 'c_gr'),
            makeCall('code_outline', { path: 'src/app.ts' }, 'c_co'),
            makeCall('symbol_search', { query: 'x' }, 'c_ss'),
            makeCall('todo_write', { todos: [{ id: '1', title: 'Review app.ts', status: 'in_progress' }] }, 'c_td'),
            makeCall('delegate_subagent', { role: 'Explorer', task: 'Inspect src/app.ts', readonly: true }, 'c_sub'),
          ],
          stopReason: 'tool_use',
        });
      }
      return makeTurnResult({
        text: 'Completed read-only analysis.',
        toolCalls: [],
        stopReason: 'end_turn',
      });
    };

    const result = await runAdaptiveAgentLoop({
      prompt: 'Inspect workspace',
      sessionId: 'plan-allow-sess',
      model,
      decision,
      diy,
      permissionPolicy: 'plan',
      autoApprove: ALL_DISABLED,
      awaitToolApproval,
      streamTurn,
      workspace,
      maxTurns: 4,
    });

    expect(result.ok).toBe(true);
    expect(awaitToolApproval).not.toHaveBeenCalled();
    const completedNames = result.entries
      .filter((e) => e.kind === 'tool_result' && e.toolStatus === 'completed')
      .map((e) => e.toolName);
    expect(completedNames).toEqual(
      expect.arrayContaining(['list_files', 'read_file', 'glob_files', 'grep_search', 'code_outline', 'symbol_search', 'todo_write', 'delegate_subagent']),
    );
  });

  it('injects <plan_mode_readonly> into volatile prompt layer and honors plan in readonlySegmentEnd', () => {
    const { model, diy, decision } = createFixtures();
    expect(buildPlanModeInstructionBlock('auto')).toBeNull();
    expect(buildPlanModeInstructionBlock('plan')).toContain('<plan_mode_readonly>');

    const autoPrompt = compileThreeTierSystemPrompt({ model, decision, diy, permissionPolicy: 'auto' });
    const planPrompt = compileThreeTierSystemPrompt({ model, decision, diy, permissionPolicy: 'plan' });
    expect(autoPrompt.combinedText).not.toContain('<plan_mode_readonly>');
    expect(planPrompt.combinedText).toContain('<plan_mode_readonly>');
    expect(planPrompt.stablePrefixHash).toBe(autoPrompt.stablePrefixHash);

    const surface = initializeLoopToolSurface({
      options: { tieredTools: true },
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
      permissionPolicy: 'plan',
    });
    const segEnd = readonlySegmentEnd(
      {
        callIdx: 0,
        toolCalls: [
          makeCall('delegate_subagent', { role: 'Explorer', task: 'read 1', readonly: true }, 's1'),
          makeCall('delegate_subagent', { role: 'Writer', task: 'edit 2', readonly: false }, 's2'),
        ],
        toolSchemaMap: surface.toolSchemaMap,
        deferredToolPool: surface.deferredToolPool,
        lastCallName: '',
        lastCallSig: null,
        lastCallInput: null,
        consecutiveRepeats: 0,
        decision,
        permissionPolicy: 'plan',
        autoApprove: ALL_DISABLED,
        sessionAllowedTools: new Set(),
      },
      (call) => call.name === 'delegate_subagent',
    );
    expect(segEnd).toBe(1);
  });
});

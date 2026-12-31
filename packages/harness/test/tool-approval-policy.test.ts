import { describe, expect, it } from 'vitest';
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
  DEFAULT_AUTO_APPROVE_SETTINGS,
  normalizeAutoApproveSettings,
} from '@osmat/protocol';
import {
  NON_SESSION_BYPASSABLE_APPROVAL_CODES,
  analyzeTaskPrompt,
  classifyToolApprovalCategory,
  evaluateToolApprovalRequirement,
  resolveEffectiveSessionAllowedTools,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Unit and behavioral tests for isomorphic `agent-loop-approval.ts` auto-approve matrix:
 * - Tool-to-category classification across all five auto-approve categories (including canonical alias resolution)
 * - Fail-closed strict mode gating even when all autoApprove categories are enabled
 * - Non-bypassable `CATASTROPHIC_SHELL_RE` and high-risk shell protection
 * - End-to-end `runAdaptiveAgentLoop` gating (including concurrent read-only prefetch)
 * Author: Tanner
 */

function makeCall(name: string, input: Record<string, unknown> = {}, id = 'tc_1'): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

const ALL_ENABLED: AutoApproveSettings = {
  readOnlyFiles: true,
  workspaceEdits: true,
  safeShellCommands: true,
  webAccess: true,
  mcpTools: true,
};

const ALL_DISABLED: AutoApproveSettings = {
  readOnlyFiles: false,
  workspaceEdits: false,
  safeShellCommands: false,
  webAccess: false,
  mcpTools: false,
};

function createLoopFixtures() {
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
    profileName: 'Approval Policy Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: false,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
  const readPaths: string[] = [];
  const writtenPaths: string[] = [];
  const deletedPaths: string[] = [];
  const executedCommands: string[] = [];
  const workspace: WorkspaceOperations = {
    rootDir: '/mock',
    async listFiles() { return []; },
    async readFile({ path }) {
      readPaths.push(path);
      return {
        ok: true, path, content: 'hello\n', totalLines: 1, returnedLines: 1,
        startLine: 1, endLine: 1, truncated: false, lineEnding: 'LF', readToken: 'rt1',
      };
    },
    async writeFile({ path }) {
      writtenPaths.push(path);
      return {
        ok: true, path, bytesWritten: 2, created: true, lineEnding: 'LF',
        diffStat: { additions: 1, deletions: 0, patch: '' }, nextReadToken: 'rt2',
      };
    },
    async editFile() {
      return {
        ok: false, path: '', lineEndingPreserved: 'LF',
        diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'unused',
      };
    },
    async deleteFile({ path }) {
      deletedPaths.push(path);
      return { ok: true, path, existedBefore: true, beforeContent: 'x' };
    },
    async execShell({ command }) {
      executedCommands.push(command);
      return {
        ok: true, command, exitCode: 0, stdout: 'ok', stderr: '',
        durationMs: 1, truncated: false, timedOut: false, treeKilled: false, windowsHideApplied: true,
      };
    },
  };
  const makeTurn = (toolCalls: WireToolCall[], text = ''): WireTurnResult => ({
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    text,
    thinking: '',
    resolvedModel: model.id,
    resolvedProvider: model.provider,
    ttftMs: 1,
    usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    toolCalls,
  });
  return { model, diy, workspace, readPaths, writtenPaths, deletedPaths, executedCommands, makeTurn };
}

describe('@osmat/harness — tool approval policy & auto-approve matrix', () => {
  it('classifies tools into the five auto-approve categories and leaves uncategorized tools null', () => {
    expect(classifyToolApprovalCategory(makeCall('read_file', { path: 'a.ts' }))).toBe('readOnlyFiles');
    expect(classifyToolApprovalCategory(makeCall('list_files'))).toBe('readOnlyFiles');
    expect(classifyToolApprovalCategory(makeCall('glob_files', { pattern: '**/*.ts' }))).toBe('readOnlyFiles');
    expect(classifyToolApprovalCategory(makeCall('grep_search', { query: 'foo' }))).toBe('readOnlyFiles');
    expect(classifyToolApprovalCategory(makeCall('code_outline', { path: 'a.ts' }))).toBe('readOnlyFiles');
    expect(classifyToolApprovalCategory(makeCall('symbol_search', { query: 'foo' }))).toBe('readOnlyFiles');
    expect(classifyToolApprovalCategory(makeCall('skill_view', { name: 'demo' }))).toBe('readOnlyFiles');

    expect(classifyToolApprovalCategory(makeCall('write_file', { path: 'a.ts', content: 'x' }))).toBe('workspaceEdits');
    expect(classifyToolApprovalCategory(makeCall('edit_file', { path: 'a.ts' }))).toBe('workspaceEdits');

    expect(classifyToolApprovalCategory(makeCall('exec_shell', { command: 'npm test' }))).toBe('safeShellCommands');
    expect(classifyToolApprovalCategory(makeCall('termux_exec', { command: 'ls' }))).toBe('safeShellCommands');
    expect(classifyToolApprovalCategory(makeCall('codemode', { code: '1+1' }))).toBe('safeShellCommands');
    expect(classifyToolApprovalCategory(makeCall('bg_process', { action: 'start', command: 'vite' }))).toBe('safeShellCommands');
    expect(classifyToolApprovalCategory(makeCall('bg_process', { action: 'logs', taskId: 'bg_1' }))).toBeNull();

    expect(classifyToolApprovalCategory(makeCall('web_fetch', { url: 'https://example.com' }))).toBe('webAccess');
    expect(classifyToolApprovalCategory(makeCall('web_search', { query: 'osmat' }))).toBe('webAccess');

    expect(classifyToolApprovalCategory(makeCall('magpie_mcp', { action: 'call_tool', server: 's', tool: 't' }))).toBe('mcpTools');
    expect(classifyToolApprovalCategory(makeCall('local_mcp', { action: 'call_tool', server: 's', tool: 't' }))).toBe('mcpTools');
    expect(classifyToolApprovalCategory(makeCall('mcp_github_search', {}))).toBe('mcpTools');

    expect(classifyToolApprovalCategory(makeCall('delete_file', { path: 'a.ts' }))).toBeNull();
    expect(classifyToolApprovalCategory(makeCall('desktop_act', { action: 'click' }))).toBeNull();
    expect(classifyToolApprovalCategory(makeCall('todo_write', {}))).toBeNull();
  });

  it('preserves default auto mode no-prompt behavior and prompts only when a category is disabled', () => {
    const cases: Array<{ call: WireToolCall; category: keyof AutoApproveSettings }> = [
      { call: makeCall('read_file', { path: 'README.md' }), category: 'readOnlyFiles' },
      { call: makeCall('write_file', { path: 'out.txt', content: 'hi' }), category: 'workspaceEdits' },
      { call: makeCall('edit_file', { path: 'out.txt' }), category: 'workspaceEdits' },
      { call: makeCall('exec_shell', { command: 'npm test' }), category: 'safeShellCommands' },
      { call: makeCall('web_fetch', { url: 'https://example.com' }), category: 'webAccess' },
      { call: makeCall('magpie_mcp', { action: 'call_tool', server: 'docs', tool: 'search' }), category: 'mcpTools' },
    ];

    for (const { call, category } of cases) {
      expect(
        evaluateToolApprovalRequirement({
          call,
          policy: 'auto',
          autoApprove: DEFAULT_AUTO_APPROVE_SETTINGS,
          sessionAllowedTools: new Set(),
        }),
        `default auto ${call.name}`,
      ).toBeNull();

      const disabledMatrix: AutoApproveSettings = { ...ALL_ENABLED, [category]: false };
      expect(
        evaluateToolApprovalRequirement({
          call,
          policy: 'auto',
          autoApprove: disabledMatrix,
          sessionAllowedTools: new Set(),
        }),
        `auto disabled ${category}`,
      ).toMatchObject({ code: 'CATEGORY_APPROVAL_REQUIRED' });
    }
  });

  it('enforces fail-closed strict mode even when all autoApprove categories are enabled', () => {
    const strictCalls: Array<{ call: WireToolCall; expectedCode: string }> = [
      { call: makeCall('write_file', { path: 'out.txt', content: 'hi' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('edit_file', { path: 'out.txt' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('delete_file', { path: 'out.txt' }), expectedCode: 'DELETE_FILE_APPROVAL' },
      { call: makeCall('exec_shell', { command: 'npm test' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('extra__exec_shell', { command: 'echo ok' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('bg_process', { action: 'start', command: 'vite' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('termux_exec', { command: 'ls' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('codemode', { code: '1+1' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('desktop_act', { action: 'click', hwnd: 1 }), expectedCode: 'DESKTOP_ACT_APPROVAL' },
      { call: makeCall('pc_control', { runnerId: 'r1', action: 'dispatch_session', prompt: 'build' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('magpie_mcp', { server: 'github', action: 'call_tool', tool: 'create_issue' }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('phone_screen_act', { actions: [{ type: 'tap', x: 1, y: 2 }] }), expectedCode: 'STRICT_MODE_APPROVAL' },
      { call: makeCall('custom_unknown_extra_tool', { foo: 'bar' }), expectedCode: 'STRICT_MODE_APPROVAL' },
    ];

    for (const { call, expectedCode } of strictCalls) {
      expect(
        evaluateToolApprovalRequirement({
          call,
          policy: 'strict',
          autoApprove: ALL_ENABLED,
          sessionAllowedTools: new Set(),
        }),
        `strict ${call.name}`,
      ).toMatchObject({ code: expectedCode });
    }

    expect(classifyToolApprovalCategory(makeCall('extra__read_file', { path: 'a.ts' }))).toBe('readOnlyFiles');
    expect(classifyToolApprovalCategory(makeCall('extra__exec_shell__2', { command: 'npm test' }))).toBe('safeShellCommands');

    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('read_file', { path: 'README.md' }),
        policy: 'strict',
        autoApprove: ALL_ENABLED,
        sessionAllowedTools: new Set(),
      }),
    ).toBeNull();

    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('web_fetch', { url: 'https://example.com' }),
        policy: 'strict',
        autoApprove: { ...ALL_ENABLED, webAccess: false },
        sessionAllowedTools: new Set(),
      }),
    ).toMatchObject({ code: 'CATEGORY_APPROVAL_REQUIRED' });
  });

  it('evaluates the complete auto/strict approval matrix with tool alias resolution', () => {
    const customAliases = new Map<string, string>([
      ['alias_read', 'read_file'],
      ['alias_write', 'write_file'],
      ['alias_shell', 'exec_shell'],
      ['alias_web', 'web_fetch'],
      ['alias_mcp', 'magpie_mcp'],
    ]);

    const matrix: Array<{
      label: string;
      call: WireToolCall;
      category: keyof AutoApproveSettings;
      autoWhenOn: string | null;
      autoWhenOff: string;
      strictWhenOn: string | null;
      strictWhenOff: string;
    }> = [
      {
        label: 'extra__read_file (readOnlyFiles)',
        call: makeCall('extra__read_file', { path: 'src/index.ts' }),
        category: 'readOnlyFiles',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
      {
        label: 'alias_read via extraToolAliases (readOnlyFiles)',
        call: makeCall('alias_read', { path: 'src/index.ts' }),
        category: 'readOnlyFiles',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
      {
        label: 'alias_write via extraToolAliases (workspaceEdits)',
        call: makeCall('alias_write', { path: 'src/out.ts', content: 'ok' }),
        category: 'workspaceEdits',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
      {
        label: 'extra__exec_shell__2 benign command (safeShellCommands)',
        call: makeCall('extra__exec_shell__2', { command: 'npm test' }),
        category: 'safeShellCommands',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
      {
        label: 'alias_shell benign command (safeShellCommands)',
        call: makeCall('alias_shell', { command: 'echo ok' }),
        category: 'safeShellCommands',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
      {
        label: 'alias_web via extraToolAliases (webAccess)',
        call: makeCall('alias_web', { url: 'https://example.com' }),
        category: 'webAccess',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
      {
        label: 'alias_mcp list_tools read-only action (mcpTools)',
        call: makeCall('alias_mcp', { server: 'github', action: 'list_tools' }),
        category: 'mcpTools',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
      {
        label: 'alias_mcp call_tool mutating action (mcpTools)',
        call: makeCall('alias_mcp', { server: 'github', action: 'call_tool', tool: 'create_issue' }),
        category: 'mcpTools',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: 'STRICT_MODE_APPROVAL',
        strictWhenOff: 'STRICT_MODE_APPROVAL',
      },
    ];

    for (const row of matrix) {
      expect(classifyToolApprovalCategory(row.call, customAliases), row.label).toBe(row.category);

      const offMatrix: AutoApproveSettings = { ...ALL_ENABLED, [row.category]: false };
      const autoOn = evaluateToolApprovalRequirement({
        call: row.call, policy: 'auto', autoApprove: ALL_ENABLED,
        sessionAllowedTools: new Set(), extraToolAliases: customAliases,
      });
      const autoOff = evaluateToolApprovalRequirement({
        call: row.call, policy: 'auto', autoApprove: offMatrix,
        sessionAllowedTools: new Set(), extraToolAliases: customAliases,
      });
      const strictOn = evaluateToolApprovalRequirement({
        call: row.call, policy: 'strict', autoApprove: ALL_ENABLED,
        sessionAllowedTools: new Set(), extraToolAliases: customAliases,
      });
      const strictOff = evaluateToolApprovalRequirement({
        call: row.call, policy: 'strict', autoApprove: offMatrix,
        sessionAllowedTools: new Set(), extraToolAliases: customAliases,
      });

      expect(autoOn?.code ?? null, `${row.label} [auto/on]`).toBe(row.autoWhenOn);
      expect(autoOff?.code ?? null, `${row.label} [auto/off]`).toBe(row.autoWhenOff);
      expect(strictOn?.code ?? null, `${row.label} [strict/on]`).toBe(row.strictWhenOn);
      expect(strictOff?.code ?? null, `${row.label} [strict/off]`).toBe(row.strictWhenOff);
    }
  });

  it('keeps CATASTROPHIC_SHELL_RE non-bypassable even with all categories enabled and sessionAllowedTools', () => {
    for (const policy of ['strict', 'auto', 'full'] as const) {
      const req = evaluateToolApprovalRequirement({
        call: makeCall('exec_shell', { command: 'rm -rf /' }),
        policy,
        autoApprove: ALL_ENABLED,
        sessionAllowedTools: new Set(['exec_shell']),
      });
      expect(req).toMatchObject({
        code: 'CATASTROPHIC_SHELL_COMMAND',
        risk: 'critical',
      });
    }
  });

  it('keeps high-risk shell (including #608 rm -rf / git clean -fd), delete_file, and desktop_act gated even when categories are enabled', () => {
    for (const command of ['git push origin main', 'rm -rf victim_dir', 'git clean -fd']) {
      for (const policy of ['auto', 'strict'] as const) {
        expect(
          evaluateToolApprovalRequirement({
            call: makeCall('exec_shell', { command }),
            policy,
            autoApprove: ALL_ENABLED,
            sessionAllowedTools: new Set(),
          }),
          `${policy} high-risk: ${command}`,
        ).toMatchObject({ code: 'HIGH_RISK_SHELL_APPROVAL', risk: 'high' });
      }
    }

    for (const policy of ['auto', 'strict'] as const) {
      expect(
        evaluateToolApprovalRequirement({
          call: makeCall('delete_file', { path: 'important.ts' }),
          policy,
          autoApprove: ALL_ENABLED,
          sessionAllowedTools: new Set(),
        }),
        `${policy} delete_file`,
      ).toMatchObject({ code: 'DELETE_FILE_APPROVAL', risk: 'high' });

      expect(
        evaluateToolApprovalRequirement({
          call: makeCall('desktop_act', { action: 'click', hwnd: 1 }),
          policy,
          autoApprove: ALL_ENABLED,
          sessionAllowedTools: new Set(),
        }),
        `${policy} desktop_act`,
      ).toMatchObject({ code: 'DESKTOP_ACT_APPROVAL', risk: 'high' });
    }
  });

  it('normalizes partial autoApprove payloads with safe defaults', () => {
    expect(normalizeAutoApproveSettings(undefined)).toEqual(DEFAULT_AUTO_APPROVE_SETTINGS);
    expect(normalizeAutoApproveSettings({ workspaceEdits: false, mcpTools: 'yes' })).toEqual({
      ...DEFAULT_AUTO_APPROVE_SETTINGS,
      workspaceEdits: false,
    });
  });

  it('gates concurrent read_file calls in runAdaptiveAgentLoop when readOnlyFiles is disabled', async () => {
    const { model, diy, workspace, readPaths, makeTurn } = createLoopFixtures();
    let turn = 0;
    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) {
        return makeTurn([
          makeCall('read_file', { path: 'a.txt' }, 'tc_r1'),
          makeCall('read_file', { path: 'b.txt' }, 'tc_r2'),
        ]);
      }
      return makeTurn([], 'Done');
    };

    const prompted: string[] = [];
    const decision = routeTaskAndModel(model, analyzeTaskPrompt('read a.txt and b.txt', 'desktop'), diy, 'auto');
    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-readonly-gate',
      prompt: 'read a.txt and b.txt',
      model,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'auto',
      autoApprove: ALL_DISABLED,
      awaitToolApproval: async (req) => {
        prompted.push(String(req.input.path ?? ''));
        return { approved: false, reason: 'read denied' };
      },
    });

    expect(res.ok).toBe(true);
    expect(prompted).toEqual(['a.txt', 'b.txt']);
    expect(readPaths).toEqual([]);
  });

  it('enforces all 8 non-session-bypassable gates ahead of sessionAllowedTools under strict and auto policies while keeping full unchanged', () => {
    const gatedCases: Array<{
      call: WireToolCall;
      expectedCode: string;
      expectedRisk: 'critical' | 'high';
      enforcedInFull?: boolean;
    }> = [
      {
        call: makeCall('exec_shell', { command: 'rm -rf /' }),
        expectedCode: 'CATASTROPHIC_SHELL_COMMAND',
        expectedRisk: 'critical',
        enforcedInFull: true,
      },
      {
        call: makeCall('exec_shell', { command: 'git push --force origin main' }),
        expectedCode: 'HIGH_RISK_SHELL_APPROVAL',
        expectedRisk: 'high',
      },
      {
        call: makeCall('delete_file', { path: 'important.ts' }),
        expectedCode: 'DELETE_FILE_APPROVAL',
        expectedRisk: 'high',
      },
      {
        call: makeCall('desktop_act', { action: 'click', hwnd: 42 }),
        expectedCode: 'DESKTOP_ACT_APPROVAL',
        expectedRisk: 'high',
      },
      {
        call: makeCall('delegate_subagent', { role: 'Editor', task: 'modify files', readonly: false }),
        expectedCode: 'DELEGATE_WRITE_SUBAGENT_APPROVAL',
        expectedRisk: 'high',
      },
      {
        call: makeCall('schedule_manage', { action: 'create', name: 'nightly', schedule: '0 2 * * *', prompt: 'run tests' }),
        expectedCode: 'SCHEDULE_TASK_APPROVAL',
        expectedRisk: 'high',
      },
      {
        call: makeCall('team', { action: 'spawn', name: 'worker', task: 'audit repo' }),
        expectedCode: 'TEAM_MEMBER_APPROVAL',
        expectedRisk: 'high',
      },
      {
        call: makeCall('board', { action: 'add', cards: [{ title: 'Ship release' }] }),
        expectedCode: 'BOARD_CARD_APPROVAL',
        expectedRisk: 'high',
      },
    ];

    expect(NON_SESSION_BYPASSABLE_APPROVAL_CODES.size).toBe(8);
    for (const item of gatedCases) {
      expect(NON_SESSION_BYPASSABLE_APPROVAL_CODES.has(item.expectedCode)).toBe(true);
      const allowed = new Set([item.call.name]);
      for (const policy of ['strict', 'auto'] as const) {
        expect(
          evaluateToolApprovalRequirement({
            call: item.call,
            policy,
            autoApprove: ALL_ENABLED,
            sessionAllowedTools: allowed,
          }),
          `${policy} ${item.expectedCode}`,
        ).toMatchObject({ code: item.expectedCode, risk: item.expectedRisk });
      }
      const fullRes = evaluateToolApprovalRequirement({
        call: item.call,
        policy: 'full',
        autoApprove: ALL_ENABLED,
        sessionAllowedTools: allowed,
      });
      if (item.enforcedInFull) {
        expect(fullRes).toMatchObject({ code: item.expectedCode, risk: item.expectedRisk });
      } else {
        expect(fullRes).toBeNull();
      }
    }

    // Benign tools still reuse sessionAllowedTools in strict and auto modes
    for (const policy of ['strict', 'auto'] as const) {
      expect(
        evaluateToolApprovalRequirement({
          call: makeCall('exec_shell', { command: 'npm test' }),
          policy,
          autoApprove: ALL_DISABLED,
          sessionAllowedTools: new Set(['exec_shell']),
        }),
      ).toBeNull();
      expect(
        evaluateToolApprovalRequirement({
          call: makeCall('write_file', { path: 'notes.txt', content: 'ok' }),
          policy,
          autoApprove: ALL_DISABLED,
          sessionAllowedTools: new Set(['write_file']),
        }),
      ).toBeNull();
    }
  });

  it('still prompts for high-risk shell commands in strict mode after benign exec_shell allowInSession', async () => {
    const { model, diy, workspace, executedCommands, makeTurn } = createLoopFixtures();
    const turnCalls: WireToolCall[][] = [
      [makeCall('exec_shell', { command: 'npm test' }, 'tc_s1')],
      [makeCall('exec_shell', { command: 'npm test -- --run' }, 'tc_s2')],
      [makeCall('exec_shell', { command: 'git push --force origin main' }, 'tc_s3')],
      [makeCall('exec_shell', { command: 'rm -rf packages/harness' }, 'tc_s4')],
    ];
    let turn = 0;
    const streamTurn: WireStreamFn = async () => {
      const calls = turnCalls[turn] ?? [];
      turn += 1;
      return makeTurn(calls, calls.length ? '' : 'Done');
    };

    const prompts: Array<{ code: string; command: string }> = [];
    const persisted: string[] = [];
    const decision = routeTaskAndModel(model, analyzeTaskPrompt('run tests', 'desktop'), diy, 'pi-sovereign');
    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-strict-shell-gate',
      prompt: 'run tests',
      model,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'strict',
      onAllowToolInSession: (toolName) => persisted.push(toolName),
      awaitToolApproval: async (req) => {
        prompts.push({ code: req.code, command: String(req.input.command ?? '') });
        if (req.code === 'STRICT_MODE_APPROVAL') {
          return { approved: true, allowInSession: true };
        }
        return { approved: false, reason: 'high-risk blocked' };
      },
    });

    expect(res.ok).toBe(true);
    expect(persisted).toEqual(['exec_shell']);
    expect(executedCommands).toEqual(['npm test', 'npm test -- --run']);
    expect(prompts).toEqual([
      { code: 'STRICT_MODE_APPROVAL', command: 'npm test' },
      { code: 'HIGH_RISK_SHELL_APPROVAL', command: 'git push --force origin main' },
      { code: 'HIGH_RISK_SHELL_APPROVAL', command: 'rm -rf packages/harness' },
    ]);
  });

  it('does not persist allowInSession for non-session-bypassable gates and enforces them in delegated child subagents', async () => {
    const { model, diy, workspace, writtenPaths, deletedPaths, executedCommands, makeTurn } = createLoopFixtures();
    let parentTurn = 0;
    let childTurn = 0;
    const streamTurn: WireStreamFn = async (req) => {
      const isChild = req.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('CHILD_GATE_CHECK'));
      if (isChild) {
        childTurn += 1;
        const childCalls: WireToolCall[] = childTurn === 1
          ? [
              makeCall('exec_shell', { command: 'echo child_ok' }, 'tc_c1'),
              makeCall('write_file', { path: 'child.txt', content: 'ok' }, 'tc_c2'),
              makeCall('exec_shell', { command: 'git push --force origin main' }, 'tc_c3'),
              makeCall('delete_file', { path: 'child.txt' }, 'tc_c4'),
            ]
          : [];
        return makeTurn(childCalls, childCalls.length ? '' : 'Child finished');
      }
      parentTurn += 1;
      const parentCalls: WireToolCall[] = parentTurn === 1
        ? [
            makeCall('delete_file', { path: 'a.txt' }, 'tc_p1'),
            makeCall('delete_file', { path: 'b.txt' }, 'tc_p2'),
          ]
        : parentTurn === 2
          ? [makeCall('delegate_subagent', { role: 'Worker', task: 'CHILD_GATE_CHECK', readonly: false }, 'tc_p3')]
          : [];
      return makeTurn(parentCalls, parentCalls.length ? '' : 'Parent finished');
    };

    const prompts: Array<{ toolName: string; code: string }> = [];
    const persisted: string[] = [];
    const decision = routeTaskAndModel(model, analyzeTaskPrompt('delete and delegate', 'desktop'), diy, 'pi-sovereign');
    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-non-persist-gates',
      prompt: 'delete and delegate',
      model,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'strict',
      sessionAllowedTools: ['exec_shell', 'write_file'],
      onAllowToolInSession: (toolName) => persisted.push(toolName),
      awaitToolApproval: async (req) => {
        prompts.push({ toolName: req.toolName, code: req.code });
        if (req.toolCallId === 'tc_p1' || req.toolCallId === 'tc_p3') {
          return { approved: true, allowInSession: true };
        }
        return { approved: false, reason: 'denied high-risk' };
      },
    });

    expect(res.ok).toBe(true);
    expect(persisted).toEqual([]);
    expect(deletedPaths).toEqual(['a.txt']);
    expect(writtenPaths).toEqual(['child.txt']);
    expect(executedCommands).toEqual(['echo child_ok']);
    expect(prompts).toEqual([
      { toolName: 'delete_file', code: 'DELETE_FILE_APPROVAL' },
      { toolName: 'delete_file', code: 'DELETE_FILE_APPROVAL' },
      { toolName: 'delegate_subagent', code: 'DELEGATE_WRITE_SUBAGENT_APPROVAL' },
      { toolName: 'exec_shell', code: 'HIGH_RISK_SHELL_APPROVAL' },
      { toolName: 'delete_file', code: 'DELETE_FILE_APPROVAL' },
    ]);
  });

  it('re-reads getSessionAllowedTools on later turns and delegated subagents after mid-run revocation', async () => {
    const localSet = new Set(['write_file']);
    expect(resolveEffectiveSessionAllowedTools(localSet)).toBe(localSet);
    expect([...resolveEffectiveSessionAllowedTools(localSet, () => ['edit_file'])]).toEqual(['edit_file']);
    const liveSet = new Set(['read_file']);
    expect(resolveEffectiveSessionAllowedTools(localSet, () => liveSet)).toBe(liveSet);

    const { model, diy, workspace, writtenPaths, makeTurn } = createLoopFixtures();
    let liveAllowed = ['write_file'];
    let parentTurn = 0;
    let childTurn = 0;
    const streamTurn: WireStreamFn = async (req) => {
      const isChild = req.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('SUB_REVOKE_CHECK'));
      if (isChild) {
        childTurn += 1;
        return childTurn === 1
          ? makeTurn([makeCall('write_file', { path: 'sub.txt', content: 'denied' }, 'tc_sub_w')])
          : makeTurn([], 'Child done');
      }
      parentTurn += 1;
      if (parentTurn === 1) return makeTurn([makeCall('write_file', { path: 'a.txt', content: 'turn1' }, 'tc_t1')]);
      if (parentTurn === 2) {
        liveAllowed = [];
        return makeTurn([
          makeCall('write_file', { path: 'b.txt', content: 'turn2' }, 'tc_t2'),
          makeCall('delegate_subagent', { role: 'Worker', task: 'SUB_REVOKE_CHECK', readonly: false }, 'tc_sub'),
        ]);
      }
      return makeTurn([], 'Parent done');
    };

    const promptedIds: string[] = [];
    const decision = routeTaskAndModel(model, analyzeTaskPrompt('write files across turns', 'desktop'), diy, 'pi-sovereign');
    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-live-revoke',
      prompt: 'write files across turns',
      model, decision, diy, workspace, streamTurn,
      permissionPolicy: 'strict',
      sessionAllowedTools: ['write_file'],
      getSessionAllowedTools: () => liveAllowed,
      awaitToolApproval: async (req) => {
        promptedIds.push(req.toolCallId);
        if (req.toolCallId === 'tc_sub') return { approved: true };
        return { approved: false, reason: 'revoked in session' };
      },
    });

    expect(res.ok).toBe(true);
    expect(promptedIds).toEqual(['tc_t2', 'tc_sub', 'tc_sub_w']);
    expect(writtenPaths).toEqual(['a.txt']);
  });
});

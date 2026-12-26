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
  analyzeTaskPrompt,
  classifyToolApprovalCategory,
  evaluateToolApprovalRequirement,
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
    const strictCalls: WireToolCall[] = [
      makeCall('write_file', { path: 'out.txt', content: 'hi' }),
      makeCall('edit_file', { path: 'out.txt' }),
      makeCall('delete_file', { path: 'out.txt' }),
      makeCall('exec_shell', { command: 'npm test' }),
      makeCall('extra__exec_shell', { command: 'echo ok' }),
      makeCall('bg_process', { action: 'start', command: 'vite' }),
      makeCall('termux_exec', { command: 'ls' }),
      makeCall('codemode', { code: '1+1' }),
      makeCall('desktop_act', { action: 'click', hwnd: 1 }),
      makeCall('pc_control', { runnerId: 'r1', action: 'dispatch_session', prompt: 'build' }),
      makeCall('magpie_mcp', { server: 'github', action: 'call_tool', tool: 'create_issue' }),
      makeCall('phone_screen_act', { actions: [{ type: 'tap', x: 1, y: 2 }] }),
      makeCall('custom_unknown_extra_tool', { foo: 'bar' }),
    ];

    for (const call of strictCalls) {
      expect(
        evaluateToolApprovalRequirement({
          call,
          policy: 'strict',
          autoApprove: ALL_ENABLED,
          sessionAllowedTools: new Set(),
        }),
        `strict ${call.name}`,
      ).toMatchObject({ code: 'STRICT_MODE_APPROVAL' });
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
        strictWhenOn: null,
        strictWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
      },
      {
        label: 'alias_read via extraToolAliases (readOnlyFiles)',
        call: makeCall('alias_read', { path: 'src/index.ts' }),
        category: 'readOnlyFiles',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: null,
        strictWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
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
        strictWhenOn: null,
        strictWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
      },
      {
        label: 'alias_mcp list_tools read-only action (mcpTools)',
        call: makeCall('alias_mcp', { server: 'github', action: 'list_tools' }),
        category: 'mcpTools',
        autoWhenOn: null,
        autoWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
        strictWhenOn: null,
        strictWhenOff: 'CATEGORY_APPROVAL_REQUIRED',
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
      expect(
        evaluateToolApprovalRequirement({
          call: makeCall('exec_shell', { command }),
          policy: 'auto',
          autoApprove: ALL_ENABLED,
          sessionAllowedTools: new Set(),
        }),
        `auto high-risk: ${command}`,
      ).toMatchObject({ code: 'HIGH_RISK_SHELL_APPROVAL', risk: 'high' });

      expect(
        evaluateToolApprovalRequirement({
          call: makeCall('exec_shell', { command }),
          policy: 'strict',
          autoApprove: ALL_ENABLED,
          sessionAllowedTools: new Set(),
        }),
        `strict high-risk: ${command}`,
      ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'high' });
    }

    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('delete_file', { path: 'important.ts' }),
        policy: 'auto',
        autoApprove: ALL_ENABLED,
        sessionAllowedTools: new Set(),
      }),
    ).toMatchObject({ code: 'DELETE_FILE_APPROVAL', risk: 'high' });

    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('desktop_act', { action: 'click', hwnd: 1 }),
        policy: 'strict',
        autoApprove: ALL_ENABLED,
        sessionAllowedTools: new Set(),
      }),
    ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'high' });
  });

  it('normalizes partial autoApprove payloads with safe defaults', () => {
    expect(normalizeAutoApproveSettings(undefined)).toEqual(DEFAULT_AUTO_APPROVE_SETTINGS);
    expect(normalizeAutoApproveSettings({ workspaceEdits: false, mcpTools: 'yes' })).toEqual({
      ...DEFAULT_AUTO_APPROVE_SETTINGS,
      workspaceEdits: false,
    });
  });

  it('gates concurrent read_file calls in runAdaptiveAgentLoop when readOnlyFiles is disabled', async () => {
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
      profileName: 'AutoApprove Test',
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
        return {
          ok: true, path, bytesWritten: 0, created: true, lineEnding: 'LF',
          diffStat: { additions: 0, deletions: 0, patch: '' }, nextReadToken: 'rt2',
        };
      },
      async editFile() {
        return {
          ok: false, path: '', lineEndingPreserved: 'LF',
          diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'unused',
        };
      },
      async execShell({ command }) {
        return {
          ok: true, command, exitCode: 0, stdout: '', stderr: '',
          durationMs: 1, truncated: false, timedOut: false, treeKilled: false, windowsHideApplied: true,
        };
      },
    };

    let turn = 0;
    const streamTurn: WireStreamFn = async (): Promise<WireTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use',
          text: '', thinking: '', resolvedModel: model.id, resolvedProvider: model.provider,
          ttftMs: 1, usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          toolCalls: [
            makeCall('read_file', { path: 'a.txt' }, 'tc_r1'),
            makeCall('read_file', { path: 'b.txt' }, 'tc_r2'),
          ],
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn',
        text: 'Done', thinking: '', resolvedModel: model.id, resolvedProvider: model.provider,
        ttftMs: 1, usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        toolCalls: [],
      };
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
});

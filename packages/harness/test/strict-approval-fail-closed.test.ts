import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  PermissionPolicy,
  WireStreamFn,
  WireToolCall,
  WireToolSchema,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  evaluateToolApprovalRequirement,
  resolveCanonicalToolName,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Behavioral regression tests for fail-closed strict approval gating,
 * multi-action read-only exemptions, and canonical alias resolution.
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
  reasoning: false,
  supportedEfforts: ['low', 'medium'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Strict Approval Fail-Closed',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'omo-guarded',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: false,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: 'Maintain strict LF line endings.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function makeCall(name: string, input: Record<string, unknown> = {}, id = `tc_${name}`): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function makeTurnResult(partial: Partial<WireTurnResult>): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    text: '',
    thinking: '',
    toolCalls: [],
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: FRONTIER_MODEL.provider,
    ttftMs: 5,
    usage: { inputTokens: 20, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...partial,
  };
}

function createStubWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/workspace',
    listFiles: async () => [],
    readFile: async () => ({ content: '', lineCount: 0, readToken: 'tok' }),
    writeFile: async () => ({ bytesWritten: 0, lineCount: 0, created: false }),
    editFile: async () => ({ replaced: 0, lineCount: 0 }),
    deleteFile: async () => ({ deleted: false }),
    execShell: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
  };
}

describe('fail-closed strict approval evaluation', () => {
  it('gates all 5 reproduction cases under policy: strict', () => {
    const pcDispatch = evaluateToolApprovalRequirement({
      call: makeCall('pc_control', { runnerId: 'runner-1', action: 'dispatch_session', prompt: 'run deploy' }),
      policy: 'strict',
      sessionAllowedTools: new Set(),
    });
    expect(pcDispatch).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'high' });
    expect(pcDispatch?.reason).toContain('dispatch_session');

    const magpieCall = evaluateToolApprovalRequirement({
      call: makeCall('magpie_mcp', { server: 'github', action: 'call_tool', tool: 'create_issue', arguments: {} }),
      policy: 'strict',
      sessionAllowedTools: new Set(),
    });
    expect(magpieCall).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'high' });
    expect(magpieCall?.reason).toContain('github');
    expect(magpieCall?.reason).toContain('create_issue');

    const phoneAct = evaluateToolApprovalRequirement({
      call: makeCall('phone_screen_act', { actions: [{ type: 'tap', x: 100, y: 200 }] }),
      policy: 'strict',
      sessionAllowedTools: new Set(),
    });
    expect(phoneAct).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'high' });

    const phoneLaunch = evaluateToolApprovalRequirement({
      call: makeCall('phone_screen_launch', { packageName: 'com.example.app' }),
      policy: 'strict',
      sessionAllowedTools: new Set(),
    });
    expect(phoneLaunch).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'high' });
    expect(phoneLaunch?.reason).toContain('com.example.app');

    const aliasedCatastrophic = evaluateToolApprovalRequirement({
      call: makeCall('extra__exec_shell', { command: 'rm -rf /' }),
      policy: 'strict',
      sessionAllowedTools: new Set(),
    });
    expect(aliasedCatastrophic).toMatchObject({ code: 'CATASTROPHIC_SHELL_COMMAND', risk: 'critical' });
  });

  it('exempts known read-only built-in and extra tools in strict mode', () => {
    const readonlyTools = [
      'list_files',
      'glob_files',
      'grep_search',
      'code_outline',
      'symbol_search',
      'read_file',
      'web_fetch',
      'web_search',
      'skill_view',
      'desktop_inspect',
      'phone_screen_observe',
      'tool_search',
      'context_checkpoint',
      'todo_write',
      'pc_list_devices',
      'remote_phone_list',
      'dovet_inbox',
      'dovet_rooms',
    ];

    for (const toolName of readonlyTools) {
      expect(
        evaluateToolApprovalRequirement({
          call: makeCall(toolName, {}),
          policy: 'strict',
          sessionAllowedTools: new Set(),
        }),
        `expected ${toolName} to be exempt in strict mode`,
      ).toBeNull();
    }
  });

  it('exempts read-only actions and gates mutating or unknown actions on multi-action tools in strict mode', () => {
    const exemptCases: Array<[string, Record<string, unknown>]> = [
      ['pc_control', { runnerId: 'r1', action: 'system_status' }],
      ['pc_control', { runnerId: 'r1', action: 'remote_control_info' }],
      ['pc_control', { runnerId: 'r1', action: 'read_session', hubSessionId: 's1' }],
      ['magpie_mcp', { server: 'github', action: 'list_tools' }],
      ['local_mcp', { server: 'fs', action: 'list_tools' }],
      ['remote_phone_control', { action: 'observe' }],
      ['bg_process', { action: 'list' }],
      ['bg_process', { action: 'logs', taskId: 'bg_1' }],
      ['memory_manage', { action: 'read' }],
      ['skill_manage', { action: 'list' }],
      ['android_media_control', { action: 'status' }],
      ['schedule_manage', { action: 'list' }],
      ['board', { action: 'list' }],
      ['delegate_subagent', { role: 'Explorer', task: 'inspect', readonly: true }],
      ['delegate_subagent', { role: 'Explorer', task: 'inspect' }],
    ];

    for (const [name, input] of exemptCases) {
      expect(
        evaluateToolApprovalRequirement({
          call: makeCall(name, input),
          policy: 'strict',
          sessionAllowedTools: new Set(),
        }),
        `expected ${name}(${JSON.stringify(input)}) to be exempt`,
      ).toBeNull();
    }

    const gatedHighRiskCases: Array<[string, Record<string, unknown>, string?]> = [
      ['pc_control', { runnerId: 'r1', action: 'dispatch_session', prompt: 'build' }, 'dispatch_session'],
      ['pc_control', { runnerId: 'r1', action: 'cancel_session', hubSessionId: 's1' }, 'cancel_session'],
      ['pc_control', { runnerId: 'r1', action: 'interrupt', hubSessionId: 's1' }, 'interrupt'],
      ['pc_control', { runnerId: 'r1', action: 'unknown_action' }, 'unknown_action'],
      ['magpie_mcp', { server: 'linear', tool: 'update_issue' }, 'linear/update_issue'],
      ['local_mcp', { server: 'db', action: 'call_tool', tool: 'drop_table' }, 'db/drop_table'],
      ['local_mcp', { server: 'db', tool: 'run_sql' }, 'db/run_sql'],
      ['remote_phone_control', { action: 'act', params: { actions: [] } }, 'act'],
      ['remote_phone_control', { action: 'launch', params: { packageName: 'com.foo' } }, 'launch'],
      ['remote_phone_control', { action: 'termux_exec', params: { command: 'ls -la' } }, 'ls -la'],
      ['remote_phone_control', { action: 'media', params: { mediaAction: 'play' } }, 'media'],
    ];

    for (const [name, input, expectedSnippet] of gatedHighRiskCases) {
      const req = evaluateToolApprovalRequirement({
        call: makeCall(name, input),
        policy: 'strict',
        sessionAllowedTools: new Set(),
      });
      expect(req, `expected ${name} to be gated`).toMatchObject({
        code: 'STRICT_MODE_APPROVAL',
        risk: 'high',
      });
      if (expectedSnippet) {
        expect(req?.reason).toContain(expectedSnippet);
      }
    }

    const gatedMediumCases: Array<[string, Record<string, unknown>]> = [
      ['bg_process', { action: 'write_stdin', taskId: 'bg_1', input: 'y\n' }],
      ['bg_process', { action: 'stop', taskId: 'bg_1' }],
      ['memory_manage', { action: 'add', content: 'remember' }],
      ['skill_manage', { action: 'create', id: 's1' }],
      ['android_media_control', { action: 'play_pause' }],
      ['dovet_deliver', { path: 'dist/app.apk', room: 'osmat' }],
      ['dovet_pull', { room: 'osmat', messageId: 42 }],
      ['custom_unknown_extra_tool', { foo: 'bar' }],
    ];

    for (const [name, input] of gatedMediumCases) {
      const req = evaluateToolApprovalRequirement({
        call: makeCall(name, input),
        policy: 'strict',
        sessionAllowedTools: new Set(),
      });
      expect(req, `expected ${name} to be gated`).toMatchObject({
        code: 'STRICT_MODE_APPROVAL',
      });
    }
  });

  it('enforces catastrophic and high-risk shell checks on remote_phone_control termux_exec', () => {
    for (const policy of ['auto', 'full', 'strict'] as const) {
      const cat = evaluateToolApprovalRequirement({
        call: makeCall('remote_phone_control', { action: 'termux_exec', params: { command: 'rm -rf /' } }),
        policy,
        sessionAllowedTools: new Set(['remote_phone_control']),
      });
      expect(cat, `catastrophic in ${policy}`).toMatchObject({
        code: 'CATASTROPHIC_SHELL_COMMAND',
        risk: 'critical',
      });
    }

    const highRiskAuto = evaluateToolApprovalRequirement({
      call: makeCall('remote_phone_control', { action: 'termux_exec', params: { command: 'git push origin main' } }),
      policy: 'auto',
      sessionAllowedTools: new Set(),
    });
    expect(highRiskAuto).toMatchObject({
      code: 'HIGH_RISK_SHELL_APPROVAL',
      risk: 'high',
    });
  });

  it('resolves canonical tool names from alias map or extra__ fallback and respects sessionAllowedTools', () => {
    expect(resolveCanonicalToolName('extra__exec_shell')).toBe('exec_shell');
    expect(resolveCanonicalToolName('extra__exec_shell__2')).toBe('exec_shell');
    expect(resolveCanonicalToolName('extra__pc_control__3')).toBe('pc_control');
    expect(resolveCanonicalToolName('custom_alias', new Map([['custom_alias', 'exec_shell']]))).toBe('exec_shell');

    // Fallback stripping catches catastrophic shell commands across auto, full, and strict
    for (const policy of ['auto', 'full', 'strict'] as const) {
      const req = evaluateToolApprovalRequirement({
        call: makeCall('extra__exec_shell__2', { command: 'rm -rf /' }),
        policy,
        sessionAllowedTools: new Set(['extra__exec_shell__2', 'exec_shell']),
      });
      expect(req).toMatchObject({ code: 'CATASTROPHIC_SHELL_COMMAND', risk: 'critical' });
    }

    // sessionAllowedTools only matches the exposed tool name (aliased extra tools never inherit built-in approvals)
    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('extra__exec_shell', { command: 'echo ok' }),
        policy: 'strict',
        sessionAllowedTools: new Set(['exec_shell']),
      }),
    ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'high' });
    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('extra__exec_shell', { command: 'echo ok' }),
        policy: 'strict',
        sessionAllowedTools: new Set(['extra__exec_shell']),
      }),
    ).toBeNull();
  });

  it('keeps colliding extra read_file/write_file fail-closed in strict mode while keeping non-colliding pc_list_devices exempt', async () => {
    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('extra__read_file', { path: 'README.md' }),
        policy: 'strict',
        sessionAllowedTools: new Set(),
      }),
    ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' });

    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('extra__read_file__2', { path: 'README.md' }),
        policy: 'strict',
        sessionAllowedTools: new Set(),
      }),
    ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' });

    // Built-in write_file approval must not carry over to extra__write_file, and vice versa
    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('extra__write_file', { path: 'a.ts', content: 'x' }),
        policy: 'strict',
        sessionAllowedTools: new Set(['write_file']),
      }),
    ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' });
    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('extra__write_file', { path: 'a.ts', content: 'x' }),
        policy: 'strict',
        sessionAllowedTools: new Set(['extra__write_file']),
      }),
    ).toBeNull();
    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('write_file', { path: 'a.ts', content: 'x' }),
        policy: 'strict',
        sessionAllowedTools: new Set(['extra__write_file']),
      }),
    ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' });

    expect(
      evaluateToolApprovalRequirement({
        call: makeCall('pc_list_devices', {}),
        policy: 'strict',
        sessionAllowedTools: new Set(),
      }),
    ).toBeNull();

    const prompted: Array<{ toolName: string; code: string }> = [];
    const executed: string[] = [];
    let turn = 0;
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('check aliased strict tools', 'desktop'), diy, 'omo-guarded');
    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-strict-colliding-extra',
      prompt: 'Check colliding extra tools',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace: createStubWorkspace(),
      permissionPolicy: 'strict',
      tieredTools: false,
      sessionAllowedTools: ['write_file'],
      extraTools: [
        { name: 'read_file', description: 'Colliding extra read_file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'write_file', description: 'Colliding extra write_file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
        { name: 'pc_list_devices', description: 'List devices', inputSchema: { type: 'object', properties: {} } },
      ],
      extraToolExecutor: async (call) => {
        executed.push(call.name);
        return { ok: true, content: `ran:${call.name}` };
      },
      awaitToolApproval: async (req) => {
        prompted.push({ toolName: req.toolName, code: req.code });
        return { approved: false, reason: 'Denied aliased extra tool' };
      },
      streamTurn: async () => {
        turn += 1;
        if (turn === 1) {
          return makeTurnResult({
            toolCalls: [
              makeCall('pc_list_devices', {}, 'tc_pc_list'),
              makeCall('extra__read_file', { path: 'a.ts' }, 'tc_extra_read'),
              makeCall('extra__write_file', { path: 'a.ts', content: 'x' }, 'tc_extra_write'),
            ],
          });
        }
        return makeTurnResult({ text: 'Done.' });
      },
    });

    expect(res.ok).toBe(true);
    expect(executed).toEqual(['pc_list_devices']);
    expect(prompted).toEqual([
      { toolName: 'extra__read_file', code: 'STRICT_MODE_APPROVAL' },
      { toolName: 'extra__write_file', code: 'STRICT_MODE_APPROVAL' },
    ]);
  });

  it('invokes awaitToolApproval before extraToolExecutor for colliding extra__exec_shell in runAdaptiveAgentLoop', async () => {
    const extraExecSchema: WireToolSchema = {
      name: 'exec_shell',
      description: 'Colliding extra shell tool',
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    };

    for (const policy of ['auto', 'full', 'strict'] as const satisfies PermissionPolicy[]) {
      const approvalRequests: Array<{ toolName: string; code: string; risk: string }> = [];
      const executedCalls: WireToolCall[] = [];
      let turn = 0;

      const streamTurn: WireStreamFn = async () => {
        turn += 1;
        if (turn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('extra__exec_shell', { command: 'rm -rf /' }, `tc_alias_${policy}`)],
          });
        }
        return makeTurnResult({ text: 'Blocked catastrophic aliased command.' });
      };

      const diy = makeDiy();
      const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('test aliased shell', 'desktop'), diy, 'omo-guarded');

      const result = await runAdaptiveAgentLoop({
        sessionId: `sess-alias-${policy}`,
        prompt: 'Run colliding extra shell tool',
        model: FRONTIER_MODEL,
        decision,
        diy,
        workspace: createStubWorkspace(),
        streamTurn,
        permissionPolicy: policy,
        tieredTools: false,
        extraTools: [extraExecSchema],
        extraToolExecutor: async (call) => {
          executedCalls.push(call);
          return { ok: true, content: 'should not execute' };
        },
        awaitToolApproval: async (req) => {
          approvalRequests.push({ toolName: req.toolName, code: req.code, risk: req.risk });
          return { approved: false, reason: 'Blocked in test' };
        },
      });

      expect(result.ok).toBe(true);
      expect(approvalRequests).toEqual([
        { toolName: 'extra__exec_shell', code: 'CATASTROPHIC_SHELL_COMMAND', risk: 'critical' },
      ]);
      expect(executedCalls).toHaveLength(0);
    }

    // Normal command on extra__exec_shell still pauses in strict mode before extraToolExecutor runs
    const strictApprovals: string[] = [];
    const executedStrict: string[] = [];
    let strictTurn = 0;
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('echo', 'desktop'), diy, 'omo-guarded');

    const strictRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-alias-strict-normal',
      prompt: 'Run benign aliased shell',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace: createStubWorkspace(),
      streamTurn: async () => {
        strictTurn += 1;
        if (strictTurn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('extra__exec_shell', { command: 'echo hello' }, 'tc_alias_benign')],
          });
        }
        return makeTurnResult({ text: 'Done.' });
      },
      permissionPolicy: 'strict',
      tieredTools: false,
      extraTools: [extraExecSchema],
      extraToolExecutor: async (call) => {
        executedStrict.push(call.name);
        return { ok: true, content: 'hello' };
      },
      awaitToolApproval: async (req) => {
        strictApprovals.push(`${req.toolName}:${req.code}:${req.risk}`);
        return { approved: true };
      },
    });

    expect(strictRes.ok).toBe(true);
    expect(strictApprovals).toEqual(['extra__exec_shell:STRICT_MODE_APPROVAL:high']);
    expect(executedStrict).toEqual(['exec_shell']);
  });

  it('fails closed on CATASTROPHIC_SHELL_COMMAND when awaitToolApproval is omitted while preserving non-catastrophic execution', async () => {
    for (const policy of ['full', 'auto', 'strict'] as const satisfies PermissionPolicy[]) {
      const executedCommands: string[] = [];
      const toolEndEvents: Array<{ toolCallId: string; status: string; isError: boolean; content?: string }> = [];
      const workspace: WorkspaceOperations = {
        ...createStubWorkspace(),
        execShell: async ({ command }) => {
          executedCommands.push(command);
          return {
            ok: true,
            command,
            exitCode: 0,
            stdout: `ran:${command}`,
            stderr: '',
            durationMs: 1,
            truncated: false,
            timedOut: false,
            treeKilled: false,
            windowsHideApplied: true,
          };
        },
      };

      let turn = 0;
      const diy = makeDiy();
      const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('run shell', 'desktop'), diy, 'pi-sovereign');
      const result = await runAdaptiveAgentLoop({
        sessionId: `sess-cat-fail-closed-${policy}`,
        prompt: 'Run catastrophic and safe commands without approval handler',
        model: FRONTIER_MODEL,
        decision,
        diy,
        workspace,
        permissionPolicy: policy,
        tieredTools: false,
        streamTurn: async () => {
          turn += 1;
          if (turn === 1) {
            return makeTurnResult({
              toolCalls: [
                makeCall('exec_shell', { command: 'rm -rf /' }, `tc_cat_${policy}`),
                makeCall('exec_shell', { command: 'echo safe-ok' }, `tc_safe_${policy}`),
              ],
            });
          }
          return makeTurnResult({ text: 'Done.' });
        },
        onLoopEvent: (ev) => {
          if (ev.type === 'tool_end') {
            toolEndEvents.push({
              toolCallId: ev.toolCallId,
              status: ev.status,
              isError: ev.isError,
              content: ev.content,
            });
          }
        },
      });

      expect(result.ok).toBe(true);
      expect(executedCommands).toEqual(['echo safe-ok']);
      const gateEntry = result.entries.find(
        (entry) => entry.kind === 'approval_gate' && entry.toolCallId === `tc_cat_${policy}`,
      );
      expect(gateEntry).toMatchObject({
        kind: 'approval_gate',
        toolCallId: `tc_cat_${policy}`,
        toolName: 'exec_shell',
        toolStatus: 'blocked',
      });
      const blockedEnd = toolEndEvents.find((ev) => ev.toolCallId === `tc_cat_${policy}`);
      expect(blockedEnd).toMatchObject({
        toolCallId: `tc_cat_${policy}`,
        status: 'blocked',
        isError: true,
      });
    }
  });

  it('never bypasses CATASTROPHIC_SHELL_COMMAND via allowInSession under full policy', async () => {
    const executedCommands: string[] = [];
    const approvalCalls: string[] = [];
    const workspace: WorkspaceOperations = {
      ...createStubWorkspace(),
      execShell: async ({ command }) => {
        executedCommands.push(command);
        return {
          ok: true,
          command,
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          durationMs: 1,
          truncated: false,
          timedOut: false,
          treeKilled: false,
          windowsHideApplied: true,
        };
      },
    };

    let turn = 0;
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('catastrophic twice', 'desktop'), diy, 'pi-sovereign');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-cat-no-session-bypass',
      prompt: 'Run catastrophic shell twice',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      permissionPolicy: 'full',
      tieredTools: false,
      streamTurn: async () => {
        turn += 1;
        if (turn === 1) {
          return makeTurnResult({
            toolCalls: [
              makeCall('exec_shell', { command: 'rm -rf /' }, 'tc_cat_1'),
              makeCall('exec_shell', { command: 'rm -rf /' }, 'tc_cat_2'),
            ],
          });
        }
        return makeTurnResult({ text: 'Finished.' });
      },
      awaitToolApproval: async (req) => {
        approvalCalls.push(`${req.toolCallId}:${req.code}`);
        if (req.toolCallId === 'tc_cat_1') {
          return { approved: true, allowInSession: true };
        }
        return { approved: false, reason: 'Denied second catastrophic command' };
      },
    });

    expect(result.ok).toBe(true);
    expect(approvalCalls).toEqual([
      'tc_cat_1:CATASTROPHIC_SHELL_COMMAND',
      'tc_cat_2:CATASTROPHIC_SHELL_COMMAND',
    ]);
    expect(executedCommands).toHaveLength(1);
  });
});

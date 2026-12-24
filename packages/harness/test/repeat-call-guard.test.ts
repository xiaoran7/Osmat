import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { evaluateRepeatCallStep } from '../src/agent-loop-turn-helpers.js';

/**
 * Regression tests for repeat-call-circuit-breaker covering rejected and failed tool calls.
 * Author: Tanner
 */

const WEAK_MODEL: ModelDescriptor = {
  id: 'qwen-coder-flash-7b',
  displayName: 'Qwen Coder Flash 7B',
  provider: 'dashscope',
  tier: 'fast_weak',
  tierScore: 42,
  tierReasons: ['fast weak model'],
  contextWindow: 32_768,
  maxOutputTokens: 4_096,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Repeat Call Guard Test',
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
    forcedGuards: ['repeat-call-circuit-breaker'],
    enabledPlugins: [],
    ...overrides,
  };
}

function createMinimalWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return [];
    },
    async readFile({ path }) {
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
    },
    async writeFile({ path, content }) {
      return {
        ok: true,
        path,
        bytesWritten: content.length,
        created: true,
        lineEnding: 'LF',
        diffStat: { additions: 1, deletions: 0, patch: '@@ +1 @@' },
        nextReadToken: 'rtok-1',
      };
    },
    async editFile({ path }) {
      return {
        ok: false,
        path,
        lineEndingPreserved: 'LF',
        diffStat: { additions: 0, deletions: 0, patch: '' },
        error: 'not implemented',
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
        durationMs: 5,
        timedOut: false,
        treeKilled: false,
        windowsHideApplied: true,
      };
    },
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>, extra?: Partial<WireToolCall>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input), ...extra };
}

function createScriptedStream(steps: Array<(req: WireTurnRequest, turnIdx: number) => Partial<WireTurnResult>>): WireStreamFn {
  let idx = 0;
  return async (req) => {
    const stepFn = steps[idx++];
    if (!stepFn) throw new Error(`Unexpected extra turn #${idx}`);
    const partial = stepFn(req, idx - 1);
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      stopReason: partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
      text: '',
      thinking: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 10,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...partial,
    };
  };
}

describe('@osmat/harness — repeat-call-circuit-breaker on rejected/failed calls', () => {
  it('trips circuit breaker on repeated approval-denied tool calls', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('run shell', 'desktop'), diy, 'omo-guarded');
    let approvalPrompts = 0;

    const streamTurn = createScriptedStream([
      () => ({ toolCalls: [makeCall('c1', 'exec_shell', { command: 'rm -rf tmp' })] }),
      () => ({ toolCalls: [makeCall('c2', 'exec_shell', { command: 'rm -rf tmp' })] }),
      () => ({ toolCalls: [makeCall('c3', 'exec_shell', { command: 'rm -rf tmp' })] }),
      () => ({ text: 'Stopped after circuit breaker.' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'run shell',
      sessionId: 'sess-repeat-approval',
      model: WEAK_MODEL,
      decision,
      diy,
      streamTurn,
      workspace: createMinimalWorkspace(),
      permissionPolicy: 'strict',
      awaitToolApproval: async () => {
        approvalPrompts += 1;
        return { approved: false, reason: 'Denied by user' };
      },
    });

    expect(res.ok).toBe(true);
    expect(approvalPrompts).toBe(2);
    expect(res.guardsTriggered).toContain('repeat-call-circuit-breaker');
    const results = res.entries.filter((e) => e.kind === 'tool_result' && e.toolName === 'exec_shell');
    expect(results).toHaveLength(3);
    expect(results[0]?.content).toContain('[USER_DENIED_APPROVAL]');
    expect(results[1]?.content).toContain('[USER_DENIED_APPROVAL]');
    expect(results[2]?.content).toContain('[GUARD:repeat-call-circuit-breaker]');
  });

  it('trips circuit breaker on repeated schema validation failures', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('read file', 'desktop'), diy, 'omo-guarded');

    const streamTurn = createScriptedStream([
      () => ({ toolCalls: [makeCall('v1', 'read_file', {})] }),
      () => ({ toolCalls: [makeCall('v2', 'read_file', {})] }),
      () => ({ toolCalls: [makeCall('v3', 'read_file', {})] }),
      () => ({ text: 'Stopped after validation loop.' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'read file',
      sessionId: 'sess-repeat-validation',
      model: WEAK_MODEL,
      decision,
      diy,
      streamTurn,
      workspace: createMinimalWorkspace(),
    });

    expect(res.ok).toBe(true);
    expect(res.guardsTriggered).toContain('repeat-call-circuit-breaker');
    const results = res.entries.filter((e) => e.kind === 'tool_result' && e.toolName === 'read_file');
    expect(results).toHaveLength(3);
    expect(results[0]?.content).toContain('[VALIDATION_ERROR]');
    expect(results[1]?.content).toContain('[VALIDATION_ERROR]');
    expect(results[2]?.content).toContain('[GUARD:repeat-call-circuit-breaker]');
  });

  it('trips circuit breaker on repeated unauthorized tool calls', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('call unknown', 'desktop'), diy, 'omo-guarded');

    const streamTurn = createScriptedStream([
      () => ({ toolCalls: [makeCall('u1', 'nonexistent_tool', { foo: 'bar' })] }),
      () => ({ toolCalls: [makeCall('u2', 'nonexistent_tool', { foo: 'bar' })] }),
      () => ({ toolCalls: [makeCall('u3', 'nonexistent_tool', { foo: 'bar' })] }),
      () => ({ text: 'Stopped after unauthorized loop.' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'call unknown',
      sessionId: 'sess-repeat-unauth',
      model: WEAK_MODEL,
      decision,
      diy,
      streamTurn,
      workspace: createMinimalWorkspace(),
    });

    expect(res.ok).toBe(true);
    expect(res.guardsTriggered).toContain('repeat-call-circuit-breaker');
    const results = res.entries.filter((e) => e.kind === 'tool_result' && e.toolName === 'nonexistent_tool');
    expect(results).toHaveLength(3);
    expect(results[0]?.content).toContain('[UNAUTHORIZED_TOOL]');
    expect(results[1]?.content).toContain('[UNAUTHORIZED_TOOL]');
    expect(results[2]?.content).toContain('[GUARD:repeat-call-circuit-breaker]');
  });

  it('trips on identical parseError calls while keeping distinct malformed payloads and valid {} separate', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('parse errors', 'desktop'), diy, 'omo-guarded');

    // First verify distinct malformed payloads and a valid {} call do NOT collide.
    const distinctStream = createScriptedStream([
      () => ({
        toolCalls: [
          makeCall('p1', 'read_file', {}, { inputJson: '{"path":', parseError: 'Unexpected end of JSON input' }),
        ],
      }),
      () => ({
        toolCalls: [
          makeCall('p2', 'read_file', {}, { inputJson: '{"path": 123', parseError: 'Unexpected end of JSON input' }),
        ],
      }),
      () => ({
        toolCalls: [makeCall('p3', 'read_file', {}, { inputJson: '{}' })],
      }),
      () => ({ text: 'No false collision.' }),
    ]);

    const distinctRes = await runAdaptiveAgentLoop({
      prompt: 'parse errors distinct',
      sessionId: 'sess-repeat-parse-distinct',
      model: WEAK_MODEL,
      decision,
      diy,
      streamTurn: distinctStream,
      workspace: createMinimalWorkspace(),
    });

    expect(distinctRes.ok).toBe(true);
    expect(distinctRes.guardsTriggered).not.toContain('repeat-call-circuit-breaker');
    const distinctResults = distinctRes.entries.filter((e) => e.kind === 'tool_result' && e.toolName === 'read_file');
    expect(distinctResults.map((r) => r.content)).toEqual([
      expect.stringContaining('Malformed tool JSON arguments:'),
      expect.stringContaining('Malformed tool JSON arguments:'),
      expect.stringContaining('[VALIDATION_ERROR]'),
    ]);

    // Now verify identical malformed JSON calls DO trip the circuit breaker on the 3rd call.
    const identicalStream = createScriptedStream([
      () => ({
        toolCalls: [
          makeCall('m1', 'read_file', {}, { inputJson: '{"path":', parseError: 'Unexpected end of JSON input' }),
        ],
      }),
      () => ({
        toolCalls: [
          makeCall('m2', 'read_file', {}, { inputJson: '{"path":', parseError: 'Unexpected end of JSON input' }),
        ],
      }),
      () => ({
        toolCalls: [
          makeCall('m3', 'read_file', {}, { inputJson: '{"path":', parseError: 'Unexpected end of JSON input' }),
        ],
      }),
      () => ({ text: 'Blocked identical parse errors.' }),
    ]);

    const identicalRes = await runAdaptiveAgentLoop({
      prompt: 'parse errors identical',
      sessionId: 'sess-repeat-parse-identical',
      model: WEAK_MODEL,
      decision,
      diy,
      streamTurn: identicalStream,
      workspace: createMinimalWorkspace(),
    });

    expect(identicalRes.ok).toBe(true);
    expect(identicalRes.guardsTriggered).toContain('repeat-call-circuit-breaker');
    const identicalResults = identicalRes.entries.filter((e) => e.kind === 'tool_result' && e.toolName === 'read_file');
    expect(identicalResults).toHaveLength(3);
    expect(identicalResults[0]?.content).toContain('Malformed tool JSON arguments:');
    expect(identicalResults[1]?.content).toContain('Malformed tool JSON arguments:');
    expect(identicalResults[2]?.content).toContain('[GUARD:repeat-call-circuit-breaker]');

    // Direct unit check on evaluateRepeatCallStep: valid {} followed by parseError must not collide either.
    const step1 = evaluateRepeatCallStep({
      call: { name: 'read_file', input: {}, inputJson: '{}' },
      lastCallName: '',
      lastCallInput: null,
      lastCallSig: null,
      consecutiveRepeats: 0,
      enabledGuards: ['repeat-call-circuit-breaker'],
    });
    const step2 = evaluateRepeatCallStep({
      call: { name: 'read_file', input: {}, inputJson: '{bad', parseError: 'Unexpected token b' },
      lastCallName: 'read_file',
      lastCallInput: {},
      lastCallSig: step1.currentSig,
      consecutiveRepeats: step1.candidateRepeats,
      enabledGuards: ['repeat-call-circuit-breaker'],
    });
    expect(step2.candidateRepeats).toBe(1);
    expect(step2.blocked).toBe(false);
    expect(step2.currentSig).toContain('read_file:parseError:');
  });

  it('trips circuit breaker on repeated failing extraToolExecutor calls (throwing or returning null)', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('extra tool fail', 'desktop'), diy, 'omo-guarded');
    const extraTools = [
      {
        name: 'custom_probe',
        description: 'Custom probe tool',
        inputSchema: {
          type: 'object' as const,
          properties: { target: { type: 'string' } },
          required: ['target'],
        },
      },
    ];

    for (const mode of ['throw', 'null'] as const) {
      let invocations = 0;
      const streamTurn = createScriptedStream([
        () => ({ toolCalls: [makeCall('e1', 'custom_probe', { target: 'node-a' })] }),
        () => ({ toolCalls: [makeCall('e2', 'custom_probe', { target: 'node-a' })] }),
        () => ({ toolCalls: [makeCall('e3', 'custom_probe', { target: 'node-a' })] }),
        () => ({ text: 'Stopped after extra tool failures.' }),
      ]);

      const res = await runAdaptiveAgentLoop({
        prompt: `extra tool fail (${mode})`,
        sessionId: `sess-repeat-extra-${mode}`,
        model: WEAK_MODEL,
        decision,
        diy,
        streamTurn,
        workspace: createMinimalWorkspace(),
        tieredTools: false,
        extraTools,
        extraToolExecutor: async () => {
          invocations += 1;
          if (mode === 'throw') throw new Error('Connection refused');
          return null;
        },
      });

      expect(res.ok).toBe(true);
      expect(invocations).toBe(2);
      expect(res.guardsTriggered).toContain('repeat-call-circuit-breaker');
      const results = res.entries.filter((e) => e.kind === 'tool_result' && e.toolName === 'custom_probe');
      expect(results).toHaveLength(3);
      expect(results[2]?.content).toContain('[GUARD:repeat-call-circuit-breaker]');
    }
  });

  it('preserves outcome.recoverable reset so recoverable retries do not trip circuit breaker', async () => {
    const diy = makeDiy({ defaultExecutionPlane: 'phone-direct-api' });
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('tap button', 'android'), diy, 'omo-guarded');
    let attempts = 0;

    const streamTurn = createScriptedStream([
      () => ({ toolCalls: [makeCall('r1', 'phone_screen_act', { actions: ['tap Submit'] })] }),
      () => ({ toolCalls: [makeCall('r2', 'phone_screen_act', { actions: ['tap Submit'] })] }),
      () => ({ toolCalls: [makeCall('r3', 'phone_screen_act', { actions: ['tap Submit'] })] }),
      () => ({ toolCalls: [makeCall('r4', 'phone_screen_act', { actions: ['tap Submit'] })] }),
      () => ({ text: 'Completed after recoverable retries.' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'tap button',
      sessionId: 'sess-repeat-recoverable',
      model: WEAK_MODEL,
      decision,
      diy,
      streamTurn,
      workspace: createMinimalWorkspace(),
      tieredTools: false,
      phoneScreenAct: async () => {
        attempts += 1;
        if (attempts < 4) {
          return { ok: false, recoverable: true, code: 'STALE_ELEMENT', hint: 'Re-read UI tree.' };
        }
        return { ok: true, detail: 'tapped' };
      },
    });

    expect(res.ok).toBe(true);
    expect(attempts).toBe(4);
    expect(res.guardsTriggered).not.toContain('repeat-call-circuit-breaker');
  });
});

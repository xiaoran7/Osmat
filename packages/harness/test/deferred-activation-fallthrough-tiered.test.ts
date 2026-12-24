import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WireToolSchema,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  initializeLoopToolSurface,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Regression tests for:
 * 1. Deferred tool auto-activation order (after parseError, schema validation, and approval gate)
 * 2. Catch-all extraToolExecutor null fallthrough to built-in workspace tools
 * 3. Unified `tiered` flag for extra-tool deferral and prior discovery replay across harness modes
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

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Harness Regression Test',
    selfHostedSiteUrl: 'https://osmat.example.test',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'https://api.example.test/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function createMemoryWorkspace(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  const readCalls: string[] = [];
  const deleteCalls: string[] = [];
  let tokSeq = 0;

  const workspace: WorkspaceOperations = {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-23T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile({ path }) {
      readCalls.push(path);
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
          truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${path}"`,
        };
      }
      const lines = content.split('\n');
      return {
        ok: true, path, content, totalLines: lines.length, returnedLines: lines.length,
        startLine: 1, endLine: lines.length, truncated: false, lineEnding: 'LF',
        readToken: `tok-${++tokSeq}`,
      };
    },
    async writeFile({ path, content }) {
      const created = !files.has(path);
      files.set(path, content);
      return { ok: true, path, bytesWritten: content.length, created, lineEnding: 'LF', readToken: `tok-${++tokSeq}` };
    },
    async editFile({ path }) {
      return { ok: false, path, hunksApplied: 0, lineEnding: 'LF', error: 'unused' };
    },
    async deleteFile({ path }) {
      deleteCalls.push(path);
      const existed = files.delete(path);
      return { ok: existed, path, error: existed ? undefined : `ENOENT: "${path}"` };
    },
    async execShell({ command }) {
      return {
        ok: true, command, exitCode: 0, stdout: 'ok', stderr: '',
        truncated: false, durationMs: 1, timedOut: false, treeKilled: false, windowsHideApplied: true,
      };
    },
  };

  return { workspace, readCalls, deleteCalls, files };
}

function createScriptedStream(
  steps: Array<(req: WireTurnRequest) => Partial<WireTurnResult>>,
): { streamTurn: WireStreamFn; requests: WireTurnRequest[] } {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const step = steps[idx++];
    if (!step) throw new Error(`Unexpected turn #${idx}`);
    const out = step(req);
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      text: out.text ?? '',
      thinking: out.thinking ?? '',
      toolCalls: out.toolCalls ?? [],
      stopReason: out.stopReason ?? (out.toolCalls?.length ? 'tool_use' : 'end_turn'),
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 10,
      usage: out.usage ?? { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      ...out,
    };
  };
  return { streamTurn, requests };
}

function makeCall(id: string, name: string, input: Record<string, unknown>, extra?: Partial<WireToolCall>): WireToolCall {
  return {
    id,
    name,
    input,
    inputJson: extra?.inputJson ?? JSON.stringify(input),
    ...extra,
  };
}

describe('@osmat/harness — Deferred activation order, catch-all fallthrough & unified tiered flag', () => {
  it('does not auto-activate deferred tools or emit system_delta when JSON is malformed, schema fails, or approval is denied', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Deploy and clean up', 'desktop'), diy, 'pi-sovereign');
    const { workspace, deleteCalls } = createMemoryWorkspace({ 'obsolete.txt': 'bye\n' });
    const extraTools: WireToolSchema[] = [
      {
        name: 'mcp_demo_deploy',
        description: 'Deploy a demo service',
        inputSchema: {
          type: 'object',
          properties: { env: { type: 'string' } },
          required: ['env'],
        },
      },
    ];
    const observedToolsByTurn: string[][] = [];
    const extraCalls: WireToolCall[] = [];
    const approvalRequests: string[] = [];

    const { streamTurn } = createScriptedStream([
      (req) => {
        observedToolsByTurn.push(req.tools.map((t) => t.name));
        return {
          toolCalls: [
            makeCall('c-bad-json', 'mcp_demo_deploy', {}, { inputJson: '{bad', parseError: 'Unexpected token b' }),
            makeCall('c-bad-schema', 'mcp_demo_deploy', {}),
            makeCall('c-denied', 'delete_file', { path: 'obsolete.txt' }),
          ],
        };
      },
      (req) => {
        observedToolsByTurn.push(req.tools.map((t) => t.name));
        return { text: 'Stopped after rejected calls.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Try calling deferred tools',
      sessionId: 'sess-deferred-rejected',
      model: FRONTIER_MODEL,
      decision,
      diy,
      tieredTools: true,
      extraTools,
      extraToolExecutor: async (call) => {
        extraCalls.push(call);
        return { ok: true, content: 'deployed' };
      },
      permissionPolicy: 'auto',
      awaitToolApproval: async (req) => {
        approvalRequests.push(req.toolName);
        return { approved: false, reason: 'User rejected deletion' };
      },
      streamTurn,
      workspace,
    });

    expect(res.ok).toBe(true);
    expect(extraCalls).toHaveLength(0);
    expect(deleteCalls).toHaveLength(0);
    expect(approvalRequests).toEqual(['delete_file']);
    const autoActivationDeltas = res.entries.filter((e) => e.kind === 'system_delta' && e.title.includes('Auto-Activated'));
    expect(autoActivationDeltas).toHaveLength(0);
    expect(res.entries.filter((e) => e.kind === 'system_delta')).toHaveLength(1);
    expect(observedToolsByTurn[0]).not.toContain('mcp_demo_deploy');
    expect(observedToolsByTurn[0]).not.toContain('delete_file');
    expect(observedToolsByTurn[1]).not.toContain('mcp_demo_deploy');
    expect(observedToolsByTurn[1]).not.toContain('delete_file');

    const toolResults = res.entries.filter((e) => e.kind === 'tool_result');
    expect(toolResults.map((e) => [e.toolName, e.toolStatus])).toEqual([
      ['mcp_demo_deploy', 'failed'],
      ['mcp_demo_deploy', 'failed'],
      ['delete_file', 'blocked'],
    ]);
  });

  it('activates a deferred tool with one system_delta and executes normally once JSON, schema, and approval pass', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Delete obsolete file', 'desktop'), diy, 'pi-sovereign');
    const { workspace, deleteCalls } = createMemoryWorkspace({ 'obsolete.txt': 'bye\n' });
    const observedToolsByTurn: string[][] = [];

    const { streamTurn } = createScriptedStream([
      (req) => {
        observedToolsByTurn.push(req.tools.map((t) => t.name));
        return { toolCalls: [makeCall('c-del', 'delete_file', { path: 'obsolete.txt' })] };
      },
      (req) => {
        observedToolsByTurn.push(req.tools.map((t) => t.name));
        return { text: 'Deleted obsolete.txt.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Delete obsolete.txt',
      sessionId: 'sess-deferred-approved',
      model: FRONTIER_MODEL,
      decision,
      diy,
      tieredTools: true,
      permissionPolicy: 'auto',
      awaitToolApproval: async () => ({ approved: true }),
      streamTurn,
      workspace,
    });

    expect(res.ok).toBe(true);
    expect(deleteCalls).toEqual(['obsolete.txt']);
    expect(observedToolsByTurn[0]).not.toContain('delete_file');
    expect(observedToolsByTurn[1]).toContain('delete_file');
    const autoActivationDeltas = res.entries.filter((e) => e.kind === 'system_delta' && e.title.includes('Auto-Activated'));
    expect(autoActivationDeltas).toHaveLength(1);
    expect(autoActivationDeltas[0]?.title).toContain('delete_file');
    expect(res.entries.filter((e) => e.kind === 'system_delta')).toHaveLength(2);
    const toolResult = res.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'delete_file');
    expect(toolResult?.toolStatus).toBe('completed');
  });

  it('falls through to dispatchWorkspaceOrCodemodeTool when a catch-all extraToolExecutor returns null for read_file', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Read README.md', 'desktop'), diy, 'pi-sovereign');
    const { workspace, readCalls } = createMemoryWorkspace({ 'README.md': 'hello-from-workspace\n' });
    const interceptedCalls: string[] = [];

    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('r1', 'read_file', { path: 'README.md' })] }),
      (req) => {
        const resultMsg = req.messages.find((m) => m.role === 'tool_result');
        expect(resultMsg?.content).toContain('hello-from-workspace');
        return { text: 'Read succeeded.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read README.md',
      sessionId: 'sess-catchall-fallthrough',
      model: FRONTIER_MODEL,
      decision,
      diy,
      extraToolExecutor: async (call) => {
        interceptedCalls.push(call.name);
        return null;
      },
      streamTurn,
      workspace,
    });

    expect(res.ok).toBe(true);
    expect(interceptedCalls).toEqual(['read_file']);
    expect(readCalls).toEqual(['README.md']);
    const toolResults = res.entries.filter((e) => e.kind === 'tool_result' && e.toolName === 'read_file');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.toolStatus).toBe('completed');
    expect(toolResults[0]?.content).toContain('hello-from-workspace');
  });

  it('preserves readTokensByPath across catch-all fallthrough so read-before-write-lock allows subsequent write_file', async () => {
    const diy = makeDiy();
    const baseDecision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('Update doc.txt', 'desktop'), diy, 'omo-guarded');
    const decision = {
      ...baseDecision,
      enabledGuards: [...new Set([...baseDecision.enabledGuards, 'read-before-write-lock'])],
    };
    const { workspace, files } = createMemoryWorkspace({ 'doc.txt': 'v1' });

    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('r1', 'read_file', { path: 'doc.txt' })] }),
      () => ({ toolCalls: [makeCall('w1', 'write_file', { path: 'doc.txt', content: 'v2' })] }),
      () => ({ text: 'Updated doc.txt.' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read and update doc.txt',
      sessionId: 'sess-catchall-fallthrough-cache',
      model: WEAK_MODEL,
      decision,
      diy,
      tieredTools: false,
      extraToolExecutor: async () => null,
      streamTurn,
      workspace,
    });

    expect(res.ok).toBe(true);
    expect(res.guardsTriggered).not.toContain('read-before-write-lock');
    expect(files.get('doc.txt')).toBe('v2');
  });

  it('still emits a failed tool result when an explicit extraTools handler returns null', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Run custom echo', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({});
    const extraTools: WireToolSchema[] = [
      {
        name: 'mcp_demo_echo',
        description: 'Echo text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ];

    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('e1', 'mcp_demo_echo', { text: 'hi' })] }),
      () => ({ text: 'Handled failure.' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Call mcp_demo_echo',
      sessionId: 'sess-explicit-extra-null',
      model: FRONTIER_MODEL,
      decision,
      diy,
      tieredTools: false,
      extraTools,
      extraToolExecutor: async () => null,
      streamTurn,
      workspace,
    });

    expect(res.ok).toBe(true);
    const toolResult = res.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'mcp_demo_echo');
    expect(toolResult?.toolStatus).toBe('failed');
    expect(toolResult?.content).toContain('returned no handler result');
  });

  it('defers extraTools on turn 1 and replays only valid prior discoveries in tiered omo-guarded and omo-dag modes', () => {
    const diy = makeDiy();
    const extraTools: WireToolSchema[] = [
      {
        name: 'mcp_demo_echo',
        description: 'Echo text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
      {
        name: 'mcp_demo_deploy',
        description: 'Deploy service',
        inputSchema: { type: 'object', properties: { env: { type: 'string' } } },
      },
      {
        name: 'mcp_demo_delete',
        description: 'Delete service resource',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ];

    for (const mode of ['omo-guarded', 'omo-dag'] as const) {
      const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('Inspect workspace', 'desktop'), diy, mode);

      const cold = initializeLoopToolSurface({
        decision,
        surface: 'desktop',
        adbConnected: false,
        subagentDepth: 0,
        readonlySubagent: false,
        options: { tieredTools: true, extraTools },
      });
      expect(cold.activeTools.map((t) => t.name)).toContain('tool_search');
      expect(cold.activeTools.map((t) => t.name)).not.toContain('mcp_demo_echo');
      expect(cold.activeTools.map((t) => t.name)).not.toContain('mcp_demo_deploy');
      expect(cold.activeTools.map((t) => t.name)).not.toContain('mcp_demo_delete');
      expect(cold.deferredToolPool.map((t) => t.name)).toContain('mcp_demo_echo');
      expect(cold.deferredToolPool.map((t) => t.name)).toContain('mcp_demo_deploy');
      expect(cold.deferredToolPool.map((t) => t.name)).toContain('mcp_demo_delete');

      const priorEntries: SessionTreeEntry[] = [
        { id: 'e1', parentId: null, timestamp: '2026-12-23T00:00:00Z', kind: 'user', title: 'User', content: 'Start', harnessMode: mode },
        {
          id: 'e2', parentId: 'e1', timestamp: '2026-12-23T00:00:01Z', kind: 'tool_result',
          title: 'tool_search', toolName: 'tool_search', toolStatus: 'completed', harnessMode: mode,
          content: JSON.stringify({ ok: true, activated: [{ name: 'mcp_demo_echo' }] }),
        },
        {
          id: 'e3', parentId: 'e2', timestamp: '2026-12-23T00:00:02Z', kind: 'tool_result',
          title: 'mcp_demo_deploy', toolName: 'mcp_demo_deploy', toolStatus: 'failed', isError: true, harnessMode: mode,
          content: 'Malformed tool JSON arguments',
        },
        {
          id: 'e4', parentId: 'e3', timestamp: '2026-12-23T00:00:03Z', kind: 'tool_result',
          title: 'mcp_demo_delete', toolName: 'mcp_demo_delete', toolStatus: 'blocked', isError: true, harnessMode: mode,
          content: '[USER_DENIED_APPROVAL]',
        },
      ];

      const resumed = initializeLoopToolSurface({
        decision,
        surface: 'desktop',
        adbConnected: false,
        subagentDepth: 0,
        readonlySubagent: false,
        options: { tieredTools: true, extraTools, priorEntries, activeLeafId: 'e4' },
      });
      const resumedNames = resumed.activeTools.map((t) => t.name);
      expect(resumedNames).toContain('mcp_demo_echo');
      expect(resumedNames).not.toContain('mcp_demo_deploy');
      expect(resumedNames).not.toContain('mcp_demo_delete');
    }
  });
});

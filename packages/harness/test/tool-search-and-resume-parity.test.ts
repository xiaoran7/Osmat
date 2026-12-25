import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireToolSchema,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  buildHarnessToolSchemas,
  initializeLoopToolSurface,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { rankDeferredTools } from '../src/tool-search.js';

/**
 * Regression tests for:
 * 1. `tool_search` camelCase / acronym boundary splitting and CJK bigram + Chinese alias recall (9/9 baseline queries)
 * 2. Resuming a session after a deferred tool (`local_mcp`) was auto-activated and failed on its first execution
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

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Tool Search & Resume Parity Test',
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

function createMemoryWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return [];
    },
    async readFile({ path }) {
      return {
        ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
        truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${path}"`,
      };
    },
    async writeFile({ path, content }) {
      return { ok: true, path, bytesWritten: content.length, created: true, lineEnding: 'LF', readToken: 'tok-1' };
    },
    async editFile({ path }) {
      return { ok: false, path, hunksApplied: 0, lineEnding: 'LF', error: 'unused' };
    },
    async deleteFile({ path }) {
      return { ok: false, path, error: `ENOENT: "${path}"` };
    },
    async execShell({ command }) {
      return {
        ok: true, command, exitCode: 0, stdout: 'ok', stderr: '',
        truncated: false, durationMs: 1, timedOut: false, treeKilled: false, windowsHideApplied: true,
      };
    },
  };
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

const EXTRA_DEFERRED_TOOLS: WireToolSchema[] = [
  {
    name: 'bg_process',
    description: 'Manage long-running background shell tasks (dev servers, watchers, long builds) inside the workspace: start, list, logs, write_stdin, or stop (tree-kill).',
    inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
  },
  {
    name: 'local_mcp',
    description: 'Invoke a configured local or Streamable HTTP MCP server (weather). Use action="list_tools" to inspect tools, or action="call_tool" with tool and arguments.',
    inputSchema: { type: 'object', properties: { server: { type: 'string' } }, required: ['server'] },
  },
  {
    name: 'weather_query',
    description: 'Query current weather and forecast for a city.',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
];

describe('@osmat/harness — tool_search camelCase/CJK recall & failed auto-activated resume parity', () => {
  it('hits all 9 empirical camelCase and CJK queries plus acronym boundaries in rankDeferredTools', () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Discover deferred tools', 'desktop'), diy, 'pi-sovereign');
    const baseTools = buildHarnessToolSchemas(decision, { tiered: true, surface: 'desktop', adbConnected: true, subagentDepth: 0 });
    const fullTools = buildHarnessToolSchemas(decision, { surface: 'desktop', adbConnected: true, subagentDepth: 0 });
    const baseNames = new Set(baseTools.map((t) => t.name));
    const deferredPool: WireToolSchema[] = [
      ...fullTools.filter((t) => !baseNames.has(t.name)),
      ...EXTRA_DEFERRED_TOOLS,
    ];
    const activeMap = new Map(baseTools.map((t) => [t.name, t]));

    const expectedCases: Array<[string, string]> = [
      ['bgProcess', 'bg_process'],
      ['localMcp', 'local_mcp'],
      ['desktopInspect', 'desktop_inspect'],
      ['webSearch', 'web_search'],
      ['todoWrite', 'todo_write'],
      ['天气', 'weather_query'],
      ['查询 天气', 'weather_query'],
      ['桌面 截图', 'desktop_inspect'],
      ['后台进程', 'bg_process'],
      ['MCPServer', 'local_mcp'],
    ];

    for (const [query, expectedTool] of expectedCases) {
      const ranked = rankDeferredTools(deferredPool, activeMap, query);
      expect(ranked[0]?.name, `query "${query}" should rank "${expectedTool}" first`).toBe(expectedTool);
    }
  });

  it('preserves query casing in live executeProgressiveToolSearch for camelCase and CJK queries', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Search tools in camelCase and Chinese', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace();

    const { streamTurn, requests } = createScriptedStream([
      () => ({
        toolCalls: [
          makeCall('ts-1', 'tool_search', { query: 'bgProcess' }),
          makeCall('ts-2', 'tool_search', { query: '桌面 截图' }),
          makeCall('ts-3', 'tool_search', { query: '查询 天气' }),
        ],
      }),
      (req) => {
        const results = req.messages.filter((m) => m.role === 'tool_result');
        const r1 = JSON.parse(results[0]!.content) as { activated: Array<{ name: string }> };
        const r2 = JSON.parse(results[1]!.content) as { activated: Array<{ name: string }> };
        const r3 = JSON.parse(results[2]!.content) as { activated: Array<{ name: string }> };
        expect(r1.activated[0]?.name).toBe('bg_process');
        expect(r2.activated[0]?.name).toBe('desktop_inspect');
        expect(r3.activated[0]?.name).toBe('weather_query');
        return { text: 'Activated camelCase and CJK tools.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Find bgProcess, desktop screenshot, and weather tools',
      sessionId: 'sess-camelcase-cjk-search',
      model: FRONTIER_MODEL,
      decision,
      diy,
      tieredTools: true,
      extraTools: EXTRA_DEFERRED_TOOLS,
      extraToolExecutor: async () => ({ ok: true, content: '{}' }),
      streamTurn,
      workspace,
    });

    expect(res.ok).toBe(true);
    const turn1Names = requests[1]!.tools.map((t) => t.name);
    expect(turn1Names).toContain('bg_process');
    expect(turn1Names).toContain('desktop_inspect');
    expect(turn1Names).toContain('weather_query');
  });

  it('restores auto-activated local_mcp in deterministic append-only order on resume even after a failed first execution, while excluding blocked and invalid calls', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Call local_mcp and retry', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace();
    const extraTools: WireToolSchema[] = [
      EXTRA_DEFERRED_TOOLS[1]!, // local_mcp
      EXTRA_DEFERRED_TOOLS[0]!, // bg_process
      EXTRA_DEFERRED_TOOLS[2]!, // weather_query
    ];

    const { streamTurn } = createScriptedStream([
      () => ({
        toolCalls: [
          makeCall('c-mcp-fail', 'local_mcp', { server: 'weather' }),
          makeCall('c-bg-bad-schema', 'bg_process', {}),
          makeCall('c-del-denied', 'delete_file', { path: 'temp.txt' }),
          makeCall('c-weather-ok', 'weather_query', { city: 'Shanghai' }),
        ],
      }),
      () => ({ text: 'First run finished with transient local_mcp failure.' }),
    ]);

    const firstRun = await runAdaptiveAgentLoop({
      prompt: 'Invoke local_mcp directly',
      sessionId: 'sess-failed-auto-activate',
      model: FRONTIER_MODEL,
      decision,
      diy,
      tieredTools: true,
      extraTools,
      extraToolExecutor: async (call) => {
        if (call.name === 'local_mcp') {
          return { ok: false, isError: true, content: 'Transient MCP connection refused' };
        }
        return { ok: true, content: JSON.stringify({ tempC: 22 }) };
      },
      permissionPolicy: 'auto',
      awaitToolApproval: async (req) => ({
        approved: req.toolName !== 'delete_file',
        reason: 'Denied delete_file',
      }),
      streamTurn,
      workspace,
    });

    expect(firstRun.ok).toBe(true);
    const mcpResult = firstRun.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'local_mcp');
    expect(mcpResult?.toolStatus).toBe('failed');

    const coldSurface = initializeLoopToolSurface({
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
      options: { tieredTools: true, extraTools },
    });
    const coldNames = coldSurface.activeTools.map((t) => t.name);
    expect(coldNames).not.toContain('local_mcp');
    expect(coldNames).not.toContain('weather_query');

    const resumedSurface = initializeLoopToolSurface({
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
      options: {
        tieredTools: true,
        extraTools,
        priorEntries: firstRun.entries,
        activeLeafId: firstRun.entries.at(-1)?.id,
      },
    });
    const resumedNames = resumedSurface.activeTools.map((t) => t.name);

    // Preserves initial base prefix, restores local_mcp before weather_query in append-only order,
    // and keeps validation-failed bg_process and approval-blocked delete_file excluded.
    expect(resumedNames.slice(0, coldNames.length)).toEqual(coldNames);
    expect(resumedNames.slice(coldNames.length)).toEqual(['local_mcp', 'weather_query']);
    expect(resumedNames).not.toContain('bg_process');
    expect(resumedNames).not.toContain('delete_file');
  });
});

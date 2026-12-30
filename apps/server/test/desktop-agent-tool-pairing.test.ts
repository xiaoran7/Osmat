import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WorkspaceOperations,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '@osmat/harness';
import {
  OsmatAcpServer,
  createOsmatServer,
  type OsmatServerHandle,
} from '../src/index.js';
import { createAcpLoopStreamGuard } from '../src/acp-stream-guard.js';

/**
 * Integration regression tests for 1:1 `tool_start` -> `tool_end` and ACP `tool_call` -> `tool_call_update`
 * pairing over real HTTP SSE (`POST /v1/runs/stream` + `POST /v1/runs/:runId/steer`) and `OsmatAcpServer`.
 * Author: Tanner
 */

const jsonHeaders = { 'Content-Type': 'application/json' };

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const chunk of raw.split(/\r?\n\r?\n/)) {
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!eventName || dataLines.length === 0) continue;
    try {
      frames.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
    } catch {
      // ignore malformed keepalive frames
    }
  }
  return frames;
}

describe('@osmat/server tool_start / tool_end pairing across Native HTTP SSE and ACP', () => {
  const activeServers: OsmatServerHandle[] = [];
  const activeAcpServers: OsmatAcpServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeAcpServers.length) await activeAcpServers.pop()!.dispose();
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function makeTmp(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-tool-pairing-'));
    tempDirs.push(dir);
    return dir;
  }

  it('maintains strict 1:1 tool_start/tool_end with aligned entryIds on mid-turn live steer over POST /v1/runs/stream + /steer', async () => {
    const dir = await makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'a.txt'), 'alpha\n', 'utf8');
    writeFileSync(join(wsDir, 'b.txt'), 'beta\n', 'utf8');

    const runId = 'run_steer_batch_pair_1';
    const sessionId = 'sess_steer_batch_pair_1';
    let turn = 0;

    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: '',
          text: '',
          toolCalls: [
            { id: 'batch-1', name: 'exec_shell', input: { command: 'node -e "setTimeout(() => console.log(\'first-done\'), 120)"' }, inputJson: '{"command":"node -e \\"setTimeout(() => console.log(\'first-done\'), 120)\\""}' },
            { id: 'batch-2', name: 'read_file', input: { path: 'b.txt' }, inputJson: '{"path":"b.txt"}' },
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
        text: 'Steer acknowledged.',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 20, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url: base } = await srv.start(0, '127.0.0.1');

    const streamPromise = fetch(`${base}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        runId,
        sessionId,
        prompt: 'Run both tools in batch',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'yolo',
      }),
    });

    // Wait briefly so batch-1 exec_shell is running, then inject live steer before batch-2 starts.
    await new Promise((r) => setTimeout(r, 40));
    const steerRes = await fetch(`${base}/v1/runs/${encodeURIComponent(runId)}/steer`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ message: 'Skip the second file and finish now' }),
    });
    expect(steerRes.status).toBe(200);

    const streamRes = await streamPromise;
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    const frames = parseSseFrames(sseText);

    const toolStarts = frames.filter((f) => f.event === 'tool_start').map((f) => f.data);
    const toolEnds = frames.filter((f) => f.event === 'tool_end').map((f) => f.data);
    expect(toolStarts.map((e) => e.toolCallId)).toEqual(['batch-1', 'batch-2']);
    expect(toolEnds.map((e) => e.toolCallId)).toEqual(['batch-1', 'batch-2']);

    // Verify strict ordering: every tool_end appears after its matching tool_start.
    const seenStart = new Set<string>();
    for (const f of frames) {
      if (f.event === 'tool_start') {
        seenStart.add(String(f.data.toolCallId));
      } else if (f.event === 'tool_end') {
        expect(seenStart.has(String(f.data.toolCallId))).toBe(true);
      }
    }

    // Verify entryIds match persisted session tool_call and tool_result entries.
    const sessRes = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}`);
    const sessJson = (await sessRes.json()) as { session: { entries: SessionTreeEntry[] } };
    const callById = new Map(sessJson.session.entries.filter((e) => e.kind === 'tool_call').map((e) => [e.toolCallId!, e]));
    const resultById = new Map(sessJson.session.entries.filter((e) => e.kind === 'tool_result').map((e) => [e.toolCallId!, e]));

    for (const startEv of toolStarts) {
      const callId = String(startEv.toolCallId);
      const endEv = toolEnds.find((e) => String(e.toolCallId) === callId)!;
      expect(callById.get(callId)?.id).toBe(startEv.entryId);
      expect(resultById.get(callId)?.id).toBe(endEv.entryId);
    }
  });

  it('pairs every ACP tool_call_update with a prior tool_call when mid-turn steer skips remaining batch tools', async () => {
    const emitted: Array<{ kind: string; extra: Record<string, unknown> }> = [];
    const guard = createAcpLoopStreamGuard((kind, extra) => emitted.push({ kind, extra }));
    const pendingSteers: Array<{ content: string; steerId: string }> = [];
    let turn = 0;

    const model: ModelDescriptor = {
      id: 'claude-opus-4.6',
      displayName: 'Claude Opus 4.6',
      provider: 'anthropic',
      tier: 'frontier',
      tierScore: 97,
      tierReasons: ['test'],
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      reasoning: true,
      supportedEfforts: ['medium'],
      modalities: { input: ['text'], output: ['text'] },
      preferredWireApi: 'anthropic-messages',
    };
    const diy: OsmatDiyProfile = {
      profileName: 'ACP Pairing Test',
      selfHostedSiteUrl: 'https://osmat.example.internal',
      defaultExecutionPlane: 'workstation-remote',
      defaultHarnessMode: 'pi-sovereign',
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
    const workspace: WorkspaceOperations = {
      rootDir: '/mock-acp-ws',
      async listFiles() { return []; },
      async readFile({ path }) {
        if (path === 'one.txt' && pendingSteers.length === 0) {
          pendingSteers.push({ content: 'Stop batch now', steerId: 'acp-steer-1' });
        }
        return {
          ok: true, path, content: 'content', totalLines: 1, returnedLines: 1,
          startLine: 1, endLine: 1, truncated: false, lineEnding: 'LF', readToken: 'tok-1',
        };
      },
      async writeFile({ path }) {
        return { ok: true, path, created: true, bytesWritten: 0, lineCount: 0, lineEnding: 'LF', readToken: 'tok-w' };
      },
      async editFile() { return { ok: false, path: '', replacedCount: 0, error: 'unused' }; },
      async grepSearch() { return { ok: true, matches: [], truncated: false }; },
      async execShell({ command }) { return { ok: true, command, exitCode: 0, stdout: '', stderr: '', durationMs: 1, truncated: false }; },
    };

    const streamTurn: WireStreamFn = async () => {
      turn += 1;
      if (turn === 1) {
        const calls: WireToolCall[] = [
          { id: 'acp-b1', name: 'read_file', input: { path: 'one.txt' }, inputJson: '{"path":"one.txt"}' },
          { id: 'acp-b2', name: 'read_file', input: { path: 'two.txt' }, inputJson: '{"path":"two.txt"}' },
        ];
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use',
          thinking: '', text: '', toolCalls: calls,
          resolvedModel: model.id, resolvedProvider: model.provider, ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn',
        thinking: '', text: 'Done after steer.', toolCalls: [],
        resolvedModel: model.id, resolvedProvider: model.provider, ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const decision = routeTaskAndModel(model, analyzeTaskPrompt('Read two files', 'desktop'), diy, 'pi-sovereign');
    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-acp-guard-pair',
      prompt: 'Read two files',
      model,
      decision,
      diy,
      workspace,
      streamTurn,
      maxTurns: 4,
      onLoopEvent: (ev: RunStreamSseEvent) => guard.onLoopEvent(ev),
      hostHandlers: {
        drainSteerMessages: () => pendingSteers.splice(0, pendingSteers.length),
      },
    });
    expect(res.ok).toBe(true);

    const openedToolCalls = new Set<string>();
    const toolCalls: string[] = [];
    const toolCallUpdates: string[] = [];
    for (const item of emitted) {
      const id = String(item.extra.toolCallId ?? '');
      if (item.kind === 'tool_call') {
        openedToolCalls.add(id);
        toolCalls.push(id);
      } else if (item.kind === 'tool_call_update') {
        expect(openedToolCalls.has(id), `orphan ACP tool_call_update for ${id}`).toBe(true);
        toolCallUpdates.push(id);
      }
    }
    expect(toolCalls).toEqual(['acp-b1', 'acp-b2']);
    expect(toolCallUpdates).toEqual(['acp-b1', 'acp-b2']);
  });

  it('completes real-entry ACP edit/test fix flow with 1:1 tool_call/tool_call_update pairing and verified disk output', async () => {
    const dir = await makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'math.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');

    let step = 0;
    const streamTurnOverride: WireStreamFn = async (req) => {
      step += 1;
      const makeRes = (toolCalls: WireToolCall[], text = '') => ({
        ok: true,
        protocolUsed: 'anthropic-messages' as const,
        stopReason: toolCalls.length > 0 ? ('tool_use' as const) : ('end_turn' as const),
        thinking: '',
        text,
        toolCalls,
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
      if (step === 1) return makeRes([{ id: 'c1', name: 'read_file', input: { path: 'math.mjs' }, inputJson: '{"path":"math.mjs"}' }]);
      if (step === 2) return makeRes([{ id: 'c2', name: 'edit_file', input: { path: 'math.mjs', oldText: 'a - b', newText: 'a + b' }, inputJson: '{}' }]);
      if (step === 3) return makeRes([{ id: 'c3', name: 'exec_shell', input: { command: 'node -e "import(\'./math.mjs\').then(m => { if (m.add(2,3)!==5) process.exit(1); console.log(\'PASS\'); })"' }, inputJson: '{}' }]);
      return makeRes([], 'Fixed add() and verified PASS.');
    };

    const acp = new OsmatAcpServer(undefined, {
      workspaceDir: wsDir,
      dataDir,
      streamTurn: streamTurnOverride,
    });
    activeAcpServers.push(acp);
    const [newLine] = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir, model: 'anthropic/claude-opus-4-6' } }));
    const sid = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;
    const lines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'Fix add in math.mjs' } }));

    const updates = lines
      .map((l) => JSON.parse(l) as { method?: string; params?: { update?: { sessionUpdate?: string; toolCallId?: string } } })
      .filter((m) => m.method === 'session/update' && m.params?.update)
      .map((m) => m.params!.update!);

    const started = new Set<string>();
    const ended = new Set<string>();
    for (const u of updates) {
      if (u.sessionUpdate === 'tool_call' && u.toolCallId) started.add(u.toolCallId);
      if (u.sessionUpdate === 'tool_call_update' && u.toolCallId) {
        expect(started.has(u.toolCallId)).toBe(true);
        ended.add(u.toolCallId);
      }
    }
    expect(Array.from(started)).toEqual(['c1', 'c2', 'c3']);
    expect(Array.from(ended)).toEqual(['c1', 'c2', 'c3']);
    expect(readFileSync(join(wsDir, 'math.mjs'), 'utf8')).toBe('export const add = (a, b) => a + b;\n');
  });

  it('emits paired SSE and ACP tool notifications when stopReason === length triggers truncated-tool-reject', async () => {
    const dir = await makeTmp();
    const wsDir = join(dir, 'ws');
    const httpDataDir = join(dir, 'http-data');
    const acpDataDir = join(dir, 'acp-data');
    mkdirSync(wsDir, { recursive: true });

    const makeTruncatedStream = (calls: WireToolCall[]): WireStreamFn => {
      let turn = 0;
      return async (req) => {
        turn += 1;
        if (turn === 1) {
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'length',
            thinking: '',
            text: '',
            toolCalls: calls,
            resolvedModel: req.model.id,
            resolvedProvider: req.model.provider,
            ttftMs: 1,
            usage: { inputTokens: 120, outputTokens: 32, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          thinking: '',
          text: 'Split into smaller steps.',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 150, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      };
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir: httpDataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      streamTurnOverride: makeTruncatedStream([
        { id: 'sse-trunc-1', name: 'write_file', input: { path: 'corrupt-a.ts', content: 'export const a =' }, inputJson: '{"path":"corrupt-a.ts","content":"export const a ="}' },
        { id: 'sse-trunc-2', name: 'write_file', input: { path: 'corrupt-b.ts', content: 'export const b =' }, inputJson: '{"path":"corrupt-b.ts","content":"export const b ="}' },
      ]),
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    const httpSessionId = 'sse-trunc-pair';
    srv.productStore.createSession({
      sessionId: httpSessionId,
      title: 'Truncated SSE pairing',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'omo-guarded',
    });

    const sseRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sessionId: httpSessionId,
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'omo-guarded',
        prompt: 'write both files',
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseFrames = parseSseFrames(await sseRes.text());
    const sseToolFrames = sseFrames.filter((f) => f.event === 'tool_start' || f.event === 'tool_end');
    expect(sseToolFrames.map((f) => `${f.event}:${String(f.data.toolCallId)}`)).toEqual([
      'tool_start:sse-trunc-1',
      'tool_end:sse-trunc-1',
      'tool_start:sse-trunc-2',
      'tool_end:sse-trunc-2',
    ]);
    for (const endFrame of sseToolFrames.filter((f) => f.event === 'tool_end')) {
      expect(endFrame.data.status).toBe('blocked');
      expect(endFrame.data.isError).toBe(true);
      expect(String(endFrame.data.outputPreview)).toContain('[GUARD:truncated-tool-reject]');
      expect(typeof endFrame.data.entryId).toBe('string');
    }
    expect(existsSync(join(wsDir, 'corrupt-a.ts'))).toBe(false);
    expect(existsSync(join(wsDir, 'corrupt-b.ts'))).toBe(false);

    const acp = new OsmatAcpServer(undefined, {
      workspaceDir: wsDir,
      dataDir: acpDataDir,
      streamTurn: makeTruncatedStream([
        { id: 'acp-trunc-1', name: 'write_file', input: { path: 'corrupt-acp.ts', content: 'export const x =' }, inputJson: '{"path":"corrupt-acp.ts","content":"export const x ="}' },
      ]),
    });
    activeAcpServers.push(acp);
    const [newLine] = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir, model: 'anthropic/claude-opus-4-6' } }),
    );
    const sid = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;
    const acpLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'write corrupt-acp.ts' } }),
    );
    const acpUpdates = acpLines
      .map((l) => JSON.parse(l) as { method?: string; params?: { update?: Record<string, unknown> } })
      .filter((m) => m.method === 'session/update' && m.params?.update)
      .map((m) => m.params!.update!)
      .filter((u) => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update');

    expect(acpUpdates).toHaveLength(2);
    expect(acpUpdates[0]).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'acp-trunc-1',
      toolName: 'write_file',
      status: 'in_progress',
    });
    expect(acpUpdates[1]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'acp-trunc-1',
      toolName: 'write_file',
      status: 'failed',
    });
    expect(String(acpUpdates[1]?.rawOutput ?? '')).toContain('[GUARD:truncated-tool-reject]');
    expect(existsSync(join(wsDir, 'corrupt-acp.ts'))).toBe(false);
  });
});

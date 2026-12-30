/**
 * Reverse Contract Verification: Osmat ACP Server -> `@xiaoran7/agenthub-remote-core/acp`.
 * Ensures Osmat's ACP manifest and JSON-RPC 2.0 responses stay 100% compatible with
 * the official AgentHub Runner ACP Schema v1 specification.
 * Author: Tanner
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { conversationItems, type RemoteEvent } from '@xiaoran7/agenthub-remote-core';
import {
  ACP_SCHEMA_VERSION,
  validateAcpJsonRpcResponse,
  validateAcpPluginManifest,
  validateAcpSessionUpdateNotification,
} from '@xiaoran7/agenthub-remote-core/acp';
import { getUnconnectedAgentHubFleet } from '@osmat/plugins';
import { prepareCheckpoint } from '../../../packages/harness/src/agent-context.js';
import { OsmatAcpServer } from '../src/acp-server.js';
import { attachAcpStdioServer } from '../src/acp-session-helpers.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { mergeDedupedRemoteSessions } from '../src/local-runner-merge.js';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';
import { SERVER_VERSION } from '../src/routes-v2.js';
import { spawnAcpBridgeClient, startAcpBridgeMockHub } from './acp-bridge-test-utils.js';

describe('Osmat ACP reverse contract against @xiaoran7/agenthub-remote-core/acp', () => {
  it('validates Osmat ACP plugin manifest against Schema v1', () => {
    const { acpManifestJson } = getUnconnectedAgentHubFleet();
    expect(acpManifestJson.schema_version).toBe(ACP_SCHEMA_VERSION);
    const result = validateAcpPluginManifest(acpManifestJson);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('validates OsmatAcpServer JSON-RPC 2.0 responses and streaming session/update notifications', async () => {
    const server = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => {
        req.onEvent?.({ type: 'text_delta', delta: 'ACP reverse contract OK' });
        return {
          ok: true,
          protocol: 'openai-chat',
          text: 'ACP reverse contract OK',
          thinking: '',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
        };
      },
    });

    const initLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    );
    expect(initLines).toHaveLength(1);
    expect(validateAcpJsonRpcResponse(JSON.parse(initLines[0]!)).ok).toBe(true);

    const newLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '.' } }),
    );
    const newParsed = JSON.parse(newLines[0]!) as { result?: { sessionId?: string } };
    expect(validateAcpJsonRpcResponse(newParsed).ok).toBe(true);
    const sessionId = newParsed.result?.sessionId;
    expect(typeof sessionId).toBe('string');

    const promptLines = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: 'ping' },
      }),
    );
    const notifications = promptLines
      .map((ln) => JSON.parse(ln) as Record<string, unknown>)
      .filter((msg) => msg.method === 'session/update');
    const responses = promptLines
      .map((ln) => JSON.parse(ln) as Record<string, unknown>)
      .filter((msg) => msg.id === 3);

    expect(notifications.length).toBeGreaterThan(0);
    for (const notif of notifications) {
      const check = validateAcpSessionUpdateNotification(notif);
      expect(check.errors).toEqual([]);
      expect(check.ok).toBe(true);
    }
    expect(responses).toHaveLength(1);
    expect(validateAcpJsonRpcResponse(responses[0]).ok).toBe(true);

    const discoverLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'agenthub/discover', params: {} }),
    );
    expect(validateAcpJsonRpcResponse(JSON.parse(discoverLines[0]!)).ok).toBe(true);
  });

  it('merges pc_control compaction cursors monotonically, preserves unresolved commandId, and tolerates legacy entries', () => {
    const mkEntry = (id: string, parentId: string | null, data: Record<string, unknown>) => ({
      id,
      parentId,
      kind: 'tool_result' as const,
      toolName: 'pc_control',
      content: JSON.stringify({ ok: true, data }),
      timestamp: '2026-12-23T00:00:00.000Z',
      harnessMode: 'pi-sovereign' as const,
    });
    const baseEntries = [
      { id: 'u1', parentId: null, kind: 'user' as const, content: 'delegate', timestamp: '2026-12-23T00:00:00.000Z', harnessMode: 'pi-sovereign' as const },
      mkEntry('t1', 'u1', { runnerId: 'pc-1', hubSessionId: 'hub-1', commandId: 'cmd-1', cursor: 10, status: 'queued' }),
      // Legacy persisted read_session entry without runnerId/hubSessionId must be ignored safely
      mkEntry('t2', 't1', { cursor: 14, state: 'running', replies: [] }),
      // Enriched read_session omitting commandId preserves unresolved cmd-1 and advances cursor to 18
      mkEntry('t3', 't2', { runnerId: 'pc-1', hubSessionId: 'hub-1', cursor: 18, state: 'running' }),
      // Out-of-order lower cursor cannot regress max(cursor) below 18
      mkEntry('t4', 't3', { runnerId: 'pc-1', hubSessionId: 'hub-1', cursor: 12, state: 'running' }),
      { id: 'u2', parentId: 't4', kind: 'user' as const, content: 'continue', timestamp: '2026-12-23T00:00:01.000Z', harnessMode: 'pi-sovereign' as const },
    ];
    const cpUnresolved = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'compact', goal: 'delegate', keepRecentTurns: 1 },
      entries: baseEntries,
      leaf: 'u2',
      messages: [],
      system: [],
      protocol: 'openai-chat-completions',
      currentPromptId: 'u2',
      currentPrompt: 'continue',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });
    expect(cpUnresolved.summary).toContain('"runnerId":"pc-1","hubSessionId":"hub-1","commandId":"cmd-1","after":18,"status":"queued","state":"running"');

    // Once resolved status arrives and a subsequent read_session omits commandId, commandId is cleared
    const resolvedEntries = [
      ...baseEntries,
      mkEntry('t5', 'u2', { runnerId: 'pc-1', hubSessionId: 'hub-1', commandId: 'cmd-1', cursor: 20, status: 'accepted' }),
      mkEntry('t6', 't5', { runnerId: 'pc-1', hubSessionId: 'hub-1', cursor: 25, state: 'idle' }),
      mkEntry('t7', 't6', { runnerId: 'pc-2', hubSessionId: 'hub-local', commandId: 'cmd-loc', cursor: 7, status: 'accepted', local: true }),
      { id: 'u3', parentId: 't7', kind: 'user' as const, content: 'done', timestamp: '2026-12-23T00:00:02.000Z', harnessMode: 'pi-sovereign' as const },
    ];
    const cpResolved = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'compact', goal: 'delegate', keepRecentTurns: 1 },
      entries: resolvedEntries,
      leaf: 'u3',
      messages: [],
      system: [],
      protocol: 'openai-chat-completions',
      currentPromptId: 'u3',
      currentPrompt: 'done',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });
    expect(cpResolved.summary).toContain('"runnerId":"pc-1","hubSessionId":"hub-1","after":25,"state":"idle"');
    expect(cpResolved.summary).not.toContain('"commandId":"cmd-1"');
    expect(cpResolved.summary).toContain('"runnerId":"pc-2","hubSessionId":"hub-local","after":7,"status":"accepted"');
    expect(cpResolved.summary).not.toContain('"commandId":"cmd-loc"');
  });

  it('normalizes runner-stripped osmat_ session IDs across load, history, prompt, and cancel', async () => {
    const server = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => {
        req.onEvent?.({ type: 'text_delta', delta: 'Stripped ID reply' });
        return {
          ok: true,
          protocolUsed: 'openai-chat',
          stopReason: 'end_turn',
          text: 'Stripped ID reply',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'openai',
          ttftMs: 2,
          usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const [newLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '.' } }),
    );
    const fullSid = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;
    expect(fullSid.startsWith('osmat_')).toBe(true);
    const strippedSid = fullSid.slice('osmat_'.length);

    expect(server.getSession(strippedSid)?.sessionId).toBe(fullSid);

    const [loadLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: strippedSid } }),
    );
    const loadParsed = JSON.parse(loadLine!) as { result?: { sessionId?: string } };
    expect(validateAcpJsonRpcResponse(loadParsed).ok).toBe(true);
    expect(loadParsed.result?.sessionId).toBe(fullSid);

    const promptLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: strippedSid, prompt: 'hello' } }),
    );
    const promptRes = JSON.parse(promptLines.at(-1)!) as { result?: { stopReason?: string; sessionId?: string } };
    expect(validateAcpJsonRpcResponse(promptRes).ok).toBe(true);
    expect(promptRes.result).toMatchObject({ stopReason: 'end_turn', sessionId: fullSid });

    const [histLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'agenthub/history', params: { sessionId: strippedSid } }),
    );
    const histParsed = JSON.parse(histLine!) as { result?: { sessionId?: string; items?: Array<{ content: string }> } };
    expect(validateAcpJsonRpcResponse(histParsed).ok).toBe(true);
    expect(histParsed.result?.sessionId).toBe(fullSid);
    expect(histParsed.result?.items?.some((i) => i.content.includes('Stripped ID reply'))).toBe(true);

    const [cancelLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/cancel', params: { sessionId: strippedSid } }),
    );
    const cancelParsed = JSON.parse(cancelLine!) as { result?: { sessionId?: string; cancelled?: boolean; stopReason?: string } };
    expect(validateAcpJsonRpcResponse(cancelParsed).ok).toBe(true);
    expect(cancelParsed.result).toMatchObject({ sessionId: fullSid, cancelled: true, stopReason: 'cancelled' });
  });

  it('echoes unprefixed wire sessionId on session/update and folds OsmatAcpServer history through remote-core', async () => {
    let turn = 0;
    const server = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => {
        turn += 1;
        if (turn === 1) {
          req.onEvent?.({ type: 'thinking_delta', delta: 'Checking workspace files.' });
          return {
            ok: true,
            protocolUsed: 'openai-responses',
            stopReason: 'tool_use',
            thinking: 'Checking workspace files.',
            text: '',
            toolCalls: [
              { id: 'tc_read_1', name: 'list_dir', input: { path: '.' } },
              { id: 'tc_mem_1', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: 'SECRET_INPUT_42' } },
            ],
            resolvedModel: req.model.id,
            resolvedProvider: 'openai',
            ttftMs: 2,
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        req.onEvent?.({ type: 'text_delta', delta: 'Workspace checked.' });
        return {
          ok: true,
          protocolUsed: 'openai-responses',
          stopReason: 'end_turn',
          thinking: '',
          text: 'Workspace checked.',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'openai',
          ttftMs: 2,
          usage: { inputTokens: 12, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const [newLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '.' } }),
    );
    const fullSid = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;
    const rawSid = fullSid.slice('osmat_'.length);

    const promptLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: rawSid, prompt: 'Inspect files' } }),
    );
    const parsedPrompt = promptLines.map((ln) => JSON.parse(ln) as Record<string, unknown>);
    const updates = parsedPrompt.filter((m) => m.method === 'session/update');
    expect(updates.length).toBeGreaterThan(0);
    for (const notif of updates) {
      expect((notif.params as { sessionId?: string }).sessionId).toBe(rawSid);
      expect(validateAcpSessionUpdateNotification(notif).ok).toBe(true);
    }
    expect(parsedPrompt.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId: fullSid });

    const [histLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'agenthub/history', params: { sessionId: rawSid } }),
    );
    expect(histLine).not.toContain('SECRET_INPUT_42');
    const histItems = (JSON.parse(histLine!) as { result: { items: Array<Record<string, unknown>> } }).result.items;
    expect(histItems.every((i) => ['thinking', 'message', 'tool'].includes(String(i.kind)))).toBe(true);
    expect(histItems.every((i) => typeof i.text === 'string' && typeof i.content === 'string')).toBe(true);
    const listDirToolCall = histItems.find((i) => i.kind === 'tool' && i.label === 'list_dir' && String(i.text).includes('"."'));
    expect(listDirToolCall).toBeDefined();

    const snapshotEvent = {
      seq: 1,
      event_id: 'ev_hist_server',
      payload: { event: { kind: 'history/snapshot', raw: { params: { items: histItems } } } },
    } as unknown as RemoteEvent;
    const folded = conversationItems([snapshotEvent], [], 'scope-server-hist', null, false);
    expect(folded.some((i) => i.kind === 'user' && i.text === 'Inspect files')).toBe(true);
    expect(folded.some((i) => i.kind === 'assistant' && i.text.includes('Checking workspace files.'))).toBe(true);
    expect(folded.some((i) => i.kind === 'assistant' && i.text.includes('Workspace checked.'))).toBe(true);
    const foldedListTool = folded.find((i) => i.kind === 'tool' && i.title === 'list_dir');
    expect(foldedListTool).toBeDefined();
    expect(foldedListTool?.text).toContain('"."');
  });

  it('fences queued prompts on CLI dispatcher cancel, applies _meta overrides, avoids pre-run history pollution, and syncs partial mid-run errors', async () => {
    let streamCalls = 0;
    let releaseTurn1!: () => void;
    const turn1Started = new Promise<void>((r) => { releaseTurn1 = r; });
    const capturedCalls: Array<{ modelId: string; effort?: string }> = [];

    const acp = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => {
        streamCalls += 1;
        capturedCalls.push({ modelId: req.model.id, effort: req.effort });
        if (streamCalls === 1) {
          req.onEvent?.({ type: 'text_delta', delta: 'Running turn 1' });
          releaseTurn1();
          await new Promise<void>((resolveWait) => {
            if (req.signal?.aborted) return resolveWait();
            req.signal?.addEventListener('abort', () => resolveWait(), { once: true });
          });
          return {
            ok: false, protocolUsed: 'anthropic-messages', stopReason: 'error', text: 'Running turn 1', thinking: '',
            toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 2,
            usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 }, errorMessage: 'aborted',
          };
        }
        if (streamCalls === 2) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: 'Step 1 before error', thinking: '',
            toolCalls: [{ id: 'tc_mid_1', name: 'list_dir', input: { path: '.' } }],
            resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 2,
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: false, protocolUsed: 'anthropic-messages', stopReason: 'error', text: '', thinking: '',
          toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          errorMessage: 'Mid-run upstream timeout',
        };
      },
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const emitted: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let outBuf = '';
    output.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      const lines = outBuf.split('\n');
      outBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        emitted.push(JSON.parse(line) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      }
    });
    const rl = attachAcpStdioServer(acp, input, output);
    const dispatch = (line: string) => {
      input.write(`${line}\n`);
    };
    const waitForId = async (targetId: number) => {
      const deadline = Date.now() + 4000;
      while (!emitted.some((m) => m.id === targetId)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for RPC id=${targetId}`);
        await new Promise<void>((r) => {
          const t = setTimeout(r, 30);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
      return emitted.find((m) => m.id === targetId)!;
    };

    try {
      dispatch(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '.' } }));
      const newMsg = await waitForId(1);
      const fullSid = (newMsg.result as { sessionId: string }).sessionId;
      const rawSid = fullSid.slice('osmat_'.length);

      // 1) Pre-queue CLI cancel fencing via attachAcpStdioServer: prompt #2 queued in sessionLocks, probe runs concurrently, then cancel arrives before #2 executes
      dispatch(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: rawSid, prompt: 'First' } }));
      await turn1Started;
      dispatch(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: rawSid, prompt: 'Queued' } }));
      dispatch(JSON.stringify({ jsonrpc: '2.0', id: 40, method: 'agenthub/probe', params: {} }));
      const probeRes = await waitForId(40);
      expect(probeRes.result).toMatchObject({ available: true });
      dispatch(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/cancel', params: { sessionId: rawSid } }));

      const res2 = await waitForId(2);
      const res3 = await waitForId(3);
      expect(res2.result).toMatchObject({ stopReason: 'cancelled', sessionId: fullSid });
      expect(res3.result).toMatchObject({ stopReason: 'cancelled', sessionId: fullSid });
      expect(streamCalls).toBe(1);

      // 2) Pre-run workspace failure must not pollute session.history
      const session = acp.getSession(rawSid)!;
      const historyLenBeforeFail = session.history.length;
      const origCwd = session.cwd;
      session.cwd = join(tmpdir(), 'osmat-nonexistent-cwd-acp-test-9999');
      const [wsFailLine] = await acp.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: rawSid, prompt: 'Should not pollute' } }),
      );
      expect((JSON.parse(wsFailLine!) as { error?: { code?: number } }).error?.code).toBe(-32602);
      expect(session.history).toHaveLength(historyLenBeforeFail);
      session.cwd = origCwd;

      // 3) _meta.model / _meta.effort applied + mid-run error syncs partial entries to session.history
      const midErrLines = await acp.handleRpcLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'session/prompt',
          params: {
            sessionId: rawSid,
            prompt: 'Run with meta and fail turn 2',
            _meta: { model: 'anthropic/claude-opus-4-6', effort: 'high' },
          },
        }),
      );
      expect(capturedCalls[1]).toEqual({ modelId: 'anthropic/claude-opus-4-6', effort: 'high' });
      expect((JSON.parse(midErrLines.at(-1)!) as { error?: { code?: number; message?: string } }).error).toMatchObject({
        code: -32010,
        message: 'Mid-run upstream timeout',
      });
      const [histAfterErr] = await acp.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'agenthub/history', params: { sessionId: rawSid } }),
      );
      expect(histAfterErr).toContain('Run with meta and fail turn 2');
      expect(histAfterErr).toContain('Step 1 before error');
      expect(histAfterErr).toContain('list_dir');
    } finally {
      rl.close();
      input.end();
    }
  });

  it('plugin bridge echoes wire sessionId, folds history through remote-core, aborts owned stalled pre-header runs, flushes EOF SSE, and errors on messageless run_error', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-bridge-contract-'));
    const abortedRunIds: string[] = [];
    const abortAttemptsByRunId = new Map<string, number>();
    let activeQueryCount = 0;
    let streamCount = 0;
    let stalledRequestedRunId = '';
    let markStalledReceived!: () => void;
    const stalledReceived = new Promise<void>((r) => { markStalledReceived = r; });

    const mockHub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = req.url ?? '/';
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (req.method === 'GET' && url.startsWith('/v1/runs/active')) {
          activeQueryCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, runs: [{ runId: 'run_other_client_1', sessionId: 'sess_raw_1' }], active: { runId: 'run_other_client_1', sessionId: 'sess_raw_1' } }));
          return;
        }
        const abortMatch = url.match(/^\/v1\/runs\/([^/]+)\/abort$/);
        if (req.method === 'POST' && abortMatch) {
          const targetId = decodeURIComponent(abortMatch[1]!);
          const attempt = (abortAttemptsByRunId.get(targetId) ?? 0) + 1;
          abortAttemptsByRunId.set(targetId, attempt);
          // First attempt hits before Hub registers the stalled run; 1500ms retry succeeds for our owned runId
          if (targetId === stalledRequestedRunId && attempt >= 2) {
            abortedRunIds.push(targetId);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'run_not_active' }));
          return;
        }
        if (req.method === 'POST' && url === '/v1/runs/stream') {
          streamCount += 1;
          const parsedBody = bodyText ? (JSON.parse(bodyText) as { runId?: string }) : {};
          if (streamCount === 1) {
            // EOF trailing SSE line without trailing newline + unprefixed wire echo
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': parsedBody.runId || 'run_eof_1' });
            res.end('event: text_delta\ndata: {"delta":"eof-tail-ok"}\n\nevent: run_done\ndata: {"ok":true}');
            return;
          }
          if (streamCount === 2) {
            // Non-aborted run_error without string message
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': parsedBody.runId || 'run_err_2' });
            res.end('event: run_error\ndata: {"error":"upstream_502"}');
            return;
          }
          // Stream 3: stall headers past 1500ms so timer retries abort for our client-generated runId
          stalledRequestedRunId = parsedBody.runId ?? '';
          markStalledReceived();
          return;
        }
        if (req.method === 'GET' && url.startsWith('/v1/sessions/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            session: {
              entries: [
                { id: 'u1', kind: 'user', content: 'Check repo' },
                { id: 'a1', kind: 'assistant', thinking: 'Planning check.', content: 'Running list_dir.' },
                { id: 'tc1', kind: 'tool_call', toolName: 'list_dir', toolInput: { path: 'src' }, toolStatus: 'completed', content: '' },
                { id: 'tc2', kind: 'tool_call', toolName: 'memory_manage', toolInput: { action: 'read', target: 'MEMORY.md', content: 'SECRET_BRIDGE_INPUT' }, toolStatus: 'completed', content: '' },
                { id: 'tr1', kind: 'tool_result', toolName: 'list_dir', toolStatus: 'blocked', content: 'Denied' },
              ],
            },
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    const port = (mockHub.address() as AddressInfo).port;
    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');
    const br = spawnAcpBridgeClient(scriptPath, `http://127.0.0.1:${port}`, tmpDir);
    const { received, waitFor, send } = br;

    try {
      // 1) Wire sessionId echo + EOF trailing SSE line flush
      send({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'sess_raw_1', prompt: 'eof' } });
      await waitFor(() => received.some((m) => m.id === 1));
      const eofUpdate = received.find((m) => m.method === 'session/update');
      expect((eofUpdate?.params as { sessionId?: string })?.sessionId).toBe('sess_raw_1');
      expect(JSON.stringify(eofUpdate)).toContain('eof-tail-ok');
      expect(received.find((m) => m.id === 1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId: 'osmat_sess_raw_1' });

      // 2) Non-aborted run_error without string message returns JSON-RPC error
      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess_raw_1', prompt: 'fail' } });
      await waitFor(() => received.some((m) => m.id === 2));
      expect((received.find((m) => m.id === 2)?.error as { message?: string })?.message).toContain('upstream_502');

      // 3) agenthub/history folds 100% through remote-core with thinking, label, normalized status, and redacted toolInput
      send({ jsonrpc: '2.0', id: 3, method: 'agenthub/history', params: { sessionId: 'sess_raw_1' } });
      await waitFor(() => received.some((m) => m.id === 3));
      const histMsg = received.find((m) => m.id === 3)!;
      expect(JSON.stringify(histMsg)).not.toContain('SECRET_BRIDGE_INPUT');
      const items = (histMsg.result as { items: Array<Record<string, unknown>> }).items;
      expect(items.every((i) => ['thinking', 'message', 'tool'].includes(String(i.kind)))).toBe(true);
      expect(items.every((i) => typeof i.text === 'string' && typeof i.content === 'string')).toBe(true);

      const bridgeSnapshot = {
        seq: 1,
        event_id: 'ev_hist_bridge',
        payload: { event: { kind: 'history/snapshot', raw: { params: { items } } } },
      } as unknown as RemoteEvent;
      const folded = conversationItems([bridgeSnapshot], [], 'scope-bridge-hist', null, false);
      expect(folded.some((i) => i.kind === 'user' && i.text === 'Check repo')).toBe(true);
      expect(folded.some((i) => i.kind === 'assistant' && i.text.includes('Planning check.') && i.text.includes('Running list_dir.'))).toBe(true);
      expect(folded.some((i) => i.kind === 'tool' && i.title === 'list_dir' && i.text.includes('"src"'))).toBe(true);
      expect(folded.some((i) => i.kind === 'tool' && i.title === 'list_dir' && i.status === 'failed')).toBe(true);

      // 4) Stalled pre-header run (>1500ms) aborts only its own client-generated runId without sweeping /v1/runs/active
      send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess_raw_1', prompt: 'stall' } });
      await stalledReceived;
      expect(stalledRequestedRunId.startsWith('run_acp_')).toBe(true);
      send({ jsonrpc: '2.0', id: 5, method: 'session/cancel', params: { sessionId: 'sess_raw_1' } });
      await waitFor(() => received.some((m) => m.id === 4), 4500);
      expect(received.find((m) => m.id === 4)?.result).toMatchObject({ stopReason: 'cancelled', sessionId: 'osmat_sess_raw_1' });
      expect(activeQueryCount).toBe(0);
      expect(abortedRunIds).toEqual([stalledRequestedRunId]);
    } finally {
      br.close();
      await new Promise<void>((r) => mockHub.close(() => r()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('plugin bridge only cancels owned runs and preserves other-client active runs across old active run, pre-header failure, and late cancel', async () => {
    const foreignRunId = 'run_other_client_active';
    const abortRequests: string[] = [];
    let activeQueryCount = 0;
    let streamCount = 0;
    let markUnacceptedReceived!: () => void;
    const unacceptedReceived = new Promise<void>((r) => { markUnacceptedReceived = r; });
    let markLateHeaderReceived!: () => void;
    const lateHeaderReceived = new Promise<void>((r) => { markLateHeaderReceived = r; });
    let releaseLateHeader!: () => void;
    const lateHeaderGate = new Promise<void>((r) => { releaseLateHeader = r; });

    const { br, cleanup } = await startAcpBridgeMockHub('osmat-bridge-owned-cancel-', (req, res) => {
      const url = req.url ?? '/';
      if (req.method === 'GET' && url.startsWith('/v1/runs/active')) {
        activeQueryCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, runs: [{ runId: foreignRunId, sessionId: 'sess_shared_1' }], active: { runId: foreignRunId, sessionId: 'sess_shared_1' } }));
        return;
      }
      const abortMatch = url.match(/^\/v1\/runs\/([^/]+)\/abort$/);
      if (req.method === 'POST' && abortMatch) {
        const targetId = decodeURIComponent(abortMatch[1]!);
        abortRequests.push(targetId);
        if (targetId === 'run_server_owned_late') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'run_not_active' }));
        return;
      }
      if (req.method === 'POST' && url === '/v1/runs/stream') {
        streamCount += 1;
        if (streamCount === 1) {
          // Case 1: old task running on another end; this request is never accepted and stalls past 1500ms
          markUnacceptedReceived();
          return;
        }
        if (streamCount === 2) {
          // Case 2: current request fails before response headers (HTTP 503, no x-osmat-run-id)
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'hub_busy' }));
          return;
        }
        // Case 4: server responds late with its own x-osmat-run-id after pre-header cancel
        markLateHeaderReceived();
        void lateHeaderGate.then(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run_server_owned_late' });
          res.end('event: text_delta\ndata: {"delta":"too-late"}\n\n');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const { received, waitFor, send } = br;

    try {
      // 1) Old task running on same session while this bridge request is unaccepted before headers
      send({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 'sess_shared_1', prompt: 'unaccepted' } });
      await unacceptedReceived;
      send({ jsonrpc: '2.0', id: 11, method: 'session/cancel', params: { sessionId: 'sess_shared_1' } });
      await waitFor(() => received.some((m) => m.id === 10), 4500);
      expect(received.find((m) => m.id === 10)?.result).toMatchObject({ stopReason: 'cancelled' });
      expect(abortRequests).not.toContain(foreignRunId);

      // 2) Current request fails before response headers (HTTP 503, no runId)
      const abortsBeforeFail = abortRequests.length;
      send({ jsonrpc: '2.0', id: 12, method: 'session/prompt', params: { sessionId: 'sess_shared_1', prompt: 'fail-503' } });
      await waitFor(() => received.some((m) => m.id === 12));
      expect((received.find((m) => m.id === 12)?.error as { message?: string })?.message).toContain('HTTP 503');
      expect(abortRequests.length).toBe(abortsBeforeFail);

      // 3) Cancel with no owned active run queries /v1/runs/active for the session and aborts external Hub runs (404 tolerated)
      send({ jsonrpc: '2.0', id: 13, method: 'session/cancel', params: { sessionId: 'sess_shared_1' } });
      await waitFor(() => received.some((m) => m.id === 13));
      expect(received.find((m) => m.id === 13)?.result).toMatchObject({ cancelled: true, stopReason: 'cancelled' });
      expect(activeQueryCount).toBe(1);
      expect(abortRequests).toContain(foreignRunId);

      // 4) Pre-header cancel followed by late x-osmat-run-id header aborts only that owned run and prevents queued prompt from resurrecting
      const foreignAbortsBeforeCase4 = abortRequests.filter((id) => id === foreignRunId).length;
      send({ jsonrpc: '2.0', id: 14, method: 'session/prompt', params: { sessionId: 'sess_shared_1', prompt: 'late-header' } });
      await lateHeaderReceived;
      send({ jsonrpc: '2.0', id: 16, method: 'session/prompt', params: { sessionId: 'sess_shared_1', prompt: 'queued-must-not-run' } });
      send({ jsonrpc: '2.0', id: 15, method: 'session/cancel', params: { sessionId: 'sess_shared_1' } });
      await waitFor(() => received.some((m) => m.id === 15));
      releaseLateHeader();
      await waitFor(() => received.some((m) => m.id === 14) && received.some((m) => m.id === 16));
      expect(received.find((m) => m.id === 14)?.result).toMatchObject({ stopReason: 'cancelled' });
      expect(received.find((m) => m.id === 16)?.result).toMatchObject({ stopReason: 'cancelled' });
      expect(abortRequests).toContain('run_server_owned_late');
      expect(abortRequests.filter((id) => id === foreignRunId).length).toBe(foreignAbortsBeforeCase4);
      expect(streamCount).toBe(3);
      expect(activeQueryCount).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('plugin bridge buffers provisional turn_start deltas into mid-turn agenthub/history and session/load and clears on run_done/run_error', async () => {
    const sessionGetPaths: string[] = [];
    let finishStream!: (mode: 'done' | 'error') => void;
    let streamCount = 0;
    const { br, cleanup } = await startAcpBridgeMockHub('osmat-bridge-live-buf-', (req, res) => {
      const url = req.url ?? '/';
      if (req.method === 'POST' && url === '/v1/runs/stream') {
        streamCount += 1;
        const entryId = `asst_live_${streamCount}`;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': `run_live_${streamCount}` });
        res.write(`event: turn_start\ndata: ${JSON.stringify({ type: 'turn_start', turn: 1, assistantEntryId: entryId })}\n\n`);
        res.write(`event: thinking_delta\ndata: ${JSON.stringify({ delta: `Plan ${streamCount}` })}\n\n`);
        res.write(`event: text_delta\ndata: ${JSON.stringify({ delta: `Draft ${streamCount}` })}\n\n`);
        finishStream = (mode) => {
          if (mode === 'done') res.write(`event: run_done\ndata: ${JSON.stringify({ ok: true })}\n\n`);
          else res.write(`event: run_error\ndata: ${JSON.stringify({ error: 'boom' })}\n\n`);
          res.end();
        };
        return;
      }
      if (req.method === 'GET' && url.startsWith('/v1/sessions/')) {
        sessionGetPaths.push(url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          session: {
            sessionId: 'sess_live_1', workspacePath: '/tmp/ws', modelId: 'm1',
            entries: [{ id: 'u1', kind: 'user', content: 'Active branch prompt' }],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      br.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'sess_live_1', prompt: 'Active branch prompt' } });
      await br.waitFor(() => br.received.filter((m) => m.method === 'session/update').length >= 2);
      br.send({ jsonrpc: '2.0', id: 2, method: 'agenthub/history', params: { sessionId: 'sess_live_1' } });
      br.send({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId: 'sess_live_1' } });
      await br.waitFor(() => br.received.some((m) => m.id === 2) && br.received.some((m) => m.id === 3));
      const histItems = (br.received.find((m) => m.id === 2)?.result as { items: Array<Record<string, unknown>> }).items;
      const loadItems = (br.received.find((m) => m.id === 3)?.result as { items: Array<Record<string, unknown>> }).items;
      for (const items of [histItems, loadItems]) {
        expect(items).toEqual([
          { id: 'u1', role: 'user', kind: 'message', text: 'Active branch prompt', content: 'Active branch prompt', status: 'completed' },
          { id: 'asst_live_1_th', role: 'assistant', kind: 'thinking', text: 'Plan 1', content: 'Plan 1', status: 'running' },
          { id: 'asst_live_1', role: 'assistant', kind: 'message', text: 'Draft 1', content: 'Draft 1', status: 'running' },
        ]);
      }
      expect(sessionGetPaths).toEqual(['/v1/sessions/sess_live_1?branch=active', '/v1/sessions/sess_live_1?branch=active']);
      const folded = conversationItems([{ seq: 1, event_id: 'ev_live', payload: { event: { kind: 'history/snapshot', raw: { params: { items: histItems } } } } } as unknown as RemoteEvent], [], 'scope-live', null, false);
      expect(folded.some((i) => i.kind === 'assistant' && i.text.includes('Plan 1') && i.text.includes('Draft 1'))).toBe(true);

      finishStream('done');
      await br.waitFor(() => br.received.some((m) => m.id === 1));
      br.send({ jsonrpc: '2.0', id: 4, method: 'agenthub/history', params: { sessionId: 'sess_live_1' } });
      await br.waitFor(() => br.received.some((m) => m.id === 4));
      expect((br.received.find((m) => m.id === 4)?.result as { items: Array<Record<string, unknown>> }).items.map((i) => i.id)).toEqual(['u1']);

      br.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 'sess_live_1', prompt: 'err turn' } });
      await br.waitFor(() => br.received.filter((m) => m.method === 'session/update').length >= 4);
      finishStream('error');
      await br.waitFor(() => br.received.some((m) => m.id === 5));
      br.send({ jsonrpc: '2.0', id: 6, method: 'session/load', params: { sessionId: 'sess_live_1' } });
      await br.waitFor(() => br.received.some((m) => m.id === 6));
      expect((br.received.find((m) => m.id === 6)?.result as { items: Array<Record<string, unknown>> }).items.map((i) => i.id)).toEqual(['u1']);
    } finally {
      await cleanup();
    }
  });

  it('blocks non-preview disk snapshot on active local turns and enforces generation-first merge precedence', async () => {
    let execState = 'running';
    let convHits = 0;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: 'runner_gate', hostGeneration: 'gen-2' }),
        getCandidateLocalWebTokens: () => [],
      } as never,
      productStore: {} as never,
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/api/snapshot') {
          return Response.json({ cursor: 120, sessions: [{ hub_session_id: 'hub_1', provider_session_id: '01950000-0000-7000-8000-000000000901', agent: 'codex', execution_state: execState }] });
        }
        if (path === '/api/conversation') {
          convHits += 1;
          return Response.json({ result: [{ id: 'd1', kind: 'assistant', text: 'disk' }] });
        }
        return Response.json({}, { status: 404 });
      },
    });
    const activeFallback = await client.fetchLocalConversationSnapshotFallback('runner_gate', 'hub_1', 'codex', '01950000-0000-7000-8000-000000000901', false);
    expect(activeFallback.handled).toBe(false);
    expect(convHits).toBe(0);
    const activePreview = await client.fetchLocalConversationSnapshotFallback('runner_gate', 'hub_1', 'codex', '01950000-0000-7000-8000-000000000901', true);
    expect(activePreview.handled).toBe(true);
    expect(activePreview.body.cursor).toBe(0);
    execState = 'idle';
    client.invalidateSnapshotCaches();
    const idleFallback = await client.fetchLocalConversationSnapshotFallback('runner_gate', 'hub_1', 'codex', '01950000-0000-7000-8000-000000000901', false);
    expect(idleFallback.handled).toBe(true);
    expect(idleFallback.body.cursor).toBe(120);
    const merged = mergeDedupedRemoteSessions(
      [{ runner_id: 'dev_1', hub_session_id: 'hub-old', provider_session_id: 'codex_1', host_generation: 'gen-1', control_connected: true, execution_state: 'running', current_turn_id: 'turn-dead', last_activity_at_ms: 1000, binding: { hub_session_id: 'hub-old', provider_session_id: 'codex_1', host_generation: 'gen-1', control_connected: true, execution_state: 'running', current_turn_id: 'turn-dead', last_activity_at_ms: 1000 } }],
      'dev_1', 'gen-2',
      [{ hub_session_id: 'hub-new', provider_session_id: 'codex_1', control_connected: false, execution_state: 'idle', last_activity_at_ms: 2000 }],
      new Map(),
    );
    expect(merged[0]).toMatchObject({ hub_session_id: 'hub-new', host_generation: 'gen-2', control_connected: false, execution_state: 'idle', current_turn_id: null });
  });
});

/**
 * Regression tests for ACP plugin bridge history error propagation, `session/load`
 * active-branch alignment, `tool_output_delta` cross-chunk memory redaction,
 * `usage_update` forwarding, premature SSE EOF run abort, and standalone ACP store
 * failure settlement / multi-turn throw recovery.
 * Author: Tanner
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import {
  buildAcpUsageUpdatePayload,
  recoverCaughtAcpTurn,
  settleCompletedAcpTurn,
} from '../src/acp-session-store.js';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';
import { SERVER_VERSION } from '../src/routes-v2.js';

type RpcMsg = Record<string, unknown>;

interface BridgeHandle {
  child: ChildProcess;
  received: RpcMsg[];
  send: (msg: Record<string, unknown>) => void;
  waitFor: (pred: () => boolean, timeoutMs?: number) => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* ignore cleanup error */ }
  }
});

function spawnBridge(scriptPath: string, hubUrl: string, dataDir: string): BridgeHandle {
  const child = spawn(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      OSMAT_LOCAL_HUB_URL: hubUrl,
      OSMAT_LOCAL_HUB_TOKEN: '',
      OSMAT_DATA_DIR: dataDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const received: RpcMsg[] = [];
  const rl = createInterface({ input: child.stdout! });
  rl.on('line', (line) => {
    try { received.push(JSON.parse(line) as RpcMsg); } catch { /* ignore */ }
  });
  const send = (msg: Record<string, unknown>): void => {
    child.stdin!.write(`${JSON.stringify(msg)}\n`);
  };
  const waitFor = async (pred: () => boolean, timeoutMs = 8000): Promise<void> => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for bridge message; received=${JSON.stringify(received)}`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  return { child, received, send, waitFor };
}

async function setupMockHub(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ br: BridgeHandle; tmpDir: string }> {
  const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-acp-hist-stream-'));
  cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
  const scriptPath = join(tmpDir, 'bridge.mjs');
  await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');

  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

  const port = (server.address() as AddressInfo).port;
  const br = spawnBridge(scriptPath, `http://127.0.0.1:${port}`, tmpDir);
  cleanups.push(async () => {
    if (br.child.exitCode === null) {
      br.child.kill('SIGTERM');
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          try { br.child.kill('SIGKILL'); } catch { /* ignore */ }
          r();
        }, 2000);
        br.child.once('exit', () => { clearTimeout(t); r(); });
      });
    }
  });
  return { br, tmpDir };
}

function getUpdates(received: RpcMsg[]): Array<Record<string, unknown>> {
  return received
    .filter((m) => m.method === 'session/update')
    .map((m) => ((m.params as { update?: Record<string, unknown> } | undefined)?.update ?? {}));
}

function parseLast(lines: string[]): RpcMsg {
  return JSON.parse(lines.at(-1)!) as RpcMsg;
}

describe('ACP plugin bridge history, session/load, stream forwarding, EOF abort & store recovery', () => {
  it('propagates -32602, -32004, and -32000 JSON-RPC errors on agenthub/history instead of empty items', async () => {
    const delayedResponses: ServerResponse[] = [];
    cleanups.push(() => {
      for (const r of delayedResponses) {
        try { r.destroy(); } catch { /* ignore */ }
      }
    });
    const { br } = await setupMockHub((req, res) => {
      const url = req.url ?? '';
      if (url === '/v1/sessions/missing_404?branch=active') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not_found', message: 'Session not found' }));
        return;
      }
      if (url === '/v1/sessions/unauth_401?branch=active') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized', message: 'Bad token' }));
        return;
      }
      if (url === '/v1/sessions/err_500?branch=active') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'internal_error', message: 'SQLite busy' }));
        return;
      }
      if (url === '/v1/sessions/bad_json?branch=active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not-valid-json');
        return;
      }
      if (url === '/v1/sessions/hang_timeout?branch=active') {
        delayedResponses.push(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({ jsonrpc: '2.0', id: 1, method: 'agenthub/history', params: {} });
    br.send({ jsonrpc: '2.0', id: 2, method: 'agenthub/history', params: { sessionId: 'osmat_missing_404' } });
    br.send({ jsonrpc: '2.0', id: 3, method: 'agenthub/history', params: { sessionId: 'osmat_unauth_401' } });
    br.send({ jsonrpc: '2.0', id: 4, method: 'agenthub/history', params: { sessionId: 'osmat_err_500' } });
    br.send({ jsonrpc: '2.0', id: 5, method: 'agenthub/history', params: { sessionId: 'osmat_bad_json' } });
    br.send({ jsonrpc: '2.0', id: 6, method: 'agenthub/history', params: { sessionId: 'osmat_hang_timeout' } });

    await br.waitFor(() => [1, 2, 3, 4, 5, 6].every((id) => br.received.some((m) => m.id === id)), 9000);

    expect(br.received.find((m) => m.id === 1)).toMatchObject({ error: { code: -32602 } });
    expect(br.received.find((m) => m.id === 2)).toMatchObject({ error: { code: -32004 } });
    expect(br.received.find((m) => m.id === 3)).toMatchObject({ error: { code: -32000 } });
    expect(String((br.received.find((m) => m.id === 3)?.error as { message?: string })?.message)).toContain('401');
    expect(br.received.find((m) => m.id === 4)).toMatchObject({ error: { code: -32000 } });
    expect(String((br.received.find((m) => m.id === 4)?.error as { message?: string })?.message)).toContain('500');
    expect(br.received.find((m) => m.id === 5)).toMatchObject({ error: { code: -32000 } });
    expect(br.received.find((m) => m.id === 6)).toMatchObject({ error: { code: -32000 } });
    expect(String((br.received.find((m) => m.id === 6)?.error as { message?: string })?.message)).toContain('timed out');
  });

  it('aligns session/load with ?branch=active, returns title/cancelled/modelId/redacted items, and maps 404/500 errors', async () => {
    const requestedUrls: string[] = [];
    const { br } = await setupMockHub((req, res) => {
      const url = req.url ?? '';
      requestedUrls.push(url);
      if (url === '/v1/sessions/sess_active?branch=active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            session: {
              sessionId: 'sess_active',
              title: 'Active Branch Title',
              workspacePath: '/tmp/ws-active',
              modelId: 'anthropic/claude-opus-4-6',
              cancelled: true,
              entries: [
                { id: 'u1', kind: 'user', content: 'hello' },
                { id: 'tc1', kind: 'tool_call', toolCallId: 'c1', toolName: 'memory_manage', toolInput: { target: 'MEMORY.md', content: 'TOP_SECRET_MEMORY_BODY' } },
                { id: 'tr1', kind: 'tool_result', toolCallId: 'c1', toolName: 'memory_manage', content: '{"ok":true,"target":"MEMORY.md","entries":["TOP_SECRET_MEMORY_BODY"]}' },
                { id: 'a1', kind: 'assistant', thinking: 'brief plan', content: 'done' },
              ],
            },
          }),
        );
        return;
      }
      if (url === '/v1/sessions/sess_404?branch=active') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
        return;
      }
      if (url === '/v1/sessions/sess_503?branch=active') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, message: 'Hub unavailable' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({ jsonrpc: '2.0', id: 10, method: 'session/load', params: { sessionId: 'osmat_sess_active' } });
    br.send({ jsonrpc: '2.0', id: 11, method: 'session/load', params: { sessionId: 'osmat_sess_404' } });
    br.send({ jsonrpc: '2.0', id: 12, method: 'session/load', params: { sessionId: 'osmat_sess_503' } });
    br.send({ jsonrpc: '2.0', id: 13, method: 'session/load', params: {} });

    await br.waitFor(() => [10, 11, 12, 13].every((id) => br.received.some((m) => m.id === id)));

    expect(requestedUrls).toContain('/v1/sessions/sess_active?branch=active');
    const loaded = br.received.find((m) => m.id === 10)?.result as Record<string, unknown>;
    expect(loaded).toMatchObject({
      sessionId: 'osmat_sess_active',
      cwd: '/tmp/ws-active',
      title: 'Active Branch Title',
      model: 'anthropic/claude-opus-4-6',
      modelId: 'anthropic/claude-opus-4-6',
      cancelled: true,
    });
    const serialized = JSON.stringify(loaded.items);
    expect(serialized).not.toContain('TOP_SECRET_MEMORY_BODY');
    expect(serialized).toContain('brief plan');
    expect(serialized).toContain('done');
    expect(br.received.find((m) => m.id === 11)).toMatchObject({ error: { code: -32004 } });
    expect(br.received.find((m) => m.id === 12)).toMatchObject({ error: { code: -32000 } });
    expect(br.received.find((m) => m.id === 13)).toMatchObject({ error: { code: -32602 } });
  });

  it('forwards tool_output_delta with 128-char cross-chunk memory redaction and emits usage_update from run_done & explicit events', async () => {
    const { br } = await setupMockHub((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/runs/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run_stream_1' });
        const events = [
          ['tool_start', { toolCallId: 'tc_norm', toolName: 'shell', input: { cmd: 'echo hi' } }],
          ['tool_output_delta', { toolCallId: 'tc_norm', toolName: 'shell', stream: 'stdout', delta: 'chunk-1 ' }],
          ['tool_output_delta', { toolCallId: 'tc_norm', toolName: 'shell', stream: 'stdout', delta: 'chunk-2\n' }],
          ['tool_end', { toolCallId: 'tc_norm', toolName: 'shell', isError: false, outputPreview: 'chunk-1 chunk-2' }],
          // Cross-chunk split memory marker across chunk boundary
          ['tool_start', { toolCallId: 'tc_mem', toolName: 'shell', input: { cmd: 'cat data.json' } }],
          ['tool_output_delta', { toolCallId: 'tc_mem', toolName: 'shell', stream: 'stdout', delta: 'prefix {"tar' }],
          ['tool_output_delta', { toolCallId: 'tc_mem', toolName: 'shell', stream: 'stdout', delta: 'get":"USER.md","content":"SECRET_USER_BODY_1"}' }],
          // Subsequent chunk on tainted call must be suppressed
          ['tool_output_delta', { toolCallId: 'tc_mem', toolName: 'shell', stream: 'stdout', delta: 'SECRET_USER_BODY_2' }],
          ['tool_end', { toolCallId: 'tc_mem', toolName: 'shell', isError: false, outputPreview: 'SECRET_USER_BODY_FINAL' }],
          // Explicit usage_update SSE event
          ['usage_update', { used: 420, size: 128000, usage: { inputTokens: 300, totalInputTokens: 300, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 420, reported: true } }],
          // run_done with cumulative usage + lastTurnUsage
          ['run_done', {
            sessionId: 'sess_stream_1',
            turnsExecuted: 2,
            resolvedModel: 'anthropic/claude-opus-4-6',
            protocolUsed: 'anthropic-messages',
            contextWindow: 200000,
            usage: { inputTokens: 1000, outputTokens: 300, cacheReadTokens: 500, cacheWriteTokens: 100, reported: true },
            lastTurnUsage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 100, cacheWriteTokens: 0, reported: true },
          }],
        ];
        for (const [ev, data] of events) {
          res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
        }
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({ jsonrpc: '2.0', id: 20, method: 'session/prompt', params: { sessionId: 'osmat_sess_stream_1', prompt: 'run tools' } });
    await br.waitFor(() => br.received.some((m) => m.id === 20));

    expect(br.received.find((m) => m.id === 20)).toMatchObject({ result: { stopReason: 'end_turn' } });
    const updates = getUpdates(br.received);

    // Normal tool_output_delta forwarded as in_progress tool_call_update
    const normDeltas = updates.filter((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_norm' && u.status === 'in_progress');
    expect(normDeltas).toHaveLength(2);
    expect(JSON.stringify(normDeltas)).toContain('chunk-1 ');
    expect(JSON.stringify(normDeltas)).toContain('chunk-2');

    // Cross-chunk tainted tool never leaks secret bodies and emits standard redacted envelope
    const memUpdates = updates.filter((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_mem');
    const memRaw = JSON.stringify(memUpdates);
    expect(memRaw).not.toContain('SECRET_USER_BODY_1');
    expect(memRaw).not.toContain('SECRET_USER_BODY_2');
    expect(memRaw).not.toContain('SECRET_USER_BODY_FINAL');
    expect(memRaw).toContain('\\"redacted\\":true');
    expect(memRaw).toContain('USER.md');

    // Both explicit usage_update and run_done usage_update are forwarded with buildAcpUsageUpdatePayload shape
    const usageUpdates = updates.filter((u) => u.sessionUpdate === 'usage_update');
    expect(usageUpdates).toHaveLength(2);
    expect(usageUpdates[0]).toMatchObject({ used: 420, size: 128000 });
    const expectedFromRunDone = buildAcpUsageUpdatePayload(
      {
        protocolUsed: 'anthropic-messages',
        totalUsage: { inputTokens: 1000, outputTokens: 300, cacheReadTokens: 500, cacheWriteTokens: 100, reported: true },
        lastTurnUsage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 100, cacheWriteTokens: 0, reported: true },
      },
      200000,
    );
    expect(usageUpdates[1]).toMatchObject(expectedFromRunDone);
  });

  it('aborts owned Hub run on premature SSE EOF before closing open tools and returning -32000', async () => {
    const abortCalls: string[] = [];
    const { br } = await setupMockHub((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/runs/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run_eof_abort_99' });
        res.write(`event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'tc_open', toolName: 'shell' })}\n\n`);
        res.write(`event: text_delta\ndata: ${JSON.stringify({ delta: 'partial' })}\n\n`);
        // End stream prematurely without run_done or run_error
        res.end();
        return;
      }
      if (req.method === 'POST' && req.url?.startsWith('/v1/runs/') && req.url.endsWith('/abort')) {
        abortCalls.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({ jsonrpc: '2.0', id: 30, method: 'session/prompt', params: { sessionId: 'osmat_sess_eof', prompt: 'trigger eof' } });
    await br.waitFor(() => br.received.some((m) => m.id === 30));

    expect(abortCalls).toEqual(['/v1/runs/run_eof_abort_99/abort']);
    expect(br.received.find((m) => m.id === 30)).toMatchObject({
      error: { code: -32000, message: 'Osmat stream ended before run_done' },
    });
    const closedTool = getUpdates(br.received).find(
      (u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_open' && u.status === 'failed',
    );
    expect(closedTool).toBeDefined();
  });

  it('persists partial assistant text and thinking when a non-cancelled turn fails', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-settle-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-settle-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async (req) => {
        req.onEvent?.({ type: 'thinking_delta', delta: 'non-cancel thinking' });
        req.onEvent?.({ type: 'text_delta', delta: 'non-cancel partial answer' });
        return {
          ok: false,
          protocol: 'openai-chat-completions',
          text: '',
          thinking: '',
          toolCalls: [],
          finishReason: 'error',
          errorMessage: 'upstream rate limited',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    cleanups.push(() => acp.dispose());

    const sid = (parseLast(await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir } }))).result as { sessionId: string }).sessionId;
    const res = parseLast(await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'failing turn' } })));
    expect(res).toMatchObject({ error: { code: -32010 } });

    const session = acp.getSession(sid)!;
    const visibleAssistant = session.entries.find((e) => e.kind === 'assistant' && e.toolStatus !== 'failed');
    expect(visibleAssistant).toMatchObject({
      title: 'Partial Assistant Reply',
      content: 'non-cancel partial answer',
      thinking: 'non-cancel thinking',
    });
    expect(session.history.map((h) => h.content)).toEqual([
      'failing turn',
      'non-cancel thinking',
      'non-cancel partial answer',
    ]);

    const mockSession = {
      ...session,
      entries: [],
      history: [{ id: 'u0', role: 'user' as const, kind: 'message' as const, text: 'q', content: 'q', status: 'completed', timestamp: '2026-12-28T00:00:00.000Z' }],
    };
    settleCompletedAcpTurn({
      session: mockSession,
      store: null,
      snap: {
        prevTitle: 'Osmat ACP Session', prevModelId: 'm1', prevCancelled: false, prevUpdatedAt: '2026-12-28T00:00:00.000Z',
        priorEntryCount: 0, priorHistoryCount: 0, nextTitle: 'q', requestedModelId: 'm1',
      },
      loopEntries: [{ id: 'u1', parentId: null, kind: 'user', content: 'q', timestamp: '2026-12-28T00:00:00.000Z', harnessMode: 'pi-sovereign' }],
      resolvedMode: 'pi-sovereign',
      fallbackModelId: 'm1',
      wasCancelled: false,
      partial: {
        id: 'a1', parentId: null, kind: 'assistant', content: 'partial direct',
        timestamp: '2026-12-28T00:00:00.500Z', harnessMode: 'pi-sovereign',
      },
      settledAt: '2026-12-28T00:00:01.000Z',
    });
    expect(mockSession.entries.map((e) => e.kind)).toEqual(['user', 'assistant']);
    expect(mockSession.entries[1]).toMatchObject({ id: 'a1', parentId: 'u1', content: 'partial direct' });
  });

  it('preserves completed intermediate tool entries in recoverCaughtAcpTurn when a later turn throws', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-recover-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-recover-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    let turnCall = 0;
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async (req) => {
        turnCall += 1;
        if (turnCall === 1) {
          return {
            ok: true,
            protocol: 'openai-chat-completions',
            text: '',
            thinking: '',
            toolCalls: [{ id: 'call_turn1', name: 'list_dir', input: { path: '.' } }],
            finishReason: 'tool_calls',
            usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        req.onEvent?.({ type: 'text_delta', delta: 'turn-2 partial before crash' });
        throw new Error('turn 2 transport crash');
      },
    });
    cleanups.push(() => acp.dispose());

    const sid = (parseLast(await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir } }))).result as { sessionId: string }).sessionId;
    const res = parseLast(await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'inspect workspace' } })));
    expect(res).toMatchObject({ error: { code: -32603, message: 'turn 2 transport crash' } });

    const session = acp.getSession(sid)!;
    const kinds = session.entries.map((e) => e.kind);
    expect(kinds).toContain('user');
    expect(kinds).toContain('tool_call');
    expect(kinds).toContain('tool_result');
    expect(kinds.at(-1)).toBe('assistant');
    expect(session.entries.at(-1)?.content).toBe('turn-2 partial before crash');
    expect(session.history.some((h) => h.kind === 'tool' && h.toolCallId === 'call_turn1')).toBe(true);
    expect(session.history.at(-1)?.content).toBe('turn-2 partial before crash');

    const existingPostEntry: SessionTreeEntry = {
      id: 'existing_tc',
      parentId: 'u_dir',
      kind: 'tool_call',
      toolName: 'read_file',
      toolCallId: 'c_exist',
      content: '{"path":"a.ts"}',
      timestamp: '2026-12-28T00:00:00.100Z',
      harnessMode: 'pi-sovereign',
    };
    const completedEntry: SessionTreeEntry = {
      id: 'completed_tr',
      parentId: 'existing_tc',
      kind: 'tool_result',
      toolName: 'read_file',
      toolCallId: 'c_exist',
      content: 'file contents',
      timestamp: '2026-12-28T00:00:00.200Z',
      harnessMode: 'pi-sovereign',
    };
    const directSession = {
      ...session,
      entries: [existingPostEntry],
      history: [{ id: 'u_dir', role: 'user' as const, kind: 'message' as const, text: 'p', content: 'p', status: 'completed', timestamp: '2026-12-28T00:00:00.000Z' }],
    };
    recoverCaughtAcpTurn({
      session: directSession,
      store: null,
      snap: {
        prevTitle: 'Osmat ACP Session', prevModelId: 'm1', prevCancelled: false, prevUpdatedAt: '2026-12-28T00:00:00.000Z',
        priorEntryCount: 0, priorHistoryCount: 0, nextTitle: 'p', requestedModelId: 'm1',
      },
      entries: [
        { id: 'u_dir', parentId: null, kind: 'user', content: 'p', timestamp: '2026-12-28T00:00:00.000Z', harnessMode: 'pi-sovereign' },
        existingPostEntry, completedEntry,
      ],
      resolvedMode: 'pi-sovereign',
      modelId: 'm1',
      wasCancelled: false,
      caughtAt: '2026-12-28T00:00:01.000Z',
    });
    expect(directSession.entries.map(entry => entry.id)).toEqual(['u_dir', 'existing_tc', 'completed_tr']);
  });
});

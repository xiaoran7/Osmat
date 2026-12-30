import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SERVER_VERSION } from '../src/index.js';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';

interface BridgeClient {
  child: ChildProcessWithoutNullStreams;
  received: Array<Record<string, unknown>>;
  send: (obj: unknown) => void;
  sendRaw: (line: string) => void;
  waitFor: (pred: () => boolean, timeoutMs?: number) => Promise<void>;
  waitForExit: (timeoutMs?: number) => Promise<number | null>;
}

function spawnBridge(scriptPath: string, hubUrl: string, dataDir: string): BridgeClient {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, OSMAT_LOCAL_HUB_URL: hubUrl, OSMAT_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const received: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  let buf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const ln of lines) {
      if (!ln.trim()) continue;
      received.push(JSON.parse(ln) as Record<string, unknown>);
      while (waiters.length > 0) waiters.shift()!();
    }
  });
  const waitFor = async (pred: () => boolean, timeoutMs = 4000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for bridge RPC message');
      await new Promise<void>((r) => {
        const t = setTimeout(r, 25);
        waiters.push(() => { clearTimeout(t); r(); });
      });
    }
  };
  const sendRaw = (line: string): void => {
    child.stdin.write(`${line}\n`);
  };
  const send = (obj: unknown): void => sendRaw(JSON.stringify(obj));
  const waitForExit = async (timeoutMs = 3000): Promise<number | null> => {
    if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
    return await new Promise<number | null>((resolveExit, rejectExit) => {
      const t = setTimeout(() => rejectExit(new Error('Timed out waiting for bridge exit')), timeoutMs);
      child.once('exit', (code) => { clearTimeout(t); resolveExit(code); });
    });
  };
  return { child, received, send, sendRaw, waitFor, waitForExit };
}

async function stopBridge(br: BridgeClient): Promise<void> {
  if (br.child.exitCode !== null || br.child.signalCode !== null) return;
  if (!br.child.stdin.destroyed && !br.child.stdin.writableEnded) br.child.stdin.end();
  if (!br.child.killed) br.child.kill();
  await br.waitForExit(3000).catch(() => {});
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function getToolUpdates(received: Array<Record<string, unknown>>) {
  return received
    .map((msg, index) => ({ msg, index }))
    .filter(({ msg }) => {
      const params = msg.params as { update?: { sessionUpdate?: string } } | undefined;
      return msg.method === 'session/update' && params?.update?.sessionUpdate === 'tool_call_update';
    })
    .map(({ msg, index }) => {
      const update = (msg.params as { update: { toolCallId: string; status: string; content?: Array<{ content?: { text?: string } }> } }).update;
      return { index, toolCallId: update.toolCallId, status: update.status, text: update.content?.[0]?.content?.text ?? '' };
    });
}

describe('ACP bridge open-tool settlement, session ID trimming, and JSON-RPC 2.0 framing', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupMockHub(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-acp-framing-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');

    const server = createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${port}`;
    const br = spawnBridge(scriptPath, hubUrl, tmpDir);
    cleanups.push(() => stopBridge(br));
    return { br, hubUrl, tmpDir, scriptPath };
  }

  it('closes open named and unnamed tools before cancelled result without duplicating completed tools', async () => {
    const abortedRuns: string[] = [];
    let openStreamRes: ServerResponse | null = null;
    const { br } = await setupMockHub(async (req, res) => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url === '/v1/runs/stream') {
        const body = await readJsonBody(req);
        const runId = String(body.runId ?? 'run_cancel_1');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': runId });
        res.write(`event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'tc_done', toolName: 'read_file' })}\n\n`);
        res.write(`event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'tc_done', toolName: 'read_file', output: 'ok' })}\n\n`);
        res.write(`event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'tc_open_named', toolName: 'run_shell' })}\n\n`);
        res.write(`event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'tc_open_unnamed' })}\n\n`);
        openStreamRes = res;
        return;
      }
      if (req.method === 'POST' && url.includes('/abort')) {
        abortedRuns.push(url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        openStreamRes?.end();
        openStreamRes = null;
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'osmat_s_cancel', prompt: 'run tools' } });
    await br.waitFor(() =>
      br.received.filter((m) => (m.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate === 'tool_call').length === 3,
    );

    br.send({ jsonrpc: '2.0', id: 2, method: 'session/cancel', params: { sessionId: 'osmat_s_cancel' } });
    await br.waitFor(() => br.received.some((m) => m.id === 1));

    const promptResIdx = br.received.findIndex((m) => m.id === 1);
    expect(br.received[promptResIdx]).toMatchObject({ id: 1, result: { stopReason: 'cancelled', sessionId: 'osmat_s_cancel' } });
    expect(abortedRuns.length).toBeGreaterThanOrEqual(1);

    const updates = getToolUpdates(br.received);
    const doneUpdates = updates.filter((u) => u.toolCallId === 'tc_done');
    const namedUpdates = updates.filter((u) => u.toolCallId === 'tc_open_named');
    const unnamedUpdates = updates.filter((u) => u.toolCallId === 'tc_open_unnamed');

    expect(doneUpdates).toHaveLength(1);
    expect(doneUpdates[0]?.status).toBe('completed');
    expect(namedUpdates).toHaveLength(1);
    expect(namedUpdates[0]?.status).toBe('failed');
    expect(namedUpdates[0]?.index).toBeLessThan(promptResIdx);
    expect(namedUpdates[0]?.text.length).toBeGreaterThan(0);
    expect(unnamedUpdates).toHaveLength(1);
    expect(unnamedUpdates[0]?.status).toBe('failed');
    expect(unnamedUpdates[0]?.index).toBeLessThan(promptResIdx);
  });

  it('closes open tools before returning -32000 on run_error and premature EOF', async () => {
    const { br } = await setupMockHub(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/runs/stream') {
        const body = await readJsonBody(req);
        const prompt = String(body.prompt ?? '');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': String(body.runId ?? 'run_1') });
        if (prompt === 'trigger-error') {
          res.write(`event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'tc_err', toolName: 'search_files' })}\n\n`);
          res.write(`event: run_error\ndata: ${JSON.stringify({ message: 'upstream provider boom' })}\n\n`);
          res.end();
          return;
        }
        res.write(`event: tool_start\ndata: ${JSON.stringify({ toolCallId: 'tc_eof', toolName: 'edit_file' })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 'osmat_s_err', prompt: 'trigger-error' } });
    await br.waitFor(() => br.received.some((m) => m.id === 10));
    const errResIdx = br.received.findIndex((m) => m.id === 10);
    expect(br.received[errResIdx]).toMatchObject({ id: 10, error: { code: -32000, message: 'upstream provider boom' } });
    const errUpdates = getToolUpdates(br.received).filter((u) => u.toolCallId === 'tc_err');
    expect(errUpdates).toHaveLength(1);
    expect(errUpdates[0]?.status).toBe('failed');
    expect(errUpdates[0]?.index).toBeLessThan(errResIdx);

    br.send({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: 'osmat_s_eof', prompt: 'trigger-eof' } });
    await br.waitFor(() => br.received.some((m) => m.id === 11));
    const eofResIdx = br.received.findIndex((m) => m.id === 11);
    expect(br.received[eofResIdx]).toMatchObject({ id: 11, error: { code: -32000, message: 'Osmat stream ended before run_done' } });
    const eofUpdates = getToolUpdates(br.received).filter((u) => u.toolCallId === 'tc_eof');
    expect(eofUpdates).toHaveLength(1);
    expect(eofUpdates[0]?.status).toBe('failed');
    expect(eofUpdates[0]?.index).toBeLessThan(eofResIdx);
  });

  it('trims whitespace-padded session IDs across load, history, prompt, and cancel', async () => {
    const requestedPaths: string[] = [];
    const promptSessionIds: string[] = [];
    let activeStreamRes: ServerResponse | null = null;
    const { br } = await setupMockHub(async (req, res) => {
      const url = req.url ?? '';
      requestedPaths.push(`${req.method} ${url}`);
      if (req.method === 'GET' && url === '/v1/sessions/sess_pad?branch=active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session: { sessionId: 'sess_pad', title: 'Padded', workspacePath: '/tmp/ws', modelId: 'm1', cancelled: false, entries: [] } }));
        return;
      }
      if (req.method === 'GET' && url === '/v1/sessions/sess_raw?branch=active') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session: { sessionId: 'sess_raw', title: 'Raw', workspacePath: '/tmp/ws', modelId: 'm1', cancelled: false, entries: [] } }));
        return;
      }
      if (req.method === 'POST' && url === '/v1/runs/stream') {
        const body = await readJsonBody(req);
        promptSessionIds.push(String(body.sessionId ?? ''));
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': String(body.runId ?? 'run_pad') });
        res.write(`event: text_delta\ndata: ${JSON.stringify({ delta: 'working' })}\n\n`);
        activeStreamRes = res;
        return;
      }
      if (req.method === 'POST' && url.includes('/abort')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        activeStreamRes?.end();
        activeStreamRes = null;
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({ jsonrpc: '2.0', id: 20, method: 'session/load', params: { sessionId: '  osmat_sess_pad  ' } });
    br.send({ jsonrpc: '2.0', id: 21, method: 'agenthub/history', params: { sessionId: '\tosmat_sess_pad\n' } });
    br.send({ jsonrpc: '2.0', id: 22, method: 'session/load', params: { sessionId: '  sess_raw  ' } });
    await br.waitFor(() => br.received.some((m) => m.id === 22));

    expect(br.received.find((m) => m.id === 20)).toMatchObject({ result: { sessionId: 'osmat_sess_pad', title: 'Padded', modelId: 'm1', cancelled: false, items: [] } });
    expect(br.received.find((m) => m.id === 21)).toMatchObject({ result: { sessionId: 'osmat_sess_pad', items: [] } });
    expect(br.received.find((m) => m.id === 22)).toMatchObject({ result: { sessionId: 'osmat_sess_raw', title: 'Raw', modelId: 'm1', cancelled: false, items: [] } });
    expect(requestedPaths.filter((p) => p === 'GET /v1/sessions/sess_pad?branch=active')).toHaveLength(2);
    expect(requestedPaths).toContain('GET /v1/sessions/sess_raw?branch=active');

    br.send({ jsonrpc: '2.0', id: 23, method: 'session/prompt', params: { sessionId: '  osmat_sess_pad  ', prompt: 'hello' } });
    await br.waitFor(() => br.received.some((m) => m.method === 'session/update'));
    br.send({ jsonrpc: '2.0', id: 24, method: 'session/cancel', params: { sessionId: '  osmat_sess_pad  ' } });
    await br.waitFor(() => br.received.some((m) => m.id === 23) && br.received.some((m) => m.id === 24));

    expect(promptSessionIds).toEqual(['sess_pad']);
    expect(br.received.find((m) => m.id === 23)).toMatchObject({ result: { stopReason: 'cancelled', sessionId: 'osmat_sess_pad' } });
    expect(br.received.find((m) => m.id === 24)).toMatchObject({ result: { cancelled: true, sessionId: 'osmat_sess_pad' } });
  });

  it('enforces JSON-RPC 2.0 -32600 for invalid frames and stays silent on notifications', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-acp-rpc-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');

    // Empty hub URL ensures hubFetch throws 'osmat_hub_offline' to test catch-level -32603 guarding.
    const br = spawnBridge(scriptPath, '', tmpDir);
    cleanups.push(() => stopBridge(br));

    // Invalid frames -> -32600 (and malformed JSON -> -32700)
    br.sendRaw('null');
    br.sendRaw('[]');
    br.sendRaw('[1, 2]');
    br.sendRaw('42');
    br.sendRaw('"hello"');
    br.sendRaw('true');
    br.sendRaw('{}');
    br.sendRaw('{"jsonrpc":"2.0","id":7}');
    br.sendRaw('{"jsonrpc":"2.0","id":8,"method":123}');
    br.sendRaw('{"jsonrpc":"1.0","id":9,"method":"initialize"}');
    br.sendRaw('{"jsonrpc":"2.0","id":{},"method":"initialize"}');
    br.sendRaw('{malformed');

    // Notifications -> must produce zero error responses (both unknown method and throwing handler)
    br.send({ jsonrpc: '2.0', method: 'notifications/unknown_event', params: {} });
    br.send({ jsonrpc: '2.0', method: 'initialize', params: {} });
    br.send({ jsonrpc: '2.0', method: 'session/new', params: {} });

    // Requests with id -> must still receive -32601 / -32603 / result
    br.send({ jsonrpc: '2.0', id: 101, method: 'unknown/request' });
    br.send({ jsonrpc: '2.0', id: 102, method: 'session/new', params: {} });
    await br.waitFor(() => br.received.some((m) => m.id === 101) && br.received.some((m) => m.id === 102));
    br.send({ jsonrpc: '2.0', id: 103, method: 'initialize', params: {} });
    await br.waitFor(() => br.received.some((m) => m.id === 103));

    const expectedInvalidCount = 11;
    const invalidFrames = br.received.slice(0, expectedInvalidCount);
    expect(invalidFrames.map((m) => ({ id: m.id, code: (m.error as { code: number }).code }))).toEqual([
      { id: null, code: -32600 },
      { id: null, code: -32600 },
      { id: null, code: -32600 },
      { id: null, code: -32600 },
      { id: null, code: -32600 },
      { id: null, code: -32600 },
      { id: null, code: -32600 },
      { id: 7, code: -32600 },
      { id: 8, code: -32600 },
      { id: 9, code: -32600 },
      { id: null, code: -32600 },
    ]);

    expect(br.received[expectedInvalidCount]).toMatchObject({ id: null, error: { code: -32700 } });

    const rest = br.received.slice(expectedInvalidCount + 1);
    expect(rest.find((m) => m.id === 101)).toMatchObject({ id: 101, error: { code: -32601 } });
    expect(rest.find((m) => m.id === 102)).toMatchObject({ id: 102, error: { code: -32603 } });
    expect(rest.find((m) => m.id === 103)).toMatchObject({ id: 103, result: { protocolVersion: '1.0' } });
    expect(rest).toHaveLength(3);
  });

  it('forwards slotId, permissionPolicy, harnessMode, maxTurns, and tieredTools to /v1/runs/stream when present and omits them when absent', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const { br } = await setupMockHub(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/runs/stream') {
        const body = await readJsonBody(req);
        capturedBodies.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': String(body.runId ?? 'run_fwd') });
        res.write(`event: run_done\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    br.send({
      jsonrpc: '2.0',
      id: 201,
      method: 'session/prompt',
      params: {
        sessionId: 'osmat_s_fwd',
        prompt: 'with execution fields',
        slotId: 'slot-worktree-7',
        permissionPolicy: 'plan',
        harnessMode: 'omo-guarded',
        maxTurns: 6,
        tieredTools: false,
      },
    });
    await br.waitFor(() => br.received.some((m) => m.id === 201));
    expect(br.received.find((m) => m.id === 201)).toMatchObject({ result: { stopReason: 'end_turn', sessionId: 'osmat_s_fwd' } });

    br.send({
      jsonrpc: '2.0',
      id: 202,
      method: 'session/prompt',
      params: {
        sessionId: 'osmat_s_fwd',
        prompt: 'without optional fields',
      },
    });
    await br.waitFor(() => br.received.some((m) => m.id === 202));
    expect(br.received.find((m) => m.id === 202)).toMatchObject({ result: { stopReason: 'end_turn', sessionId: 'osmat_s_fwd' } });

    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[0]).toMatchObject({
      sessionId: 's_fwd',
      prompt: 'with execution fields',
      slotId: 'slot-worktree-7',
      permissionPolicy: 'plan',
      harnessMode: 'omo-guarded',
      maxTurns: 6,
      tieredTools: false,
    });
    for (const key of ['slotId', 'permissionPolicy', 'harnessMode', 'maxTurns', 'tieredTools']) {
      expect(Object.hasOwn(capturedBodies[1]!, key)).toBe(false);
    }
  });
});

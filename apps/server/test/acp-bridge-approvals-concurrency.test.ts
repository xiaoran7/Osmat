import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { attachAcpStdioServer } from '../src/acp-session-helpers.js';
import { OsmatAcpServer, SERVER_VERSION, createOsmatServer } from '../src/index.js';
import { buildOsmatAcpBridgeScript, buildOsmatPluginManifest } from '../src/osmat-acp-plugin-bridge.js';

function makeTurnResult(
  req: WireTurnRequest,
  opts: {
    stopReason: 'end_turn' | 'tool_use';
    text?: string;
    toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  },
): WireTurnResult {
  const text = opts.text ?? '';
  if (text) req.onEvent?.({ type: 'text_delta', delta: text });
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: opts.stopReason,
    thinking: '',
    text,
    toolCalls: (opts.toolCalls ?? []).map((tc) => ({ ...tc, inputJson: JSON.stringify(tc.input) })),
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider || 'anthropic',
    ttftMs: 2,
    usage: { inputTokens: 60, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

interface BridgeClient {
  child: ChildProcessWithoutNullStreams;
  received: Array<Record<string, unknown>>;
  send: (obj: Record<string, unknown>) => void;
  waitFor: (pred: () => boolean, timeoutMs?: number) => Promise<void>;
  waitForExit: (timeoutMs?: number) => Promise<number | null>;
}

function spawnBridgeClient(scriptPath: string, hubUrl: string, dataDir: string): BridgeClient {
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
        const t = setTimeout(r, 30);
        waiters.push(() => { clearTimeout(t); r(); });
      });
    }
  };
  const send = (obj: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };
  const waitForExit = async (timeoutMs = 3000): Promise<number | null> => {
    if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
    return await new Promise<number | null>((resolveExit, rejectExit) => {
      const t = setTimeout(() => rejectExit(new Error('Timed out waiting for bridge exit')), timeoutMs);
      child.once('exit', (code) => { clearTimeout(t); resolveExit(code); });
    });
  };
  return { child, received, send, waitFor, waitForExit };
}

async function stopBridgeClient(br: BridgeClient): Promise<void> {
  if (br.child.exitCode !== null || br.child.signalCode !== null) return;
  if (!br.child.stdin.destroyed && !br.child.stdin.writableEnded) br.child.stdin.end();
  if (!br.child.killed) br.child.kill();
  await br.waitForExit(3000).catch(() => {});
}

describe('ACP bridge approval auto-denial, per-session concurrency & stdin EOF cleanup', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('auto-denies approval_needed under auto and strict policies without disabling guardrails', async () => {
    const manifest = buildOsmatPluginManifest(SERVER_VERSION) as { capabilities: { approvals: boolean } };
    expect(manifest.capabilities.approvals).toBe(false);

    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-appr-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-appr-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));
    await writeFile(join(wsDir, 'victim.txt'), 'keep me\n', 'utf8');

    const streamTurnOverride: WireStreamFn = async (req) => {
      const serialized = JSON.stringify(req.messages);
      if (serialized.includes('TEST_AUTO_DELETE')) {
        if (!serialized.includes('USER_DENIED_APPROVAL')) {
          return makeTurnResult(req, {
            stopReason: 'tool_use',
            toolCalls: [{ id: 'tc_del', name: 'delete_file', input: { path: 'victim.txt' } }],
          });
        }
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'Auto approval denied cleanly.' });
      }
      if (!serialized.includes('USER_DENIED_APPROVAL')) {
        return makeTurnResult(req, {
          stopReason: 'tool_use',
          toolCalls: [{ id: 'tc_wr', name: 'write_file', input: { path: 'strict.txt', content: 'blocked' } }],
        });
      }
      return makeTurnResult(req, { stopReason: 'end_turn', text: 'Strict approval denied cleanly.' });
    };

    const hub = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, streamTurnOverride });
    cleanups.push(() => hub.shutdown());
    const started = await hub.start(0, '127.0.0.1');
    hub.productStore.updateSettings({ defaultHarnessMode: 'auto' });

    const scriptPath = join(dataDir, 'bridge.mjs');
    const scriptText = buildOsmatAcpBridgeScript(SERVER_VERSION, dataDir);
    expect(scriptText).not.toContain('disableApprovals');
    await writeFile(scriptPath, scriptText, 'utf8');

    const br = spawnBridgeClient(scriptPath, started.url, dataDir);
    cleanups.push(() => stopBridgeClient(br));

    // 1) auto policy: delete_file triggers DELETE_FILE_APPROVAL -> auto-denied -> end_turn
    br.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir, _meta: { model: 'anthropic/claude-opus-4-6' } } });
    await br.waitFor(() => br.received.some((m) => m.id === 1));
    const sidAuto = (br.received.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;

    br.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId: sidAuto, prompt: 'TEST_AUTO_DELETE', _meta: { model: 'anthropic/claude-opus-4-6' } },
    });
    await br.waitFor(() => br.received.some((m) => m.id === 2));
    expect(br.received.find((m) => m.id === 2)).toMatchObject({ result: { stopReason: 'end_turn', sessionId: sidAuto } });
    expect(JSON.stringify(br.received)).toContain('USER_DENIED_APPROVAL');

    // 2) strict policy (omo-guarded): write_file triggers STRICT_MODE_APPROVAL -> auto-denied -> end_turn
    br.send({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: wsDir, _meta: { model: 'anthropic/claude-opus-4-6' } } });
    await br.waitFor(() => br.received.some((m) => m.id === 3));
    const sidStrict = (br.received.find((m) => m.id === 3)!.result as { sessionId: string }).sessionId;
    await fetch(`${started.url}/v1/sessions/${encodeURIComponent(sidStrict.replace(/^osmat_/, ''))}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ harnessMode: 'omo-guarded' }),
    });

    br.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId: sidStrict, prompt: 'TEST_STRICT_WRITE', _meta: { model: 'anthropic/claude-opus-4-6' } },
    });
    await br.waitFor(() => br.received.some((m) => m.id === 4));
    expect(br.received.find((m) => m.id === 4)?.result).toMatchObject({ stopReason: 'end_turn', sessionId: sidStrict });
    expect(hub.productStore.listActiveRuns()).toHaveLength(0);

    br.child.stdin.end();
    expect(await br.waitForExit()).toBe(0);
  });

  it('ignores benign 404/409 approval denial responses and aborts both active and pre-header runs on stdin EOF', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-acp-mock-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const approvalPosts: Array<{ id: string; body: Record<string, unknown> }> = [];
    const abortedRunIds: string[] = [];
    let releasePreHeader!: () => void;
    const preHeaderGate = new Promise<void>((r) => { releasePreHeader = r; });
    let markActiveStarted!: () => void;
    const activeStarted = new Promise<void>((r) => { markActiveStarted = r; });
    let markPreHeaderStarted!: () => void;
    const preHeaderStarted = new Promise<void>((r) => { markPreHeaderStarted = r; });
    let markActiveAborted!: () => void;
    const activeAborted = new Promise<void>((r) => { markActiveAborted = r; });
    const openStreams: Array<() => void> = [];

    const mockHub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = req.url ?? '/';
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

        if (req.method === 'POST' && url === '/v1/runs/stream') {
          const prompt = String(body.prompt ?? '');
          if (prompt === 'BENIGN_404_409') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run_benign_1' });
            res.write(`event: approval_needed\ndata: ${JSON.stringify({ approvalId: 'appr_404', toolName: 'exec_shell', code: 'HIGH_RISK_SHELL_APPROVAL' })}\n\n`);
            res.write(`event: approval_needed\ndata: ${JSON.stringify({ approvalId: 'appr_409', toolName: 'write_file', code: 'STRICT_MODE_APPROVAL' })}\n\n`);
            res.write('event: text_delta\ndata: {"delta":"done"}\n\n');
            res.write('event: run_done\ndata: {"ok":true}\n\n');
            res.end();
            return;
          }
          if (prompt === 'HOLD_ACTIVE') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run_eof_active' });
            res.write('event: text_delta\ndata: {"delta":"streaming..."}\n\n');
            markActiveStarted();
            openStreams.push(() => { if (!res.writableEnded) res.end(); });
            return;
          }
          if (prompt === 'HOLD_PREHEADER') {
            markPreHeaderStarted();
            void preHeaderGate.then(() => {
              res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run_eof_preheader' });
              res.write('event: text_delta\ndata: {"delta":"late"}\n\n');
              res.end();
            });
            return;
          }
        }
        const apprMatch = url.match(/^\/v1\/approvals\/([^/]+)$/);
        if (req.method === 'POST' && apprMatch) {
          const approvalId = decodeURIComponent(apprMatch[1]!);
          approvalPosts.push({ id: approvalId, body });
          res.writeHead(approvalId === 'appr_404' ? 404 : 409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'already_resolved' }));
          return;
        }
        const abortMatch = url.match(/^\/v1\/runs\/([^/]+)\/abort$/);
        if (req.method === 'POST' && abortMatch) {
          const runId = decodeURIComponent(abortMatch[1]!);
          abortedRunIds.push(runId);
          if (runId === 'run_eof_active') markActiveAborted();
          for (const endStream of openStreams) endStream();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => {
      mockHub.closeAllConnections?.();
      mockHub.close(() => r());
    }));
    const port = (mockHub.address() as AddressInfo).port;

    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');
    const br = spawnBridgeClient(scriptPath, `http://127.0.0.1:${port}`, tmpDir);
    cleanups.push(() => stopBridgeClient(br));

    br.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'sess_b1', prompt: 'BENIGN_404_409' } });
    await br.waitFor(() => br.received.some((m) => m.id === 1));
    expect(br.received.find((m) => m.id === 1)?.result).toMatchObject({ stopReason: 'end_turn' });
    expect(approvalPosts).toHaveLength(2);
    expect(approvalPosts[0]).toMatchObject({ id: 'appr_404', body: { approved: false, sessionId: 'sess_b1', runId: 'run_benign_1' } });
    expect(approvalPosts[1]).toMatchObject({ id: 'appr_409', body: { approved: false, sessionId: 'sess_b1', runId: 'run_benign_1' } });

    // Start one active run (headers sent) and one pre-header run on distinct sessions, then close stdin
    br.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess_eof_a', prompt: 'HOLD_ACTIVE' } });
    br.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'sess_eof_b', prompt: 'HOLD_PREHEADER' } });
    await Promise.all([activeStarted, preHeaderStarted]);

    br.child.stdin.end();
    await activeAborted;
    releasePreHeader();
    expect(await br.waitForExit()).toBe(0);
    expect(abortedRunIds).toContain('run_eof_active');
    expect(abortedRunIds).toContain('run_eof_preheader');
  });

  it('runs bridge agenthub/probe and second-session prompts concurrently while serializing same-session prompts', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-conc-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-conc-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    let releaseA1!: () => void;
    const a1Gate = new Promise<void>((r) => { releaseA1 = r; });
    let markA1Started!: () => void;
    const a1Started = new Promise<void>((r) => { markA1Started = r; });
    const executionOrder: string[] = [];

    const streamTurnOverride: WireStreamFn = async (req) => {
      const lastUser = ([...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '').trim();
      if (lastUser.startsWith('PROMPT_A1')) {
        executionOrder.push('A1_start');
        markA1Started();
        await a1Gate;
        executionOrder.push('A1_end');
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'A1 done' });
      }
      if (lastUser.startsWith('PROMPT_A2')) {
        executionOrder.push('A2_start');
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'A2 done' });
      }
      executionOrder.push('B1_start');
      return makeTurnResult(req, { stopReason: 'end_turn', text: 'B1 done' });
    };

    const hub = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, streamTurnOverride });
    cleanups.push(() => hub.shutdown());
    const started = await hub.start(0, '127.0.0.1');

    const scriptPath = join(dataDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, dataDir), 'utf8');
    const br = spawnBridgeClient(scriptPath, started.url, dataDir);
    cleanups.push(() => stopBridgeClient(br));
    cleanups.push(async () => { releaseA1(); });

    br.send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir, _meta: { model: 'anthropic/claude-opus-4-6' } } });
    br.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: wsDir, _meta: { model: 'anthropic/claude-opus-4-6' } } });
    await br.waitFor(() => br.received.some((m) => m.id === 1) && br.received.some((m) => m.id === 2));
    const sidA = (br.received.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
    const sidB = (br.received.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

    br.send({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: sidA, prompt: 'PROMPT_A1', _meta: { model: 'anthropic/claude-opus-4-6' } } });
    await a1Started;

    // Queue second prompt on A, plus concurrent probe and session B prompt
    br.send({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: sidA, prompt: 'PROMPT_A2', _meta: { model: 'anthropic/claude-opus-4-6' } } });
    br.send({ jsonrpc: '2.0', id: 12, method: 'agenthub/probe', params: {} });
    br.send({ jsonrpc: '2.0', id: 13, method: 'session/prompt', params: { sessionId: sidB, prompt: 'PROMPT_B1', _meta: { model: 'anthropic/claude-opus-4-6' } } });

    await br.waitFor(() => br.received.some((m) => m.id === 12));
    expect(br.received.find((m) => m.id === 12)).toMatchObject({ result: { available: true } });
    await br.waitFor(() => br.received.some((m) => m.id === 13));
    expect(br.received.find((m) => m.id === 13)).toMatchObject({ result: { stopReason: 'end_turn', sessionId: sidB } });
    // A2 must NOT have started yet while A1 is still blocked
    expect(executionOrder).toEqual(['A1_start', 'B1_start']);

    releaseA1();
    await br.waitFor(() => br.received.some((m) => m.id === 10) && br.received.some((m) => m.id === 11));
    expect(executionOrder).toEqual(['A1_start', 'B1_start', 'A1_end', 'A2_start']);

    br.child.stdin.end();
    expect(await br.waitForExit()).toBe(0);
  });

  it('standalone OsmatAcpServer stdio dispatches probes & other sessions concurrently and aborts all runs on stdin EOF', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-stdio-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    let markAStarted!: () => void;
    const aStarted = new Promise<void>((r) => { markAStarted = r; });
    let aSignalAborted = false;

    const acp = new OsmatAcpServer(undefined, {
      dataDir,
      streamTurn: async (req) => {
        const text = JSON.stringify(req.messages);
        if (text.includes('STDIO_FAST_B')) {
          return makeTurnResult(req, { stopReason: 'end_turn', text: 'B fast' });
        }
        if (text.includes('STDIO_SLOW_A')) {
          markAStarted();
          await new Promise<void>((resolveWait) => {
            req.signal?.addEventListener('abort', () => {
              aSignalAborted = true;
              resolveWait();
            }, { once: true });
          });
          return makeTurnResult(req, { stopReason: 'end_turn', text: 'aborted' });
        }
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'B fast' });
      },
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const received: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let outBuf = '';
    output.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      const lines = outBuf.split('\n');
      outBuf = lines.pop() ?? '';
      for (const ln of lines) {
        if (!ln.trim()) continue;
        received.push(JSON.parse(ln) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      }
    });
    const waitFor = async (pred: () => boolean): Promise<void> => {
      const deadline = Date.now() + 4000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for standalone ACP stdio response');
        await new Promise<void>((r) => {
          const t = setTimeout(r, 30);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
    };

    const rl = attachAcpStdioServer(acp, input, output);
    cleanups.push(async () => {
      rl.close();
      await new Promise<void>((r) => setImmediate(r));
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} })}\n`);
    await waitFor(() => received.some((m) => m.id === 1) && received.some((m) => m.id === 2));
    const sidA = (received.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
    const sidB = (received.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: sidA, prompt: 'STDIO_SLOW_A' } })}\n`);
    await aStarted;

    // Concurrent probe + session B prompt must complete immediately while A is active
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'agenthub/probe', params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'session/prompt', params: { sessionId: sidB, prompt: 'STDIO_FAST_B' } })}\n`);
    await waitFor(() => received.some((m) => m.id === 11) && received.some((m) => m.id === 12));
    expect(received.find((m) => m.id === 11)?.result).toMatchObject({ available: true });
    expect(received.find((m) => m.id === 12)?.result).toMatchObject({ stopReason: 'end_turn', sessionId: sidB });

    // Closing stdin must trigger abortAllActiveRuns() and cancel session A cleanly
    input.end();
    await waitFor(() => received.some((m) => m.id === 10));
    expect(aSignalAborted).toBe(true);
    expect(received.find((m) => m.id === 10)?.result).toMatchObject({ stopReason: 'cancelled', sessionId: sidA });
    expect(acp.getSession(sidA)?.cancelled).toBe(true);
  });

  it('deduplicates owned-run aborts across session/cancel, stdin EOF, and SIGTERM for active, pre-header, and queued runs', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-sigterm-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const abortCalls: string[] = [];
    const streamPromptsBySession = new Map<string, string[]>();
    let requestedRunIdB = '';
    let markAHeadersSent!: () => void;
    const aHeadersSent = new Promise<void>((r) => { markAHeadersSent = r; });
    let markBStreamArrived!: () => void;
    const bStreamArrived = new Promise<void>((r) => { markBStreamArrived = r; });
    let markCStreamArrived!: () => void;
    const cStreamArrived = new Promise<void>((r) => { markCStreamArrived = r; });
    let aClosed = false;
    let bClosed = false;
    const openResponses: Array<{ end: () => void }> = [];

    const mockServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && url.pathname === '/v1/runs/stream') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            sessionId?: string;
            prompt?: string;
            runId?: string;
          };
          const sid = body.sessionId ?? '';
          const list = streamPromptsBySession.get(sid) ?? [];
          list.push(body.prompt ?? '');
          streamPromptsBySession.set(sid, list);
          openResponses.push(res);

          if (sid === 'sess_sig_a') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-osmat-run-id': 'run_sig_a' });
            res.write('event: text_delta\ndata: {"delta":"working"}\n\n');
            req.on('close', () => { aClosed = true; });
            markAHeadersSent();
            return;
          }
          if (sid === 'sess_sig_b') {
            // Pre-header run: intentionally do not send response headers
            requestedRunIdB = body.runId ?? '';
            req.on('close', () => { bClosed = true; });
            markBStreamArrived();
            return;
          }
          if (sid === 'sess_eof_c') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-osmat-run-id': 'run_eof_c' });
            res.write('event: text_delta\ndata: {"delta":"c-working"}\n\n');
            markCStreamArrived();
            return;
          }
        }
        if (req.method === 'POST' && url.pathname.startsWith('/v1/runs/') && url.pathname.endsWith('/abort')) {
          const runId = decodeURIComponent(url.pathname.slice('/v1/runs/'.length, -'/abort'.length));
          abortCalls.push(runId);
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, runId }));
          }, 50);
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(async () => {
      for (const r of openResponses) {
        try { r.end(); } catch { /* ignore */ }
      }
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    });
    const addr = mockServer.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${addr.port}`;

    const scriptPath = join(dataDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, dataDir), 'utf8');

    // Scenario 1: overlapping stdin EOF + SIGTERM on POSIX; stdin EOF on Windows (where child.kill('SIGTERM') terminates without running JS signal handlers)
    const br1 = spawnBridgeClient(scriptPath, hubUrl, dataDir);
    cleanups.push(() => stopBridgeClient(br1));

    br1.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'osmat_sess_sig_a', prompt: 'A1' } });
    br1.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'osmat_sess_sig_a', prompt: 'A2_QUEUED' } });
    br1.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'osmat_sess_sig_b', prompt: 'B1_PREHEADER' } });
    await Promise.all([aHeadersSent, bStreamArrived]);
    expect(requestedRunIdB).toMatch(/^run_acp_/);

    const supportsPosixSignals = process.platform !== 'win32';
    const startedShutdownAt = Date.now();
    br1.child.stdin.end();
    if (supportsPosixSignals) {
      await new Promise((r) => setTimeout(r, 10));
      br1.child.kill('SIGTERM');
    }
    const exitCode1 = await br1.waitForExit(supportsPosixSignals ? 3000 : 5000);
    const shutdownElapsedMs = Date.now() - startedShutdownAt;

    if (supportsPosixSignals) {
      expect(exitCode1).toBe(143);
      expect(shutdownElapsedMs).toBeLessThan(1300);
    } else {
      expect(exitCode1).toBe(0);
    }
    expect(abortCalls.filter((id) => id === 'run_sig_a')).toHaveLength(1);
    expect(abortCalls.filter((id) => id === requestedRunIdB)).toHaveLength(1);
    expect(streamPromptsBySession.get('sess_sig_a')).toEqual(['A1']);
    expect(streamPromptsBySession.get('sess_sig_b')).toEqual(['B1_PREHEADER']);
    const closeDeadline = Date.now() + 1000;
    while ((!aClosed || !bClosed) && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(aClosed).toBe(true);
    expect(bClosed).toBe(true);

    // Scenario 2: session/cancel followed by stdin EOF must not send a second abort or resurrect queued C2
    const br2 = spawnBridgeClient(scriptPath, hubUrl, dataDir);
    cleanups.push(() => stopBridgeClient(br2));

    br2.send({ jsonrpc: '2.0', id: 20, method: 'session/prompt', params: { sessionId: 'osmat_sess_eof_c', prompt: 'C1' } });
    br2.send({ jsonrpc: '2.0', id: 21, method: 'session/prompt', params: { sessionId: 'osmat_sess_eof_c', prompt: 'C2_QUEUED' } });
    await cStreamArrived;
    await br2.waitFor(() => br2.received.some((m) => m.method === 'session/update'));

    br2.send({ jsonrpc: '2.0', id: 22, method: 'session/cancel', params: { sessionId: 'osmat_sess_eof_c' } });
    await new Promise((r) => setTimeout(r, 10));
    br2.child.stdin.end();
    const exitCode2 = await br2.waitForExit(3000);

    expect(exitCode2).toBe(0);
    expect(abortCalls.filter((id) => id === 'run_eof_c')).toHaveLength(1);
    expect(streamPromptsBySession.get('sess_eof_c')).toEqual(['C1']);
  }, 15000);

  it('returns JSON-RPC -32000 when a non-cancelled SSE stream ends before run_done', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-acp-premature-eof-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const mockHub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/v1/runs/stream') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': 'run_premature_eof_1' });
          res.write('event: text_delta\ndata: {"delta":"partial"}\n\n');
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => {
      mockHub.closeAllConnections?.();
      mockHub.close(() => r());
    }));
    const port = (mockHub.address() as AddressInfo).port;

    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');
    const br = spawnBridgeClient(scriptPath, `http://127.0.0.1:${port}`, tmpDir);
    cleanups.push(() => stopBridgeClient(br));

    br.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess_eof_missing_done', prompt: 'TRUNCATED' } });
    await br.waitFor(() => br.received.some((m) => m.id === 2));
    const resp = br.received.find((m) => m.id === 2);
    expect(resp?.result).toBeUndefined();
    expect(resp?.error).toMatchObject({ code: -32000, message: 'Osmat stream ended before run_done' });

    br.child.stdin.end();
    expect(await br.waitForExit()).toBe(0);
  });

  it('preserves original JSON-RPC request id with -32603 when handlePromptRequest throws', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-throw-id-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const acp = new OsmatAcpServer(undefined, {
      dataDir,
      streamTurn: async (req) => makeTurnResult(req, { stopReason: 'end_turn', text: 'ok' }),
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const received: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let outBuf = '';
    output.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      const lines = outBuf.split('\n');
      outBuf = lines.pop() ?? '';
      for (const ln of lines) {
        if (!ln.trim()) continue;
        received.push(JSON.parse(ln) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      }
    });
    const waitFor = async (pred: () => boolean): Promise<void> => {
      const deadline = Date.now() + 4000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for standalone ACP error response');
        await new Promise<void>((r) => {
          const t = setTimeout(r, 30);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
    };

    const rl = attachAcpStdioServer(acp, input, output);
    cleanups.push(async () => {
      rl.close();
      await new Promise<void>((r) => setImmediate(r));
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} })}\n`);
    await waitFor(() => received.some((m) => m.id === 1));
    const sid = (received.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;

    const session = acp.getSession(sid)!;
    session.context.refreshDiskSkills = () => {
      throw new Error('disk skills read boom');
    };

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'session/prompt', params: { sessionId: sid, prompt: 'TRIGGER_THROW' } })}\n`);
    await waitFor(() => received.some((m) => m.id === 42 || m.id === null));
    const errResp = received.find((m) => m.id === 42);
    expect(errResp).toBeDefined();
    expect(errResp?.error).toMatchObject({ code: -32603, message: 'disk skills read boom' });
    expect(received.some((m) => m.id === null)).toBe(false);
  });
});

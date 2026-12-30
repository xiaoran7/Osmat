/**
 * Regression tests for ACP Plugin Bridge external Hub run cancellation (`session/cancel`).
 * Verifies `GET /v1/runs/active?sessionId=...` lookup + `POST /v1/runs/:runId/abort` fan-out
 * when local `activeRuns` misses, `404` race tolerance, `-32000` error propagation on failure,
 * notification silence (`id === undefined`), and empty `sessionId` guard.
 * Author: Tanner
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';

interface BridgeHarness {
  child: ChildProcessWithoutNullStreams;
  received: Array<Record<string, unknown>>;
  send: (obj: Record<string, unknown>) => void;
  waitFor: (pred: () => boolean, timeoutMs?: number) => Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

function spawnBridge(hubUrl: string, dataDir: string): BridgeHarness {
  const scriptPath = join(dataDir, 'index.mjs');
  writeFileSync(scriptPath, buildOsmatAcpBridgeScript('2.11.7', dataDir), 'utf8');
  const child = spawn(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      OSMAT_HOME: '',
      OSMAT_DATA_DIR: dataDir,
      OSMAT_LOCAL_HUB_URL: hubUrl,
      OSMAT_LOCAL_HUB_TOKEN: 'test-token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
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
  const waitFor = async (pred: () => boolean, timeoutMs = 4500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for bridge RPC response');
      await new Promise<void>((r) => {
        const t = setTimeout(r, 25);
        waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  };
  const send = (obj: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };
  cleanups.push(() => {
    if (!child.killed) child.kill();
  });
  return { child, received, send, waitFor };
}

async function startMockHub(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { server, url: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
});

describe('ACP Bridge External Hub Cancel', () => {
  it('aborts active external Hub runs, treats 404 run_not_active as finished, and skips empty sessionId', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'osmat-ext-cancel-ok-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const activeQueries: string[] = [];
    const abortedRunIds: string[] = [];
    const { url } = await startMockHub((req, res) => {
      const reqUrl = req.url ?? '/';
      if (req.method === 'GET' && reqUrl.startsWith('/v1/runs/active')) {
        activeQueries.push(reqUrl);
        const sid = new URL(reqUrl, 'http://127.0.0.1').searchParams.get('sessionId');
        const runs =
          sid === 'sess_desktop_1'
            ? [
                { runId: 'run_ext_live', sessionId: 'sess_desktop_1', status: 'running' },
                { runId: 'run_ext_raced', sessionId: 'sess_desktop_1', status: 'running' },
              ]
            : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, runs, active: runs[0] ?? null }));
        return;
      }
      const abortMatch = req.method === 'POST' ? /^\/v1\/runs\/([^/]+)\/abort$/.exec(reqUrl) : null;
      if (abortMatch) {
        const rid = decodeURIComponent(abortMatch[1]!);
        abortedRunIds.push(rid);
        if (rid === 'run_ext_raced') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'run_not_active' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, runId: rid, aborted: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const br = spawnBridge(url, tmpDir);

    // 1) External session with two active runs (one returns 200, one races with 404)
    br.send({ jsonrpc: '2.0', id: 1, method: 'session/cancel', params: { sessionId: 'osmat_sess_desktop_1' } });
    await br.waitFor(() => br.received.some((m) => m.id === 1));
    expect(br.received.find((m) => m.id === 1)?.result).toEqual({
      cancelled: true,
      stopReason: 'cancelled',
      sessionId: 'osmat_sess_desktop_1',
    });
    expect(activeQueries).toEqual(['/v1/runs/active?sessionId=sess_desktop_1']);
    expect(abortedRunIds).toEqual(['run_ext_live', 'run_ext_raced']);

    // 2) Empty sessionId (or bare prefix) must NOT query unfiltered /v1/runs/active
    br.send({ jsonrpc: '2.0', id: 2, method: 'session/cancel', params: { sessionId: '' } });
    br.send({ jsonrpc: '2.0', id: 3, method: 'session/cancel', params: { sessionId: 'osmat_' } });
    await br.waitFor(() => br.received.some((m) => m.id === 3));
    expect(br.received.find((m) => m.id === 2)?.result).toMatchObject({ cancelled: true, stopReason: 'cancelled' });
    expect(br.received.find((m) => m.id === 3)?.result).toMatchObject({ cancelled: true, stopReason: 'cancelled' });
    expect(activeQueries).toHaveLength(1);
  });

  it('returns JSON-RPC -32000 on Hub lookup or non-404 abort failure and stays silent on notifications', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'osmat-ext-cancel-err-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    let mode: 'lookup_500' | 'abort_500' | 'ok' = 'lookup_500';
    let notificationAbortSeen = false;
    const { url } = await startMockHub((req, res) => {
      const reqUrl = req.url ?? '/';
      if (req.method === 'GET' && reqUrl.startsWith('/v1/runs/active')) {
        if (mode === 'lookup_500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, message: 'hub lookup boom' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, runs: [{ runId: 'run_ext_fail', sessionId: 'sess_err_1' }] }));
        return;
      }
      if (req.method === 'POST' && reqUrl === '/v1/runs/run_ext_fail/abort') {
        if (mode === 'abort_500') {
          notificationAbortSeen = true;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'abort_failed' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const br = spawnBridge(url, tmpDir);

    // 1) Lookup HTTP 500 -> JSON-RPC -32000
    br.send({ jsonrpc: '2.0', id: 10, method: 'session/cancel', params: { sessionId: 'osmat_sess_err_1' } });
    await br.waitFor(() => br.received.some((m) => m.id === 10));
    expect(br.received.find((m) => m.id === 10)).toMatchObject({
      id: 10,
      error: { code: -32000, message: 'hub lookup boom' },
    });

    // 2) Abort HTTP 500 -> JSON-RPC -32000
    mode = 'abort_500';
    br.send({ jsonrpc: '2.0', id: 11, method: 'session/cancel', params: { sessionId: 'osmat_sess_err_1' } });
    await br.waitFor(() => br.received.some((m) => m.id === 11));
    expect(br.received.find((m) => m.id === 11)).toMatchObject({
      id: 11,
      error: { code: -32000 },
    });
    expect(String((br.received.find((m) => m.id === 11)?.error as { message?: string })?.message)).toContain('HTTP 500');

    // 3) Notification (id === undefined) still attempts abort but writes no stdout frame
    notificationAbortSeen = false;
    const countBeforeNotif = br.received.length;
    br.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'osmat_sess_err_1' } });
    // Follow with a sentinel request to flush the event loop and prove no notification error frame was emitted
    br.send({ jsonrpc: '2.0', id: 12, method: 'initialize', params: {} });
    await br.waitFor(() => br.received.some((m) => m.id === 12) && notificationAbortSeen);
    const framesSinceNotif = br.received.slice(countBeforeNotif);
    expect(framesSinceNotif).toHaveLength(1);
    expect(framesSinceNotif[0]?.id).toBe(12);
  });
});

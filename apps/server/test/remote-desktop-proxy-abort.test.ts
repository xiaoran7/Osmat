/**
 * Regression tests for client-abort propagation on `/v3/remote/*` desktop POST proxy:
 * - Read-only `POST /v3/remote/runners/:id/desktop` actions (`capture`, `screen_info`, `list_windows`, `clipboard_get`)
 *   propagate client aborts to the upstream AgentHub Gateway promptly.
 * - Mutating `POST` calls (`input`, `focus_window`, `/queue`) finish upstream without mid-flight cancellation
 *   and do not write to closed responses.
 * - Normal capture and HTTP 429 responses preserve `x-osmat-no-compress: 1` and `Retry-After`.
 * Author: Tanner
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

interface UpstreamRecord {
  method: string;
  url: string;
  body: Record<string, unknown>;
  aborted: boolean;
  completed: boolean;
  durationMs: number;
  done: Promise<void>;
}

interface FakeGatewayOptions {
  delayMs?: number;
  statusByAction?: Record<string, { status: number; headers?: Record<string, string>; body: Record<string, unknown> }>;
}

function startSlowGateway(opts: FakeGatewayOptions = {}): Promise<{
  server: Server;
  port: number;
  records: UpstreamRecord[];
  close: () => Promise<void>;
}> {
  const delayMs = opts.delayMs ?? 1_200;
  const records: UpstreamRecord[] = [];
  return new Promise((resolveReady) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const method = (req.method ?? 'GET').toUpperCase();
        const url = req.url ?? '/';
        let body: Record<string, unknown> = {};
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          if (text.trim()) body = JSON.parse(text) as Record<string, unknown>;
        } catch {
          body = {};
        }

        if (method === 'POST' && url === '/v1/auth/login') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': ['agent_pulse_session=sess-tok-abort; Path=/; HttpOnly'],
          });
          res.end(JSON.stringify({ ok: true, user: { email: String(body.email ?? '') } }));
          return;
        }
        if (method === 'GET' && url === '/v3/remote/sessions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runners: [], sessions: [] }));
          return;
        }
        if (method === 'POST' && url === '/v1/device-bindings') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
          return;
        }

        const action = typeof body.action === 'string' ? body.action : '';
        const override = action ? opts.statusByAction?.[action] : undefined;
        if (override) {
          res.writeHead(override.status, { 'Content-Type': 'application/json', ...(override.headers ?? {}) });
          res.end(JSON.stringify(override.body));
          return;
        }

        const startedAt = performance.now();
        let resolveDone!: () => void;
        const done = new Promise<void>((r) => {
          resolveDone = r;
        });
        const rec: UpstreamRecord = {
          method,
          url,
          body,
          aborted: false,
          completed: false,
          durationMs: 0,
          done,
        };
        records.push(rec);

        const timer = setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          rec.completed = true;
          rec.durationMs = Math.round(performance.now() - startedAt);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, action: action || 'ok', hash: 'frame-1', data_b64: 'AAAA' }));
          resolveDone();
        }, delayMs);

        res.on('close', () => {
          if (!res.writableEnded) {
            clearTimeout(timer);
            rec.aborted = true;
            rec.durationMs = Math.round(performance.now() - startedAt);
            resolveDone();
          }
        });
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolveReady({
        server,
        port,
        records,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

describe('Remote desktop POST proxy client-abort propagation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function reserveUnusedPort(): Promise<number> {
    return new Promise((resolvePort, rejectPort) => {
      const probe = createNetServer();
      probe.once('error', rejectPort);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        probe.close((err) => (err ? rejectPort(err) : resolvePort(port)));
      });
    });
  }

  async function bootHubWithGateway(opts?: FakeGatewayOptions) {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-desktop-abort-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const gateway = await startSlowGateway(opts);
    cleanups.push(gateway.close);

    const unusedRunnerPort = await reserveUnusedPort();
    const isolatedRunnerDir = join(tempDir, 'runner');
    const prevRunnerDir = process.env.OSMAT_RUNNER_DIR;
    process.env.OSMAT_RUNNER_DIR = isolatedRunnerDir;
    let hub: ReturnType<typeof createOsmatServer>;
    try {
      hub = createOsmatServer({
        workspaceDir: tempDir,
        dataDir: join(tempDir, 'data'),
        agentHubHomeDir: join(tempDir, 'legacy-agenthub'),
        agentHubRunnerBin: join(tempDir, 'nonexistent-osmat-runner'),
        agentHubRunnerPort: unusedRunnerPort,
        autoStartRunner: false,
        skipAdbProbe: true,
      });
    } finally {
      if (prevRunnerDir === undefined) delete process.env.OSMAT_RUNNER_DIR;
      else process.env.OSMAT_RUNNER_DIR = prevRunnerDir;
    }
    const started = await hub.start(0, '127.0.0.1');
    cleanups.push(() => hub.shutdown());

    const loginResp = await fetch(`${started.url}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${gateway.port}`,
        email: 'tanner@example.test',
        password: 'demo-password',
      }),
    });
    expect(loginResp.status).toBe(200);

    return { base: started.url, gateway };
  }

  it.each(['capture', 'screen_info', 'list_windows', 'clipboard_get'] as const)(
    'aborts upstream gateway request promptly when client aborts read-only POST .../desktop (%s)',
    async (action) => {
      const { base, gateway } = await bootHubWithGateway({ delayMs: 1_500 });

      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 100);
      await expect(
        fetch(`${base}/v3/remote/runners/runner-win-01/desktop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
          signal: ac.signal,
        }),
      ).rejects.toThrow();
      clearTimeout(abortTimer);

      expect(gateway.records).toHaveLength(1);
      const rec = gateway.records[0]!;
      await rec.done;
      expect(rec.method).toBe('POST');
      expect(rec.url).toBe('/v3/remote/runners/runner-win-01/desktop');
      expect(rec.body.action).toBe(action);
      expect(rec.aborted).toBe(true);
      expect(rec.completed).toBe(false);
      expect(rec.durationMs).toBeLessThan(800);
    },
  );

  it('lets mutating POST desktop actions and /queue finish upstream without writing to closed responses', async () => {
    const { base, gateway } = await bootHubWithGateway({ delayMs: 250 });

    for (const reqCase of [
      { path: '/v3/remote/runners/runner-win-01/desktop', body: { action: 'input', kind: 'mouse_click', x: 10, y: 20 } },
      { path: '/v3/remote/runners/runner-win-01/desktop', body: { action: 'focus_window', hwnd: 12345 } },
      { path: '/v3/remote/sessions/runner-win-01/hub-1/queue', body: { text: 'hello' } },
    ]) {
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 80);
      await expect(
        fetch(`${base}${reqCase.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqCase.body),
          signal: ac.signal,
        }),
      ).rejects.toThrow();
      clearTimeout(abortTimer);
    }

    expect(gateway.records).toHaveLength(3);
    await Promise.all(gateway.records.map((r) => r.done));
    for (const rec of gateway.records) {
      expect(rec.aborted).toBe(false);
      expect(rec.completed).toBe(true);
    }

    // Server remains healthy after closed-response write guards
    const healthResp = await fetch(`${base}/v3/remote/sessions`);
    expect(healthResp.status).toBe(200);
  });

  it('preserves x-osmat-no-compress: 1 (no gzip/br compression) on normal capture and Retry-After on HTTP 429', async () => {
    const largeJpegB64 = 'A'.repeat(4_096);
    const { base } = await bootHubWithGateway({
      delayMs: 10,
      statusByAction: {
        capture: {
          status: 200,
          body: { ok: true, hash: 'h-ok', data_b64: largeJpegB64 },
        },
        screen_info: {
          status: 429,
          headers: { 'Retry-After': '12' },
          body: { error: 'rate_limited' },
        },
      },
    });

    const postRaw = (path: string, payload: Record<string, unknown>) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
        const url = new URL(`${base}${path}`);
        const raw = Buffer.from(JSON.stringify(payload), 'utf8');
        const req = httpRequest(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname + url.search,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(raw.length),
              'Accept-Encoding': 'gzip, br',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        req.end(raw);
      });

    const okResp = await postRaw('/v3/remote/runners/runner-win-01/desktop', { action: 'capture' });
    expect(okResp.status).toBe(200);
    // `x-osmat-no-compress: 1` is consumed by `sendOptimizedJson` to skip br/gzip compression even for >1 KiB payloads
    expect(okResp.headers['content-encoding']).toBeUndefined();
    const okJson = JSON.parse(okResp.body) as Record<string, unknown>;
    expect(okJson.ok).toBe(true);
    expect(okJson.hash).toBe('h-ok');
    expect(okJson.data_b64).toBe(largeJpegB64);

    const limitedResp = await postRaw('/v3/remote/runners/runner-win-01/desktop', { action: 'screen_info' });
    expect(limitedResp.status).toBe(429);
    expect(limitedResp.headers['content-encoding']).toBeUndefined();
    expect(limitedResp.headers['retry-after']).toBe('12');
  });
});

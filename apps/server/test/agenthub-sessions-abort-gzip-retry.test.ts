/**
 * Dual-endpoint regression tests for:
 * 1. `GET /v3/remote/sessions` local-fallback cloud timeout (`<= 2500ms`), zero retries (1x 503 amplification),
 *    client-abort propagation, and preserved HTTP 429 `Retry-After` header even when enriched to HTTP 200.
 * 2. `GET /v3/remote/runners/:id/hello` and generic coalesced `GET` client-abort propagation with waiter ref-counting
 *    (partial disconnect of one coalesced waiter keeps the shared upstream request alive for the remaining waiter).
 * 3. Public `AgentHubGatewayClient.proxyJson` 10/10 truncated gzip (`Z_BUF_ERROR`) recovery on idempotent `GET`
 *    and `duplicateWriteCount === 0` on non-idempotent `POST`.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { handleEmbeddedAgentHubRoute } from '../src/routes-agenthub-v3.js';

interface RecordedUpstream {
  method: string;
  url: string;
  aborted: boolean;
  completed: boolean;
  done: Promise<void>;
}

function listenServer(srv: Server): Promise<{ url: string; port: number }> {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') return reject(new Error('expected tcp address'));
      resolve({ url: `http://127.0.0.1:${addr.port}`, port: addr.port });
    });
  });
}

function closeServer(srv: Server): Promise<void> {
  return new Promise((resolve) => {
    srv.closeAllConnections?.();
    srv.close(() => resolve());
  });
}

function startAbortedHttpGet(url: string, abortAfterMs: number): Promise<void> {
  return new Promise((resolve) => {
    const req = httpRequest(url, { method: 'GET' });
    req.on('error', () => resolve());
    req.end();
    setTimeout(() => {
      req.destroy();
      resolve();
    }, abortAfterMs);
  });
}

describe('AgentHub sessions timeout, abort wiring, and gzip drop retries (dual-endpoint)', () => {
  const servers: Server[] = [];
  const hubs: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (hubs.length > 0) await hubs.pop()!.shutdown();
    while (servers.length > 0) await closeServer(servers.pop()!);
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('bounds local-fallback /sessions timeout <= 2500ms with 1x 503 amplification, preserves 429 Retry-After, and propagates aborts on /sessions & /hello', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-dual-sess-'));
    tempDirs.push(root);
    const runnerDir = join(root, 'data', 'runner');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify({ device_id: 'desk-local-1' }));

    // Local mock osmat-runner HTTP server so `localDirect` uses real loopback HTTP
    const localRunnerSrv = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ host_generation: 'gen-local-1', device_id: 'desk-local-1' }));
        return;
      }
      if (pathname === '/api/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sessions: [{ hub_session_id: 'local-s1', provider_session_id: 'nat-1', workspace_path: 'ws' }],
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
    servers.push(localRunnerSrv);
    const localRunner = await listenServer(localRunnerSrv);

    // Endpoint A: configurable mode (503, 429, hang-for-timeout, slow-for-abort)
    let epAMode: '503' | '429' | 'hang' | 'slow' = '503';
    let epA503Hits = 0;
    const epARecords: RecordedUpstream[] = [];
    const endpointA = createServer((req, res) => {
      const url = req.url ?? '/';
      if (epAMode === '503') {
        epA503Hits += 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'service_unavailable' }));
        return;
      }
      if (epAMode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '45' });
        res.end(JSON.stringify({ ok: false, error: 'rate_limited', message: 'Quota exceeded' }));
        return;
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => { resolveDone = r; });
      const rec: RecordedUpstream = {
        method: req.method ?? 'GET',
        url,
        aborted: false,
        completed: false,
        done,
      };
      epARecords.push(rec);
      const delayMs = epAMode === 'hang' ? 10_000 : 2_000;
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        rec.completed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, runners: [], sessions: [] }));
        resolveDone();
      }, delayMs);
      timer.unref?.();
      res.on('close', () => {
        if (!res.writableEnded) {
          clearTimeout(timer);
          rec.aborted = true;
          resolveDone();
        }
      });
    });
    servers.push(endpointA);
    const epA = await listenServer(endpointA);

    writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({
      device_id: 'desk-local-1',
      registered: true,
      gateway: epA.url,
    }));

    const hub = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      agentHubRunnerPort: localRunner.port,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    hubs.push(hub);
    hub.productStore.updateSettings({ agentHubBaseUrl: epA.url, agentHubToken: 'tok-a', agentHubCookie: '' });
    const osmatBase = (await hub.start(0, '127.0.0.1')).url;

    // 1. 1x 503 amplification on GET /v3/remote/sessions with localDirect
    epAMode = '503';
    epA503Hits = 0;
    const res503 = await fetch(`${osmatBase}/v3/remote/sessions`);
    expect(res503.status).toBe(200);
    expect(epA503Hits).toBe(1);
    const body503 = await res503.json();
    expect(body503).toMatchObject({ ok: true, local_direct: true, gateway_unavailable: true, gateway_status: 503 });

    // 2. Preserved 429 Retry-After header even when localDirect enriches response to HTTP 200
    epAMode = '429';
    const res429 = await fetch(`${osmatBase}/v3/remote/sessions`);
    expect(res429.status).toBe(200);
    expect(res429.headers.get('retry-after')).toBe('45');
    const body429 = await res429.json();
    expect(body429).toMatchObject({ ok: true, local_direct: true, gateway_status: 429, gateway_retry_after_ms: 45_000 });

    // 3. Client-disconnect abort propagation on localDirect /sessions and /hello
    epAMode = 'slow';
    epARecords.length = 0;
    await startAbortedHttpGet(`${osmatBase}/v3/remote/sessions`, 60);
    expect(epARecords.length).toBe(1);
    await epARecords[0]!.done;
    expect(epARecords[0]!.aborted).toBe(true);
    expect(epARecords[0]!.completed).toBe(false);

    epARecords.length = 0;
    await startAbortedHttpGet(`${osmatBase}/v3/remote/runners/remote-r1/hello`, 60);
    expect(epARecords.length).toBe(1);
    await epARecords[0]!.done;
    expect(epARecords[0]!.aborted).toBe(true);
    expect(epARecords[0]!.completed).toBe(false);

    // 4. Local-fallback cloud timeout upper bound <= 2500ms (+ scheduling slack) on hanging cloud
    epAMode = 'hang';
    const t0 = performance.now();
    const resHang = await fetch(`${osmatBase}/v3/remote/sessions`);
    const elapsedMs = performance.now() - t0;
    expect(resHang.status).toBe(200);
    expect(elapsedMs).toBeLessThan(3_800);
    const bodyHang = await resHang.json();
    expect(bodyHang).toMatchObject({ ok: true, local_direct: true, gateway_unavailable: true });
  });

  it('coalesces concurrent local-fallback GET /sessions by policy and keeps per-waiter cancellation independent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-local-sf-'));
    tempDirs.push(root);
    const runnerDir = join(root, 'data', 'runner');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify({ device_id: 'desk-local-sf' }));

    const localRunnerSrv = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ host_generation: 'gen-sf-1', device_id: 'desk-local-sf' }));
        return;
      }
      if (pathname === '/api/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sessions: [{ hub_session_id: 'local-sf-1', provider_session_id: 'nat-sf-1', workspace_path: 'ws' }],
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
    servers.push(localRunnerSrv);
    const localRunner = await listenServer(localRunnerSrv);

    const records: RecordedUpstream[] = [];
    const endpointA = createServer((req, res) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => { resolveDone = r; });
      const rec: RecordedUpstream = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        aborted: false,
        completed: false,
        done,
      };
      records.push(rec);
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        rec.completed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, runners: [{ runner_id: 'cloud-sf-1' }], sessions: [] }));
        resolveDone();
      }, 250);
      timer.unref?.();
      res.on('close', () => {
        if (!res.writableEnded) {
          clearTimeout(timer);
          rec.aborted = true;
          resolveDone();
        }
      });
    });
    servers.push(endpointA);
    const epA = await listenServer(endpointA);

    writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({
      device_id: 'desk-local-sf',
      registered: true,
      gateway: epA.url,
    }));

    const hub = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      agentHubRunnerPort: localRunner.port,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    hubs.push(hub);
    hub.productStore.updateSettings({ agentHubBaseUrl: epA.url, agentHubToken: 'tok-sf', agentHubCookie: '' });
    const osmatBase = (await hub.start(0, '127.0.0.1')).url;

    // 1. Two concurrent local-fallback GET /v3/remote/sessions coalesce into 1 upstream request
    const [r1, r2] = await Promise.all([
      fetch(`${osmatBase}/v3/remote/sessions`),
      fetch(`${osmatBase}/v3/remote/sessions`),
    ]);
    expect(records.length).toBe(1);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(await r1.json()).toMatchObject({ ok: true, local_direct: true });
    expect(await r2.json()).toMatchObject({ ok: true, local_direct: true });

    // 2. Partial disconnect: caller 1 aborts, caller 2 still completes on the single shared upstream request
    records.length = 0;
    const abortedCaller = startAbortedHttpGet(`${osmatBase}/v3/remote/sessions`, 50);
    const survivingCaller = fetch(`${osmatBase}/v3/remote/sessions`);
    const [, survivingRes] = await Promise.all([abortedCaller, survivingCaller]);
    expect(records.length).toBe(1);
    await records[0]!.done;
    expect(records[0]!.aborted).toBe(false);
    expect(records[0]!.completed).toBe(true);
    expect(survivingRes.status).toBe(200);
    expect(await survivingRes.json()).toMatchObject({ ok: true, local_direct: true });

    // 3. Policy grouping: identical custom timeout/retry coalesce, distinct policies run separately
    records.length = 0;
    const client = new AgentHubGatewayClient(hub.productStore);
    const [sameA, sameB, diffPolicy] = await Promise.all([
      client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 }),
      client.proxyJson('GET', '/v3/remote/sessions', undefined, { timeoutMs: 2_500, maxRetries: 0 }),
      client.proxyJson('GET', '/v3/remote/sessions'),
    ]);
    expect(records.length).toBe(2);
    expect(sameA.status).toBe(200);
    expect(sameB.status).toBe(200);
    expect(diffPolicy.status).toBe(200);
  });

  it('propagates client abort on generic coalesced GET routes while preserving waiter ref-counting for concurrent callers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-coalesce-abort-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'data'), { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });

    const records: RecordedUpstream[] = [];
    const endpointA = createServer((req, res) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => { resolveDone = r; });
      const rec: RecordedUpstream = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        aborted: false,
        completed: false,
        done,
      };
      records.push(rec);
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        rec.completed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, runners: [{ runner_id: 'r-shared' }], sessions: [] }));
        resolveDone();
      }, 300);
      timer.unref?.();
      res.on('close', () => {
        if (!res.writableEnded) {
          clearTimeout(timer);
          rec.aborted = true;
          resolveDone();
        }
      });
    });
    servers.push(endpointA);
    const epA = await listenServer(endpointA);

    const hub = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    hubs.push(hub);
    hub.productStore.updateSettings({ agentHubBaseUrl: epA.url, agentHubToken: 'tok-c', agentHubCookie: '' });

    // Mount handleEmbeddedAgentHubRoute WITHOUT localRunnerDirect to exercise the generic GET branch
    const client = new AgentHubGatewayClient(hub.productStore);
    const proxySrv = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, {
        workspaceBrowser: hub.workspace,
        agentHubClient: client,
        runnerSidecar: hub.runnerSidecar,
        productStore: hub.productStore,
      });
    });
    servers.push(proxySrv);
    const proxy = await listenServer(proxySrv);

    // 1. Single caller disconnects on /v3/remote/sessions -> upstream aborts
    await startAbortedHttpGet(`${proxy.url}/v3/remote/sessions`, 50);
    expect(records.length).toBe(1);
    await records[0]!.done;
    expect(records[0]!.aborted).toBe(true);

    // 2. Single caller disconnects on /v3/remote/runners/r-shared/hello -> upstream aborts
    records.length = 0;
    await startAbortedHttpGet(`${proxy.url}/v3/remote/runners/r-shared/hello`, 50);
    expect(records.length).toBe(1);
    await records[0]!.done;
    expect(records[0]!.aborted).toBe(true);

    // 3. Two coalesced callers on /v3/remote/sessions: caller 1 aborts, caller 2 still completes HTTP 200
    records.length = 0;
    const caller1 = startAbortedHttpGet(`${proxy.url}/v3/remote/sessions`, 50);
    const caller2 = fetch(`${proxy.url}/v3/remote/sessions`);
    const [, res2] = await Promise.all([caller1, caller2]);
    expect(records.length).toBe(1);
    await records[0]!.done;
    expect(records[0]!.aborted).toBe(false);
    expect(records[0]!.completed).toBe(true);
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({ ok: true, runners: [{ runner_id: 'r-shared' }] });
  });

  it('recovers 10/10 GET requests from truncated gzip (Z_BUF_ERROR) and never duplicates POST writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-gzip-retry-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'data'), { recursive: true });
    mkdirSync(join(root, 'ws'), { recursive: true });

    // Endpoint B: truncates gzip on first attempt per GET key, succeeds on retry; truncates POST and counts writes
    const getAttemptByKey = new Map<string, number>();
    let postWriteCount = 0;
    const endpointB = createServer((req, res) => {
      const url = req.url ?? '/';
      if (req.method === 'POST') {
        postWriteCount += 1;
        const payload = gzipSync(Buffer.from(JSON.stringify({ ok: true, accepted: true })));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.write(payload.subarray(0, Math.max(4, Math.floor(payload.length / 2))));
        res.socket?.destroy();
        return;
      }
      const attempt = (getAttemptByKey.get(url) ?? 0) + 1;
      getAttemptByKey.set(url, attempt);
      const payload = gzipSync(Buffer.from(JSON.stringify({ ok: true, key: url, attempt, events: [1, 2, 3] })));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      if (attempt === 1) {
        res.write(payload.subarray(0, Math.max(4, Math.floor(payload.length / 2))));
        res.socket?.destroy();
        return;
      }
      res.end(payload);
    });
    servers.push(endpointB);
    const epB = await listenServer(endpointB);

    const hub = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    hubs.push(hub);
    hub.productStore.updateSettings({ agentHubBaseUrl: epB.url, agentHubToken: 'tok-b', agentHubCookie: '' });

    const client = new AgentHubGatewayClient(hub.productStore);
    const latenciesMs: number[] = [];
    let succeeded = 0;

    for (let i = 0; i < 10; i += 1) {
      const t0 = performance.now();
      const res = await client.proxyJson('GET', `/v3/remote/events?runner=r-b&seq=${i}`, undefined, {
        retryBaseDelayMs: 10,
      });
      latenciesMs.push(performance.now() - t0);
      if (res.ok && res.status === 200 && res.body.attempt === 2) succeeded += 1;
    }

    latenciesMs.sort((a, b) => a - b);
    const p95Ms = latenciesMs[Math.min(latenciesMs.length - 1, Math.floor(latenciesMs.length * 0.95))]!;
    expect(succeeded).toBe(10);
    expect(p95Ms).toBeLessThan(1_000);

    // POST must NEVER retry on truncated gzip/socket drop (duplicateWriteCount === 0)
    const postRes = await client.proxyJson(
      'POST',
      '/v3/remote/runners/remote-b/commands',
      { client_cmd_id: 'cmd-no-dup-1', command: { action: 'ping' } },
      { retryBaseDelayMs: 10 },
    );
    expect(postRes.ok).toBe(false);
    expect(postRes.status).toBe(502);
    expect(postWriteCount).toBe(1);
    const duplicateWriteCount = Math.max(0, postWriteCount - 1);
    expect(duplicateWriteCount).toBe(0);
  });
});

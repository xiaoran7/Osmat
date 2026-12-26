import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

const gateway = 'https://gateway.example.org';
const tailnet = 'https://station.example.ts.net:3443';
const settings = {
  agentHubBaseUrl: gateway,
  agentHubToken: 'fixture',
  agentHubCookie: '',
  agentHubCfClientId: 'public-only',
  agentHubCfClientSecret: 'test',
};

const listen = (srv: Server) => new Promise<string>(resolve => {
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
    resolve(`http://127.0.0.1:${addr.port}`);
  });
});

const closeServer = (srv: Server) => new Promise<void>(resolve => {
  srv.closeAllConnections?.();
  srv.close(() => resolve());
});

const makeRouteFetch = (tailnetLocal: string, publicLocal: string): typeof fetch => (input, init) => {
  const url = new URL(String(input));
  const target = url.origin === tailnet ? tailnetLocal : publicLocal;
  return fetch(`${target}${url.pathname}${url.search}`, init);
};

const sendJson = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function withTwoGateways(
  tailnetHandler: (req: IncomingMessage, res: ServerResponse, hold: () => void) => void,
  publicHandler: RequestListener,
  run: (ctx: {
    routeFetch: typeof fetch;
    makeClient: (store: OsmatServerHandle['productStore']) => AgentHubGatewayClient;
  }) => Promise<void>,
): Promise<void> {
  const pendingRes = new Set<ServerResponse>();
  const tailnetServer = createServer((req, res) => tailnetHandler(req, res, () => {
    pendingRes.add(res);
    req.on('close', () => { pendingRes.delete(res); });
  }));
  const publicServer = createServer(publicHandler);
  const [tailnetLocal, publicLocal] = await Promise.all([listen(tailnetServer), listen(publicServer)]);
  const routeFetch = makeRouteFetch(tailnetLocal, publicLocal);
  try {
    await run({
      routeFetch,
      makeClient: (store) => new AgentHubGatewayClient(store, routeFetch, () => [tailnet]),
    });
  } finally {
    for (const res of pendingRes) res.destroy();
    await Promise.all([closeServer(tailnetServer), closeServer(publicServer)]);
  }
}

describe('AgentHub Tailnet SSE failover and cold single-flight probing', () => {
  let server: OsmatServerHandle | undefined;
  let root: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function start(fetchImpl: typeof fetch) {
    root = mkdtempSync(join(tmpdir(), 'osmat-tailnet-sse-'));
    const runner = join(root, 'data', 'runner');
    mkdirSync(runner, { recursive: true });
    mkdirSync(join(root, 'ws'));
    const deskIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(runner, 'identity.json'), JSON.stringify(deskIdentity));
    writeFileSync(join(runner, 'binding.json'), JSON.stringify({
      device_id: deskIdentity.device_id,
      registered: true,
      gateway,
      preferred_gateways: [
        'http://unsafe.ts.net', 'https://other.example.org', tailnet + '?bad', tailnet + '#bad', tailnet,
      ],
    }));
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl,
    });
    server.productStore.updateSettings(settings);
    server.runnerSidecar.syncGatewayHint(gateway, server.productStore.getPublicSettings().agentHubAuthFingerprint);
    return (await server.start(0)).url + '/v3/remote';
  }

  it('fails over Tailnet SSE on post-header stall or empty EOF, cools down, and recovers after cooldown', async () => {
    let tailnetMode: 'stall' | 'eof' | 'ok' = 'stall';
    let tailnetHits = 0;
    let publicHits = 0;
    const seenHeaders: Array<{ origin: string; lastEventId: string | undefined; hasCf: boolean }> = [];

    await withTwoGateways(
      (req, res, hold) => {
        tailnetHits += 1;
        seenHeaders.push({
          origin: 'tailnet',
          lastEventId: typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined,
          hasCf: Boolean(req.headers['cf-access-client-id'] || req.headers['cf-access-client-secret']),
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-agenthub-replay-epoch': 'tailnet-epoch' });
        res.flushHeaders();
        if (tailnetMode === 'stall') return hold();
        if (tailnetMode === 'eof') { res.end(); return; }
        res.end('id: 99\ndata: {"origin":"tailnet"}\n\n');
      },
      (req, res) => {
        publicHits += 1;
        seenHeaders.push({
          origin: 'public',
          lastEventId: typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined,
          hasCf: Boolean(req.headers['cf-access-client-id'] && req.headers['cf-access-client-secret']),
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-agenthub-replay-epoch': 'public-epoch' });
        res.end('id: 51\ndata: {"origin":"public"}\n\n');
      },
      async ({ routeFetch }) => {
        const base = await start(routeFetch);
        const t0 = Date.now();
        const first = await fetch(base + '/stream?after=50', { headers: { 'Last-Event-ID': '50' } });
        expect(first.status).toBe(200);
        expect(first.headers.get('x-agenthub-replay-epoch')).toBe('public-epoch');
        expect(await first.text()).toContain('"origin":"public"');
        expect(Date.now() - t0).toBeLessThan(3_800);
        expect([tailnetHits, publicHits]).toEqual([1, 1]);
        expect(seenHeaders[0]).toEqual({ origin: 'tailnet', lastEventId: '50', hasCf: false });
        expect(seenHeaders[1]).toEqual({ origin: 'public', lastEventId: '50', hasCf: true });

        const second = await fetch(base + '/stream?after=51', { headers: { 'Last-Event-ID': '51' } });
        expect(await second.text()).toContain('"origin":"public"');
        expect([tailnetHits, publicHits]).toEqual([1, 2]);

        tailnetMode = 'eof';
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
        const third = await fetch(base + '/stream?after=52', { headers: { 'Last-Event-ID': '52' } });
        expect(await third.text()).toContain('"origin":"public"');
        expect([tailnetHits, publicHits]).toEqual([2, 3]);

        tailnetMode = 'ok';
        nowSpy.mockReturnValue(Date.now() + 122_000);
        const fourth = await fetch(base + '/stream?after=98', { headers: { 'Last-Event-ID': '98' } });
        expect(fourth.headers.get('x-agenthub-replay-epoch')).toBe('tailnet-epoch');
        expect(await fourth.text()).toContain('"origin":"tailnet"');
        expect([tailnetHits, publicHits]).toEqual([3, 3]);
      },
    );
  });

  it('cools down Tailnet on SSE mid-stream drop without penalizing client-initiated disconnects', async () => {
    let tailnetMode: 'drop' | 'hold' | 'ok' = 'drop';
    let tailnetHits = 0;
    let publicHits = 0;
    const tailnetConnections: Array<string | undefined> = [];

    await withTwoGateways(
      (req, res, hold) => {
        tailnetHits += 1;
        tailnetConnections.push(typeof req.headers.connection === 'string' ? req.headers.connection.toLowerCase() : undefined);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Transfer-Encoding': 'chunked' });
        res.write('id: 1\ndata: {"origin":"tailnet"}\n\n');
        if (tailnetMode === 'drop') { setTimeout(() => { res.socket?.destroy(); }, 15); return; }
        if (tailnetMode === 'hold') return hold();
        res.end('id: 2\ndata: {"origin":"tailnet-ok"}\n\n');
      },
      (_req, res) => {
        publicHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('id: 2\ndata: {"origin":"public"}\n\n');
      },
      async ({ routeFetch }) => {
        const base = await start(routeFetch);
        const dropped = await fetch(base + '/stream');
        expect(dropped.status).toBe(200);
        expect(await dropped.text()).toContain('"origin":"tailnet"');
        expect([tailnetHits, publicHits]).toEqual([1, 0]);
        expect(tailnetConnections).toHaveLength(1);
        expect(tailnetConnections[0]).not.toBe('close');

        for (let i = 0; i < 2; i += 1) {
          const reconnect = await fetch(base + '/stream');
          expect(reconnect.status).toBe(200);
          expect(await reconnect.text()).toContain('"origin":"public"');
        }
        expect([tailnetHits, publicHits]).toEqual([1, 2]);

        tailnetMode = 'hold';
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
        const ac = new AbortController();
        const held = await fetch(base + '/stream', { signal: ac.signal });
        const reader = held.body!.getReader();
        const firstChunk = await reader.read();
        expect(new TextDecoder().decode(firstChunk.value)).toContain('"origin":"tailnet"');
        ac.abort();
        await reader.cancel().catch(() => undefined);

        tailnetMode = 'ok';
        const afterAbort = await fetch(base + '/stream');
        expect(await afterAbort.text()).toContain('"origin":"tailnet-ok"');
        expect([tailnetHits, publicHits]).toEqual([3, 2]);
        expect(tailnetConnections).toHaveLength(3);
        for (const conn of tailnetConnections) {
          expect(conn).not.toBe('close');
        }
      },
    );
  });

  it('limits cold concurrent Tailnet GET probes to one in-flight request while routing peers to public', async () => {
    await start(async () => new Response(null, { status: 404 }));
    let tailnetMode: 'hang' | 'ok' = 'hang';
    let tailnetHits = 0;
    let tailnetPostHits = 0;
    let publicHits = 0;
    let publicPostHits = 0;

    await withTwoGateways(
      (req, res, hold) => {
        tailnetHits += 1;
        if (req.method === 'POST') tailnetPostHits += 1;
        if (tailnetMode === 'hang') return hold();
        sendJson(res, { origin: 'tailnet', method: req.method });
      },
      (req, res) => {
        publicHits += 1;
        if (req.method === 'POST') publicPostHits += 1;
        sendJson(res, { origin: 'public', method: req.method });
      },
      async ({ makeClient }) => {
        const client = makeClient(server!.productStore);
        const probeAc = new AbortController();
        const coldProbe = client.proxyJson('GET', '/v3/remote/sessions/desk/probe', undefined, {
          maxRetries: 0, signal: probeAc.signal,
        });
        await vi.waitFor(() => expect(tailnetHits).toBe(1));

        const peers = await Promise.all([
          ...Array.from({ length: 5 }, (_, i) =>
            client.proxyJson('GET', `/v3/remote/sessions/desk/peer-${i}`, undefined, { maxRetries: 0 })),
          client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'cold-peer' }),
        ]);
        for (const res of peers) {
          expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'public' } });
        }
        expect([tailnetHits, tailnetPostHits, publicHits, publicPostHits]).toEqual([1, 0, 6, 1]);

        probeAc.abort();
        expect((await coldProbe).status).toBe(499);

        tailnetMode = 'ok';
        const verified = await client.proxyJson('GET', '/v3/remote/sessions/desk/verify', undefined, { maxRetries: 0 });
        expect(verified).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
        const concurrentAfterVerify = await Promise.all([
          client.proxyJson('GET', '/v3/remote/sessions/desk/fast-1', undefined, { maxRetries: 0 }),
          client.proxyJson('GET', '/v3/remote/sessions/desk/fast-2', undefined, { maxRetries: 0 }),
          client.proxyJson('POST', '/v3/remote/runners/desk/commands', { op: 'verified-write' }),
        ]);
        for (const res of concurrentAfterVerify) {
          expect(res).toMatchObject({ ok: true, status: 200, body: { origin: 'tailnet' } });
        }
        expect([tailnetHits, tailnetPostHits, publicPostHits]).toEqual([5, 1, 1]);
      },
    );
  });
});

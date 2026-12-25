import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

describe('desktop video stream proxy', () => {
  let osmat: OsmatServerHandle | undefined;
  let gateway: Server | undefined;
  let root = '';

  afterEach(async () => {
    await osmat?.shutdown();
    gateway?.closeAllConnections();
    gateway?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function start(onRequest: RequestListener): Promise<string> {
    gateway = createServer(onRequest);
    await new Promise<void>((resolve) => gateway!.listen(0, '127.0.0.1', resolve));
    root = mkdtempSync(join(tmpdir(), 'osmat-desktop-stream-'));
    mkdirSync(join(root, 'ws'));
    osmat = createOsmatServer({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true, autoStartRunner: false,
    });
    osmat.productStore.updateSettings({
      agentHubBaseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
      agentHubToken: 'fixture',
    });
    return `${(await osmat.start(0)).url}/v3/remote/runners/desk/desktop/stream`;
  }

  it('relays bytes as they arrive and closes upstream when the viewer leaves', async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    let push!: (bytes: Buffer) => void;
    let seen: unknown[] = [];
    const url = await start((req, res) => {
      seen = [req.method, req.url, req.headers.authorization, req.headers.accept];
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.on('close', upstreamClosed);
      push = (bytes) => { res.write(bytes); };
      push(Buffer.from([0, 255, 128, 1]));
    });
    const abort = new AbortController();
    const res = await fetch(`${url}?fps=60&osmat_token=secret`, { signal: abort.signal });
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(seen).toEqual([
      'GET', '/v3/remote/runners/desk/desktop/stream?fps=60', 'Bearer fixture', 'application/octet-stream',
    ]);
    const reader = res.body!.getReader();
    expect([...(await reader.read()).value!]).toEqual([0, 255, 128, 1]);
    push(Buffer.from([9, 8]));
    expect([...(await reader.read()).value!]).toEqual([9, 8]);
    abort.abort();
    await closed;
  });

  it('refuses an untrusted browser origin before contacting the gateway', async () => {
    let opened = 0;
    const url = await start((_req, res) => {
      opened += 1;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end();
    });
    // `fetch` drops Sec-Fetch-Site and Origin overrides, so the request is sent by hand.
    const open = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        request(url, { headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject).end();
      });
    expect(await open({ Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
    expect(await open({ Origin: 'null' })).toBe(403);
    expect(await open({ 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
    expect(await open({ 'Sec-Fetch-Site': 'same-site' })).toBe(403);
    expect(opened).toBe(0);
    expect(await open({ Origin: 'http://tauri.localhost', 'Sec-Fetch-Site': 'cross-site' })).toBe(200);
    expect(await open({ Origin: new URL(url).origin })).toBe(200);
    expect(await open({ 'Sec-Fetch-Site': 'same-origin' })).toBe(200);
    expect(opened).toBe(3);
  });

  it('keeps the gateway error code so the client can choose the JPEG path', async () => {
    const url = await start((_req, res) => {
      res.writeHead(501, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'desktop_stream_unsupported' }));
    });
    const res = await fetch(url);
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: string }).error).toBe('desktop_stream_unsupported');
  });

  it('refuses a success response that is not video', async () => {
    const url = await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html></html>');
    });
    const res = await fetch(url);
    expect(res.status).toBe(501);
  });
});

/**
 * Security regression tests for Dovet HTTP/SSE route redaction and live agent tool checks (`dovet-agent-tools-security.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDovetAgentToolsRuntime } from '../src/dovet-agent-tools.js';
import { DovetPluginStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

describe('@osmat/server Dovet route redaction & live agent tool checks', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('re-reads live store state on every execute() call and rejects disabled/unconfigured states with zero fetches', async () => {
    const wsDir = makeDir('osmat-dovet-tools-sec-ws-');
    const store = new DovetPluginStore({ localConfigPaths: [] });
    const initialAuth = 'dovet-initial-secret-1111';
    const rotatedAuth = 'dovet-rotated-secret-2222';
    store.updateConfig({
      enabled: true,
      serverUrl: 'https://relay.example.com',
      authCode: initialAuth,
      enableAgentTools: true,
    });

    const seenAuthHeaders: Array<string | null> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push(headers.Authorization ?? null);
      const url = String(input);
      if (url.includes('/rooms')) {
        return new Response(JSON.stringify({ code: 200, result: { rooms: [{ room: 'osmat', count: 0 }] } }), { status: 200 });
      }
      if (url.includes('/channels')) {
        return new Response(JSON.stringify({ code: 200, result: { channels: [] } }), { status: 200 });
      }
      if (url.includes('/messages')) {
        return new Response(JSON.stringify({ code: 200, result: { room: 'osmat', items: [], hasMore: false, total: 0 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: { id: 1, room: 'osmat' } }), { status: 200 });
    };

    const runtime = buildDovetAgentToolsRuntime({
      dovetPluginStore: store,
      workspaceRoot: wsDir,
      sessionId: 'sess-sec-1',
      fetchImpl: mockFetch,
    });
    expect(runtime).not.toBeNull();

    // 1. Mid-run plugin disable -> all 4 tools rejected with zero outbound fetches
    store.updateConfig({ enabled: false });
    const disabledCalls = [
      { name: 'dovet_deliver', input: { text: 'hello' } },
      { name: 'dovet_inbox', input: {} },
      { name: 'dovet_pull', input: { messageId: 1 } },
      { name: 'dovet_rooms', input: {} },
    ];
    for (const call of disabledCalls) {
      const res = await runtime!.execute(call);
      expect(res?.ok).toBe(false);
      expect(res?.isError).toBe(true);
      expect(JSON.parse(res!.content)).toMatchObject({ ok: false, code: 'DOVET_PLUGIN_DISABLED' });
    }
    expect(seenAuthHeaders).toHaveLength(0);

    // 2. Mid-run enableAgentTools disable -> rejected with zero outbound fetches
    store.updateConfig({ enabled: true, enableAgentTools: false });
    const toolsDisabledRes = await runtime!.execute({ name: 'dovet_rooms', input: {} });
    expect(toolsDisabledRes?.ok).toBe(false);
    expect(JSON.parse(toolsDisabledRes!.content)).toMatchObject({ ok: false, code: 'DOVET_AGENT_TOOLS_DISABLED' });
    expect(seenAuthHeaders).toHaveLength(0);

    // 3. Mid-run serverUrl cleared -> rejected with zero outbound fetches
    store.updateConfig({ enabled: true, enableAgentTools: true, serverUrl: '' });
    const unconfiguredRes = await runtime!.execute({ name: 'dovet_inbox', input: {} });
    expect(unconfiguredRes?.ok).toBe(false);
    expect(JSON.parse(unconfiguredRes!.content)).toMatchObject({ ok: false, code: 'DOVET_NOT_CONFIGURED' });
    expect(seenAuthHeaders).toHaveLength(0);

    // 4. Mid-run authCode rotation -> subsequent call uses the live rotated authCode
    store.updateConfig({
      enabled: true,
      enableAgentTools: true,
      serverUrl: 'https://relay.example.com',
      authCode: rotatedAuth,
    });
    const okRes = await runtime!.execute({ name: 'dovet_inbox', input: {} });
    expect(okRes?.ok).toBe(true);
    expect(seenAuthHeaders).toEqual([`Bearer ${rotatedAuth}`]);

    // 5. Mid-run authCode revocation -> subsequent call sends no Authorization header
    store.updateConfig({ clearAuthCode: true });
    const revokedRes = await runtime!.execute({ name: 'dovet_inbox', input: {} });
    expect(revokedRes?.ok).toBe(true);
    expect(seenAuthHeaders).toEqual([`Bearer ${rotatedAuth}`, null]);
  });

  it('keeps the newest complete inbox messages within the serialized JSON limit', async () => {
    const store = new DovetPluginStore({ localConfigPaths: [], env: {} });
    store.updateConfig({ enabled: true, serverUrl: 'https://relay.example.com', enableAgentTools: true });
    const text = '"\n'.repeat(160);
    const items = Array.from({ length: 50 }, (_, i) => ({ id: 50 - i, type: 'text', text }));
    const runtime = buildDovetAgentToolsRuntime({
      dovetPluginStore: store,
      workspaceRoot: makeDir('osmat-dovet-inbox-'),
      sessionId: 'sess-inbox',
      fetchImpl: async () => Response.json({ code: 200, result: { items, total: 60 } }),
    })!;
    const inbox = async () => {
      const result = await runtime.execute({ name: 'dovet_inbox', input: { limit: 50 } });
      expect(result?.ok).toBe(true);
      expect(result!.content.length).toBeLessThanOrEqual(14_000);
      return JSON.parse(result!.content) as { items: { id: number; text: string }[]; count: number };
    };
    const page = await inbox();
    expect(page).toMatchObject({ count: page.items.length, total: 60, truncated: true });
    expect(page.count).toBeGreaterThan(0);
    expect(page.count).toBeLessThan(50);
    expect(page.items.map(item => item.id)).toEqual(items.slice(0, page.count).map(item => item.id));
    expect(page.items.every(item => item.text === text)).toBe(true);
    items.length = 1;
    expect(await inbox()).toMatchObject({ count: 1, total: 60, truncated: false, items: [{ id: 50, text }] });
  });

  it('redacts live authCode in dovet-agent-tools unexpected catch errors', async () => {
    const wsDir = makeDir('osmat-dovet-tools-catch-ws-');
    const store = new DovetPluginStore({ localConfigPaths: [] });
    const liveAuth = 'dovet-tool-catch-secret-8888';
    store.updateConfig({
      enabled: true,
      serverUrl: 'https://relay.example.com',
      authCode: liveAuth,
      enableAgentTools: true,
    });

    const runtime = buildDovetAgentToolsRuntime({
      dovetPluginStore: store,
      workspaceRoot: wsDir,
      sessionId: 'sess-sec-2',
      fetchImpl: async () => new Response(JSON.stringify({ code: 500, msg: `relay boom ${liveAuth}` }), { status: 200 }),
    });
    expect(runtime).not.toBeNull();

    const res = await runtime!.execute({ name: 'dovet_inbox', input: {} });
    expect(res?.ok).toBe(false);
    expect(res?.content).not.toContain(liveAuth);
    expect(res?.content).toContain('***');
  });

  it('redacts live authCode in routes-dovet-plugin HTTP errors and SSE catch errors', async () => {
    const wsDir = makeDir('osmat-dovet-route-sec-ws-');
    const dataDir = makeDir('osmat-dovet-route-sec-data-');
    const liveAuth = 'dovet-route-secret-7777';

    const server = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl: async () =>
        new Response(`upstream failure echoing ${liveAuth} and Bearer token-abc-999`, { status: 500 }),
    });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const patchRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        serverUrl: 'https://relay.example.com',
        authCode: liveAuth,
      }),
    });
    expect(patchRes.status).toBe(200);

    const roomsResp = await fetch(`${url}/v1/plugins/dovet/rooms`);
    expect(roomsResp.status).toBe(500);
    const roomsBody = await roomsResp.text();
    expect(roomsBody).not.toContain(liveAuth);
    expect(roomsBody).not.toContain('token-abc-999');
    expect(roomsBody).toContain('***');

    // SSE catch block redaction (without fetchImpl so attachDovetLiveSseBridge invokes globalThis.WebSocket)
    const sseServer = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
    });
    servers.push(sseServer);
    const { url: sseUrl } = await sseServer.start(0, '127.0.0.1');

    const OriginalWs = globalThis.WebSocket;
    class ThrowingWs {
      constructor(wsUrl: string) {
        throw new Error(`ws init failed for ${wsUrl} using ${liveAuth}`);
      }
    }
    globalThis.WebSocket = ThrowingWs as unknown as typeof WebSocket;

    try {
      const sseText = await new Promise<string>((resolveSse, rejectSse) => {
        const req = httpRequest(`${sseUrl}/v1/plugins/dovet/stream`, (res) => {
          let buf = '';
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('event: status')) {
              req.destroy();
              resolveSse(buf);
            }
          });
          res.on('error', () => {
            if (buf) resolveSse(buf);
          });
        });
        req.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') rejectSse(err);
        });
        req.end();
      });

      expect(sseText).toContain('event: status');
      expect(sseText).not.toContain(liveAuth);
      expect(sseText).toContain('***');
    } finally {
      globalThis.WebSocket = OriginalWs;
    }
  });
});

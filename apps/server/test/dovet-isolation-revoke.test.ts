/**
 * Regression tests for Dovet empty-room revoke isolation, SSE bridge teardown on config PATCH,
 * and strict origin-bound auth resolution (`dovet-isolation-revoke.test.ts`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DOVET_DEFAULT_SERVER_URL } from '@osmat/plugins';
import { DovetPluginStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  const header = len < 126
    ? Buffer.from([0x81, len])
    : Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.concat([header, payload]);
}

interface MiniRelay {
  url: string;
  rooms: Map<string, Array<{ id: number; room: string; text: string }>>;
  wsSockets: Set<Duplex>;
  pushEvent: (ev: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function startMiniRelay(): Promise<MiniRelay> {
  const rooms = new Map<string, Array<{ id: number; room: string; text: string }>>([
    ['', []],
    ['osmat', []],
  ]);
  const wsSockets = new Set<Duplex>();
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'DELETE' && u.pathname.startsWith('/revoke/')) {
      const id = Number(u.pathname.slice('/revoke/'.length));
      const room = u.searchParams.get('room') ?? '';
      const list = rooms.get(room) ?? [];
      const idx = list.findIndex((m) => m.id === id);
      const revoked = idx >= 0;
      if (revoked) list.splice(idx, 1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, result: { revoked, id, room } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, result: {} }));
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    socket.on('error', () => wsSockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    rooms,
    wsSockets,
    pushEvent(ev) {
      const frame = encodeWsTextFrame(JSON.stringify(ev));
      for (const s of wsSockets) {
        if (!s.destroyed) s.write(frame);
      }
    },
    async close() {
      for (const s of wsSockets) s.destroy();
      wsSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Dovet multi-relay isolation, SSE teardown, and origin-bound auth', () => {
  const servers: OsmatServerHandle[] = [];
  const relays: MiniRelay[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (relays.length > 0) await relays.pop()!.close();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('revokes message #99 only in empty default room when ?room= is sent explicitly', async () => {
    const relay = await startMiniRelay();
    relays.push(relay);
    relay.rooms.get('')!.push({ id: 99, room: '', text: 'default-room-99' });
    relay.rooms.get('osmat')!.push({ id: 99, room: 'osmat', text: 'osmat-room-99' });

    const srv = createOsmatServer({
      port: 0,
      dataDir: makeDir('osmat-dovet-rev-data-'),
      workspaceDir: makeDir('osmat-dovet-rev-ws-'),
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, serverUrl: relay.url, defaultRoom: 'osmat' }),
    });

    const revokeRes = await fetch(`${url}/v1/plugins/dovet/revoke/99?room=`, { method: 'DELETE' });
    expect(revokeRes.status).toBe(200);
    expect(relay.rooms.get('')!.some((m) => m.id === 99)).toBe(false);
    expect(relay.rooms.get('osmat')!.some((m) => m.id === 99)).toBe(true);
  });

  it('closes active Dovet SSE bridges when PATCH /config switches relay, changes auth, or disables plugin', async () => {
    const relayA = await startMiniRelay();
    const relayB = await startMiniRelay();
    relays.push(relayA, relayB);

    const wsDir = makeDir('osmat-dovet-sse-ws-');
    const srv = createOsmatServer({
      port: 0,
      dataDir: makeDir('osmat-dovet-sse-data-'),
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const sessionRes = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Dovet SSE + Cache Test', workspacePath: wsDir }),
    });
    const { session } = (await sessionRes.json()) as { session: { sessionId: string } };
    const compilePrompt = async () => {
      const res = await fetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: session.sessionId, workspacePath: wsDir }),
      });
      return (await res.json()) as { ok: boolean; fromCache: boolean; prompt: { registeredTools?: Array<{ name: string }> } };
    };

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, serverUrl: relayA.url, authCode: 'auth-a', enableAgentTools: true }),
    });
    const initialCompiled = await compilePrompt();
    expect(initialCompiled.prompt.registeredTools?.some((t) => t.name === 'dovet_deliver')).toBe(true);
    expect((await compilePrompt()).fromCache).toBe(true);

    const openSseAndWaitConnected = async () => {
      const ac = new AbortController();
      const res = await fetch(`${url}/v1/plugins/dovet/stream`, { signal: ac.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!buf.includes('event: connected')) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      return { reader, decoder, ac };
    };

    // 1. Cosmetic PATCH (senderName) should NOT close active SSE bridge
    const stream1 = await openSseAndWaitConnected();
    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderName: 'RenamedHost' }),
    });
    relayA.pushEvent({ event: 'receive', data: { id: 1, type: 'text', room: 'osmat', sender: 'phone', text: 'STILL_OPEN', time: 1 } });
    const chunkAfterCosmetic = await stream1.reader.read();
    expect(chunkAfterCosmetic.done).toBe(false);
    expect(stream1.decoder.decode(chunkAfterCosmetic.value)).toContain('STILL_OPEN');

    // 2. Switching serverUrl from Relay A to Relay B closes active SSE bridge, prevents Relay A leaks, AND invalidates promptCache
    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverUrl: relayB.url }),
    });
    const afterSwitchCompiled = await compilePrompt();
    expect(afterSwitchCompiled.fromCache).toBe(false);
    expect((await compilePrompt()).fromCache).toBe(true);
    relayA.pushEvent({ event: 'receive', data: { id: 2, type: 'text', room: 'osmat', sender: 'phone', text: 'LEAK_A', time: 2 } });
    let leaked = false;
    let closed = false;
    while (true) {
      const { value, done } = await stream1.reader.read();
      if (done) { closed = true; break; }
      if (stream1.decoder.decode(value).includes('LEAK_A')) { leaked = true; break; }
    }
    expect(closed).toBe(true);
    expect(leaked).toBe(false);
    stream1.ac.abort();

    // 3. Disabling plugin closes active SSE bridge on Relay B AND invalidates promptCache (removes dovet_deliver)
    const stream2 = await openSseAndWaitConnected();
    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const afterDisable = await stream2.reader.read();
    expect(afterDisable.done).toBe(true);
    stream2.ac.abort();
    const afterDisableCompiled = await compilePrompt();
    expect(afterDisableCompiled.fromCache).toBe(false);
    expect(afterDisableCompiled.prompt.registeredTools?.some((t) => t.name === 'dovet_deliver')).toBe(false);
  });

  it('binds envAuth and local.authCode strictly to matching origins or unoverridden default origin', () => {
    const localDir = makeDir('osmat-dovet-auth-local-');
    const unpairedLocalPath = join(localDir, 'unpaired.json');
    writeFileSync(unpairedLocalPath, JSON.stringify({ auth_code: 'local-unpaired-secret' }), 'utf8');

    // 1. Unpaired envAuth applies when no custom serverUrl override and default origin is used
    const defaultEnvStore = new DovetPluginStore({
      localConfigPaths: [],
      env: { OSMAT_DOVET_AUTH_CODE: 'env-default-secret' },
    });
    const effDefault = defaultEnvStore.resolveEffectiveConnection();
    expect(effDefault.serverUrl).toBe(DOVET_DEFAULT_SERVER_URL);
    expect(effDefault.authCode).toBe('env-default-secret');
    expect(effDefault.configSource).toBe('env');

    // 2. Unpaired envAuth MUST NOT leak when user sets a custom serverUrl override
    defaultEnvStore.updateConfig({ serverUrl: 'https://relay-b.example.com' });
    const effCustom = defaultEnvStore.resolveEffectiveConnection();
    expect(effCustom.serverUrl).toBe('https://relay-b.example.com');
    expect(effCustom.authCode).toBe('');

    // 3. Unpaired local.authCode applies on unoverridden default origin, but NOT on custom serverUrl or envUrl
    const localOnlyStore = new DovetPluginStore({
      localConfigPaths: [unpairedLocalPath],
      env: {},
    });
    expect(localOnlyStore.resolveEffectiveConnection().authCode).toBe('local-unpaired-secret');
    localOnlyStore.updateConfig({ serverUrl: 'https://relay-c.example.com' });
    expect(localOnlyStore.resolveEffectiveConnection().authCode).toBe('');

    const envUrlWithUnpairedLocalStore = new DovetPluginStore({
      localConfigPaths: [unpairedLocalPath],
      env: { OSMAT_DOVET_URL: 'https://relay-env.example.com' },
    });
    expect(envUrlWithUnpairedLocalStore.resolveEffectiveConnection().serverUrl).toBe('https://relay-env.example.com');
    expect(envUrlWithUnpairedLocalStore.resolveEffectiveConnection().authCode).toBe('');

    // 4. Paired envUrl + envAuth applies ONLY when origin matches
    const pairedEnvStore = new DovetPluginStore({
      localConfigPaths: [],
      env: {
        OSMAT_DOVET_URL: 'https://relay-a.example.com/base',
        OSMAT_DOVET_AUTH_CODE: 'env-paired-secret',
      },
    });
    pairedEnvStore.updateConfig({ serverUrl: 'https://relay-a.example.com' });
    expect(pairedEnvStore.resolveEffectiveConnection().authCode).toBe('env-paired-secret');
    pairedEnvStore.updateConfig({ serverUrl: 'https://relay-b.example.com' });
    expect(pairedEnvStore.resolveEffectiveConnection().authCode).toBe('');
  });
});

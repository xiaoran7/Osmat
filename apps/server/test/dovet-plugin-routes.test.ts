/**
 * Integration tests for Built-in Dovet Relay v2 Plugin Routes, Local Config Auto-Discovery,
 * Workspace Deliver/Pull Guardrails & Osma Native Agent Tools (`dovet-plugin-routes.test.ts`).
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDovetAgentToolsRuntime, composeExtraToolRuntimes } from '../src/dovet-agent-tools.js';
import { DovetPluginStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server /v1/plugins/dovet/* & Osma native Dovet tools', () => {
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

  function createMockDovetRelayFetch(seenAuths: Array<{ url: string; auth: string | null }>): typeof fetch {
    const uuid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const fileStore = new Map<string, { name: string; bytes: Uint8Array }>();
    const messages: Array<Record<string, unknown>> = [
      {
        id: 10,
        type: 'file',
        room: 'osmat',
        sender: 'phone',
        senderName: 'vivo-x200p',
        name: 'notes.txt',
        size: 16,
        cache: uuid,
        time: 1765000000,
      },
      {
        id: 11,
        type: 'file',
        room: 'osmat',
        sender: 'phone',
        name: 'payload.svg',
        size: 26,
        cache: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        time: 1765000010,
      },
    ];
    fileStore.set(uuid, { name: 'notes.txt', bytes: new TextEncoder().encode('hello from phone') });
    fileStore.set('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', {
      name: 'payload.svg',
      bytes: new TextEncoder().encode('<svg onload="alert(1)"/>'),
    });
    let nextId = 20;
    const chunks = new Map<string, { name: string; parts: Uint8Array[] }>();

    return (async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuths.push({ url, auth: headers.Authorization ?? null });

      if (url.endsWith('/server')) {
        return new Response(JSON.stringify({ auth: true, protocolVersion: 2, capabilities: ['rooms', 'multi-room-ws'] }), { status: 200 });
      }
      if (url.endsWith('/rooms')) {
        return new Response(JSON.stringify({ code: 200, result: { rooms: [{ room: '', count: 0 }, { room: 'osmat', count: messages.length }] } }), { status: 200 });
      }
      if (url.endsWith('/channels')) {
        return new Response(JSON.stringify({ code: 200, result: { channels: [{ room: '', title: '设备互传', kind: 'device_pair', builtin: true }, { room: 'osmat', title: 'Osmat', kind: 'agent', builtin: true }] } }), { status: 200 });
      }
      if (url.includes('/channels/') && method === 'PUT') {
        const slug = decodeURIComponent(url.split('/channels/')[1] ?? '');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ code: 200, result: { channel: { room: slug, ...body } } }), { status: 200 });
      }
      if (url.includes('/messages')) {
        return new Response(JSON.stringify({ code: 200, result: { room: 'osmat', items: messages, hasMore: false, total: messages.length } }), { status: 200 });
      }
      if (url.includes('/text') && method === 'POST') {
        const id = nextId++;
        messages.push({ id, type: 'text', room: 'osmat', sender: headers['X-Sender-Device'] ?? 'osmat', content: String(init?.body ?? ''), time: 1765000100 });
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', url: `${url}/${id}` } }), { status: 200 });
      }
      if (url.endsWith('/upload/chunk') && method === 'POST') {
        const upId = `cccccccccccccccccccccccccccccc${String(nextId).padStart(2, '0')}`;
        chunks.set(upId, { name: String(init?.body ?? 'file.bin'), parts: [] });
        return new Response(JSON.stringify({ code: 200, result: { uuid: upId } }), { status: 200 });
      }
      const chunkMatch = url.match(/\/upload\/chunk\/([0-9a-f]{32})$/i);
      if (chunkMatch && method === 'POST') {
        const rec = chunks.get(chunkMatch[1]!);
        const buf = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
        rec?.parts.push(buf);
        return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
      }
      const finMatch = url.match(/\/upload\/finish\/([0-9a-f]{32})/i);
      if (finMatch && method === 'POST') {
        const upId = finMatch[1]!;
        const rec = chunks.get(upId);
        const total = (rec?.parts ?? []).reduce((s, p) => s + p.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const p of rec?.parts ?? []) { merged.set(p, offset); offset += p.byteLength; }
        fileStore.set(upId, { name: rec?.name ?? 'file.bin', bytes: merged });
        const id = nextId++;
        return new Response(JSON.stringify({ code: 200, result: { id, room: 'osmat', name: rec?.name ?? 'file.bin', cache: upId, size: total } }), { status: 200 });
      }
      const fileMatch = url.match(/\/file\/([0-9a-f]{32})/i);
      if (fileMatch && method === 'GET') {
        const f = fileStore.get(fileMatch[1]!);
        if (!f) return new Response('not found', { status: 404 });
        const ct = f.name.endsWith('.svg') ? 'image/svg+xml' : 'text/plain; charset=utf-8';
        return new Response(Buffer.from(f.bytes), { status: 200, headers: { 'Content-Type': ct } });
      }
      const revMatch = url.match(/\/revoke\/(\d+)/);
      if (revMatch && method === 'DELETE') {
        return new Response(JSON.stringify({ code: 200, result: { id: Number(revMatch[1]), room: 'osmat' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;
  }

  it('auto-discovers local Dovet config read-only, isolates cross-origin probes, and guards workspace & file proxy', async () => {
    const dataDir = makeDir('osmat-dovet-data-');
    const wsDir = makeDir('osmat-dovet-ws-');
    const localCfgDir = makeDir('osmat-dovet-local-');
    const localCfgPath = join(localCfgDir, 'config.json');
    writeFileSync(localCfgPath, JSON.stringify({ server_url: 'https://clip-local.example.com', auth_code: 'local-dovet-secret-999' }), 'utf8');

    writeFileSync(join(wsDir, 'release-app.apk'), 'fake-apk-binary', 'utf8');
    writeFileSync(join(wsDir, 'SHA256SUMS.txt'), 'deadbeef release-app.apk', 'utf8');
    writeFileSync(join(wsDir, '.env'), 'SECRET=123', 'utf8');

    const seenAuths: Array<{ url: string; auth: string | null }> = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [localCfgPath],
      fetchImpl: createMockDovetRelayFetch(seenAuths),
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1. Read-only auto-discovery works without leaking plaintext auth_code
    const initCfgRes = await fetch(`${url}/v1/plugins/dovet/config`);
    expect(initCfgRes.status).toBe(200);
    const initCfgJson = (await initCfgRes.json()) as { config: Record<string, unknown> };
    expect(initCfgJson.config.enabled).toBe(false);
    expect(initCfgJson.config.effectiveServerUrl).toBe('https://clip-local.example.com');
    expect(initCfgJson.config.hasAuthCode).toBe(true);
    expect(initCfgJson.config.configSource).toBe('local-file');
    expect(JSON.stringify(initCfgJson)).not.toContain('local-dovet-secret-999');

    // 2. Enable plugin & save custom authCode
    const patchRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-a.example.com', authCode: 'saved-secret-777' }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { config: Record<string, unknown> };
    expect(patchJson.config.enabled).toBe(true);
    expect(JSON.stringify(patchJson)).not.toContain('saved-secret-777');

    // 3. Cross-origin probe MUST NOT forward stored authCode
    seenAuths.length = 0;
    const crossProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://evil-relay.example.com' }),
    });
    expect(crossProbe.status).toBe(200);
    expect(seenAuths.some((s) => s.url.startsWith('https://evil-relay.example.com'))).toBe(true);
    expect(seenAuths.every((s) => s.auth === null)).toBe(true);

    // 4. Workspace file delivery enforces security fence + sidecar noise guard + workspace jail
    const envBlock = await fetch(`${url}/v1/plugins/dovet/deliver-workspace-file`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: '.env', allowSidecar: true }),
    });
    expect(envBlock.status).toBe(403);

    const sidecarBlock = await fetch(`${url}/v1/plugins/dovet/deliver-workspace-file`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: 'SHA256SUMS.txt' }),
    });
    expect(sidecarBlock.status).toBe(400);

    const escapeBlock = await fetch(`${url}/v1/plugins/dovet/deliver-workspace-file`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: '../outside.txt' }),
    });
    expect(escapeBlock.status).toBe(403);

    const okDeliver = await fetch(`${url}/v1/plugins/dovet/deliver-workspace-file`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: 'release-app.apk', summary: 'v2.5.2 APK' }),
    });
    expect(okDeliver.status).toBe(200);
    const okDeliverJson = (await okDeliver.json()) as { ok: boolean; fileName: string };
    expect(okDeliverJson.ok).toBe(true);
    expect(okDeliverJson.fileName).toBe('release-app.apk');

    // 5. Pull phone file into workspace `.dovet-inbox/`
    const pullRes = await fetch(`${url}/v1/plugins/dovet/pull-to-workspace`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ messageId: 10, room: 'osmat' }),
    });
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as { ok: boolean; relativePath: string; textPreview?: string };
    expect(pullJson.ok).toBe(true);
    expect(pullJson.relativePath).toBe('.dovet-inbox/notes.txt');
    expect(pullJson.textPreview).toBe('hello from phone');
    expect(existsSync(join(wsDir, '.dovet-inbox', 'notes.txt'))).toBe(true);
    expect(readFileSync(join(wsDir, '.dovet-inbox', 'notes.txt'), 'utf8')).toBe('hello from phone');

    // 6. Active SVG served via file proxy MUST force attachment + nosniff + sandbox CSP
    const svgRes = await fetch(`${url}/v1/plugins/dovet/file/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/payload.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(svgRes.headers.get('content-security-policy')).toContain('sandbox');
    expect(svgRes.headers.get('content-disposition')).toContain('attachment');

    // 7. Native Osma Dovet agent tools + composition with Magpie tools
    const dovetTools = buildDovetAgentToolsRuntime({
      dovetPluginStore: srv.dovetPluginStore,
      workspaceRoot: wsDir,
      sessionId: 'sess-dovet-1',
      fetchImpl: createMockDovetRelayFetch(seenAuths),
    });
    expect(dovetTools).not.toBeNull();
    expect(dovetTools!.tools.map((t) => t.name)).toEqual(['dovet_deliver', 'dovet_inbox', 'dovet_pull', 'dovet_rooms']);

    const composed = composeExtraToolRuntimes([
      {
        tools: [{ name: 'magpie_mcp', description: 'test', inputSchema: { type: 'object', properties: {} } }],
        execute: async (call) => (call.name === 'magpie_mcp' ? { ok: true, content: 'magpie-ok' } : null),
      },
      dovetTools,
    ]);
    expect(composed.extraTools?.map((t) => t.name)).toContain('magpie_mcp');
    expect(composed.extraTools?.map((t) => t.name)).toContain('dovet_deliver');

    const inboxExec = await composed.extraToolExecutor!({ name: 'dovet_inbox', input: { room: 'osmat', limit: 5 } });
    expect(inboxExec?.ok).toBe(true);
    expect(inboxExec?.content).toContain('notes.txt');

    const envToolBlock = await composed.extraToolExecutor!({ name: 'dovet_deliver', input: { path: '.env' } });
    expect(envToolBlock?.ok).toBe(false);
    expect(envToolBlock?.content).toContain('DOVET_SENSITIVE_FILE_BLOCKED');

    const pullExec = await composed.extraToolExecutor!({
      name: 'dovet_pull',
      input: { messageId: 10, room: 'osmat', targetPath: 'pulled-from-tool.txt' },
    });
    expect(pullExec?.ok).toBe(true);
    expect(readFileSync(join(wsDir, 'pulled-from-tool.txt'), 'utf8')).toBe('hello from phone');
  });

  it('blocks Dovet pull symlink/junction escape, .git/.osmat-data/.ssh/ADS/dataDir overwrites, aborts /file on disconnect, and wipes authCode on URL clear', async () => {
    const wsDir = makeDir('osmat-dovet-p01-ws-');
    const outsideDir = makeDir('osmat-dovet-p01-outside-');
    const nestedDataDir = join(wsDir, 'custom-protected-data');
    mkdirSync(nestedDataDir, { recursive: true });
    writeFileSync(join(outsideDir, 'target.txt'), 'OUTSIDE_ORIGINAL', 'utf8');

    const escapeJunction = join(wsDir, 'escape-dir');
    symlinkSync(outsideDir, escapeJunction, process.platform === 'win32' ? 'junction' : 'dir');

    let downloadAborted = false;
    let notifyDownloadStarted!: () => void;
    const downloadStarted = new Promise<void>((r) => { notifyDownloadStarted = r; });

    const uuid = '11111111111111111111111111111111';
    const slowUuid = '22222222222222222222222222222222';
    const mockDovetFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      if (u.includes('/messages')) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              room: 'osmat',
              items: [{ id: 1, type: 'file', room: 'osmat', sender: 'phone', name: 'note.txt', size: 5, cache: uuid, time: 1765000000 }],
              hasMore: false,
              total: 1,
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes(`/file/${slowUuid}`)) {
        notifyDownloadStarted();
        await new Promise<void>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            downloadAborted = true;
            rej(new Error('Client disconnected'));
          }, { once: true });
        });
      }
      if (u.includes(`/file/${uuid}`)) {
        return new Response('hello', { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir: nestedDataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl: mockDovetFetch,
    });
    servers.push(srv);
    const { port, url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip.example.com', authCode: 'tok-1' }),
    });

    for (const forbiddenTarget of [
      'escape-dir/pwned.txt',
      'escape-dir/nested/pwned.txt',
      '.git/hooks/post-checkout',
      '.git./config',
      '.osmat-data/state.json',
      '.osmat-data   /state.json',
      '.ssh/authorized_keys',
      'safe.txt:secret:$DATA',
      'custom-protected-data/osmat-product.db',
    ]) {
      const res = await fetch(`${url}/v1/plugins/dovet/pull-to-workspace`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ messageId: 1, room: 'osmat', targetPath: forbiddenTarget }),
      });
      expect(res.status).toBe(403);
    }
    expect(readFileSync(join(outsideDir, 'target.txt'), 'utf8')).toBe('OUTSIDE_ORIGINAL');

    // Verify /v1/plugins/dovet/file/:cache/:name aborts upstream download when client disconnects early
    const clientReq = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${slowUuid}/big.bin` });
    clientReq.on('error', () => { /* expected destroy */ });
    clientReq.end();
    await downloadStarted;
    clientReq.destroy();
    await new Promise((r) => setTimeout(r, 80));
    expect(downloadAborted).toBe(true);

    // DovetPluginStore strips CR/LF and wipes stored authCode when serverUrl is cleared to ""
    const dvStore = new DovetPluginStore({ localConfigPaths: [], env: {} });
    dvStore.updateConfig({ serverUrl: 'https://clip-custom.example.com', authCode: 'dv-sec\r\n1' });
    expect(dvStore.getRawConfig().authCode).toBe('dv-sec1');
    dvStore.updateConfig({ serverUrl: '' });
    expect(dvStore.getRawConfig().authCode).toBe('');
  });

  it('honors clearAuthCode on /probe and stops Dovet SSE WS reconnect loop on forbidden auth failure', async () => {
    const dataDir = makeDir('osmat-dovet-r2-data-');
    const wsDir = makeDir('osmat-dovet-r2-ws-');
    const seenAuths: Array<string | null> = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl: (async (input, init) => {
        const u = String(input);
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuths.push(hdrs.Authorization ?? null);
        if (u.endsWith('/server')) return new Response(JSON.stringify({ auth: true, protocolVersion: 2 }), { status: 200 });
        return new Response('', { status: 401 });
      }) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-r2.example.com', authCode: 'saved-secret-999' }),
    });

    seenAuths.length = 0;
    const clearProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://clip-r2.example.com', clearAuthCode: true }),
    });
    expect(clearProbe.status).toBe(200);
    const probeJson = (await clearProbe.json()) as { ok: boolean; error?: string };
    expect(probeJson.ok).toBe(false);
    expect(probeJson.error).toBe('DOVET_AUTH_FAILED');
    expect(seenAuths.every((a) => a === null)).toBe(true);

    // Verify Dovet SSE WS bridge stops reconnecting after receiving `forbidden` (no infinite reconnect storm)
    let wsCreatedCount = 0;
    const origWs = globalThis.WebSocket;
    class FakeForbiddenWebSocket extends EventTarget {
      public readonly url: string;
      constructor(wsUrl: string) {
        super();
        this.url = wsUrl;
        wsCreatedCount += 1;
        setTimeout(() => {
          this.dispatchEvent(new Event('open'));
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'forbidden' }) }));
        }, 10);
      }
      close(): void {
        setTimeout(() => this.dispatchEvent(new Event('close')), 5);
      }
    }

    const wsSrv = createOsmatServer({
      port: 0,
      dataDir: makeDir('osmat-dovet-ws-data-'),
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
    });
    servers.push(wsSrv);
    const { port: wsPort, url: wsUrl } = await wsSrv.start(0, '127.0.0.1');
    await fetch(`${wsUrl}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-r2.example.com', authCode: 'bad-code' }),
    });

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeForbiddenWebSocket;
    try {
      const chunks: string[] = [];
      await new Promise<void>((resolveReq) => {
        const req = httpRequest({ host: '127.0.0.1', port: wsPort, method: 'GET', path: '/v1/plugins/dovet/stream' }, (res) => {
          res.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
          setTimeout(() => {
            req.destroy();
            resolveReq();
          }, 120);
        });
        req.on('error', () => resolveReq());
        req.end();
      });
      const sseBody = chunks.join('');
      expect(wsCreatedCount).toBe(1);
      expect(sseBody).toContain('Dovet 实时通道鉴权失败');
      expect(sseBody).not.toContain('reconnecting');
      expect(sseBody).not.toContain('bad-code');
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });

  it('rejects empty /probe URL and does not forward authCode when effective serverUrl is unset', async () => {
    const dataDir = makeDir('osmat-dovet-empty-data-');
    const wsDir = makeDir('osmat-dovet-empty-ws-');
    const authOnlyPath = join(dataDir, 'auth-only.json');
    writeFileSync(authOnlyPath, JSON.stringify({ auth_code: 'orphan-secret-123' }), 'utf8');
    const seenAuths: Array<string | null> = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [authOnlyPath],
      fetchImpl: (async (input, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuths.push(hdrs.Authorization ?? null);
        if (String(input).endsWith('/server')) return new Response(JSON.stringify({ auth: true, protocolVersion: 2 }), { status: 200 });
        return new Response('', { status: 401 });
      }) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const emptyProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(emptyProbe.status).toBe(400);
    expect(((await emptyProbe.json()) as { code?: string }).code).toBe('DOVET_NOT_CONFIGURED');

    const overrideProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://evil-relay.example.com' }),
    });
    expect(overrideProbe.status).toBe(200);
    expect(seenAuths.every((a) => a === null)).toBe(true);
  });

  it('authorizes GET /v1/plugins/dovet/file/* with ?osmat_token=, hardens headers, and rejects invalid/non-GET/other routes', async () => {
    const dataDir = makeDir('osmat-dovet-token-data-');
    const wsDir = makeDir('osmat-dovet-token-ws-');
    const apiToken = ['osmat', 'dovet', 'test', 'token'].join('-');
    const uuid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const seenAuths: Array<{ url: string; auth: string | null }> = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      apiToken,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl: createMockDovetRelayFetch(seenAuths),
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const cfgRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: { ...JSON_HEADERS, 'X-Osmat-Token': apiToken },
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-r2.example.com', authCode: 'relay-secret' }),
    });
    expect(cfgRes.status).toBe(200);

    // Valid query token on inline & download GET /v1/plugins/dovet/file/<32-hex>/<name>
    const inlineRes = await fetch(`${url}/v1/plugins/dovet/file/${uuid}/notes.txt?osmat_token=${encodeURIComponent(apiToken)}`);
    expect(inlineRes.status).toBe(200);
    expect(inlineRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(inlineRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await inlineRes.text()).toBe('hello from phone');

    const downloadRes = await fetch(
      `${url}/v1/plugins/dovet/file/${uuid}/notes.txt?download=1&osmat_token=${encodeURIComponent(apiToken)}`,
    );
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get('content-disposition')).toContain('attachment');
    expect(downloadRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(downloadRes.headers.get('cache-control')).toBe('private, no-store');

    // Missing or wrong token returns 401
    expect((await fetch(`${url}/v1/plugins/dovet/file/${uuid}/notes.txt`)).status).toBe(401);
    expect((await fetch(`${url}/v1/plugins/dovet/file/${uuid}/notes.txt?osmat_token=wrong-token`)).status).toBe(401);

    // Non-32-hex path returns 401 even with valid query token
    expect(
      (await fetch(`${url}/v1/plugins/dovet/file/not-a-32-hex-uuid/notes.txt?osmat_token=${encodeURIComponent(apiToken)}`)).status,
    ).toBe(401);

    // Non-GET method on file proxy and query token on non-whitelisted routes return 401
    expect(
      (await fetch(`${url}/v1/plugins/dovet/file/${uuid}/notes.txt?osmat_token=${encodeURIComponent(apiToken)}`, { method: 'POST' })).status,
    ).toBe(401);
    expect(
      (await fetch(`${url}/v1/plugins/dovet/config?osmat_token=${encodeURIComponent(apiToken)}`)).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${url}/v1/plugins/dovet/send?osmat_token=${encodeURIComponent(apiToken)}`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ text: 'hi' }),
        })
      ).status,
    ).toBe(401);

    // Tokenless SSE stream returns 401
    expect((await fetch(`${url}/v1/plugins/dovet/stream`)).status).toBe(401);
  });

  it('guards Dovet SSE bridge against delayed close, late open, and stale messages from replaced sockets', async () => {
    const sockets: Array<EventTarget & { closeCount: number; close(): void }> = [];
    const origWs = globalThis.WebSocket;
    class ControlledWebSocket extends EventTarget {
      public closeCount = 0;
      constructor(public readonly url: string) {
        super();
        sockets.push(this);
      }
      close(): void {
        this.closeCount += 1;
      }
    }

    const wsSrv = createOsmatServer({
      port: 0,
      dataDir: makeDir('osmat-dovet-stale-ws-data-'),
      workspaceDir: makeDir('osmat-dovet-stale-ws-work-'),
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
    });
    servers.push(wsSrv);
    const { port, url } = await wsSrv.start(0, '127.0.0.1');
    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-r2.example.com', authCode: 'valid-code' }),
    });

    const flushIo = async (ticks = 6): Promise<void> => {
      for (let i = 0; i < ticks; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
    };

    const openStream = () => {
      const chunks: string[] = [];
      let req!: ReturnType<typeof httpRequest>;
      const connected = new Promise<void>((resolveReady, rejectReady) => {
        req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/v1/plugins/dovet/stream' }, (res) => {
          res.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
          resolveReady();
        });
        req.on('error', rejectReady);
        req.end();
      });
      return { connected, chunks, destroy: () => req.destroy() };
    };

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = ControlledWebSocket;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // Scenario 1: delayed close + late open on timed-out ws1 must not clear ws2 connectTimer or reset attempt
      const stream1 = openStream();
      await stream1.connected;
      await flushIo();
      expect(sockets).toHaveLength(1);
      const ws1 = sockets[0]!;

      await vi.advanceTimersByTimeAsync(15_000);
      expect(ws1.closeCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sockets).toHaveLength(2);
      const ws2 = sockets[1]!;

      ws1.dispatchEvent(new Event('close'));
      ws1.dispatchEvent(new Event('open'));
      await flushIo();
      expect(ws1.closeCount).toBe(2);
      expect(stream1.chunks.join('')).not.toContain('"type":"connected"');

      // ws2 keeps its 15s connectTimer and attempt backoff (3s, not reset to 1.5s)
      await vi.advanceTimersByTimeAsync(15_000);
      expect(ws2.closeCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sockets).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sockets).toHaveLength(3);
      stream1.destroy();
      await flushIo();

      // Scenario 2: stale receive + stale forbidden on timed-out ws1 must not emit SSE events or poison auth,
      // and active ws2 still opens and delivers live messages
      sockets.length = 0;
      const stream2 = openStream();
      await stream2.connected;
      await flushIo();
      expect(sockets).toHaveLength(1);
      const staleWs = sockets[0]!;

      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sockets).toHaveLength(2);
      const activeWs = sockets[1]!;

      staleWs.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ event: 'receive', data: { id: 101, room: 'default', type: 'text', content: 'stale-payload' } }),
        }),
      );
      staleWs.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ event: 'forbidden' }) }));
      await flushIo();

      const beforeLive = stream2.chunks.join('');
      expect(beforeLive).not.toContain('stale-payload');
      expect(beforeLive).not.toContain('Dovet 实时通道鉴权失败');

      activeWs.dispatchEvent(new Event('open'));
      activeWs.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ event: 'receive', data: { id: 202, room: 'default', type: 'text', content: 'live-payload' } }),
        }),
      );
      // Fake timers drive WebSocket reconnects, but the HTTP response still arrives over real TCP.
      await vi.waitFor(() => expect(stream2.chunks.join('')).toContain('live-payload'), { interval: 10, timeout: 2_000 });

      const afterLive = stream2.chunks.join('');
      expect(afterLive).toContain('"type":"connected","mode":"ws"');
      expect(afterLive).not.toContain('stale-payload');
      expect(afterLive).not.toContain('Dovet 实时通道鉴权失败');
      stream2.destroy();
      await flushIo();
    } finally {
      vi.useRealTimers();
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });

  it('filters masked authCodePreview in PATCH /config and POST /probe without Fetch ByteString errors', async () => {
    const dataDir = makeDir('osmat-dovet-mask-route-data-');
    const wsDir = makeDir('osmat-dovet-mask-route-ws-');
    const seenAuths: Array<{ url: string; auth: string | null }> = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl: (async (input, init) => {
        // Real Fetch Headers rejects non-ByteString Unicode bullets (charCode 8226)
        const headers = new Headers(init?.headers);
        seenAuths.push({ url: String(input), auth: headers.get('Authorization') });
        return new Response(
          JSON.stringify({ auth: true, protocolVersion: 2, capabilities: ['rooms'] }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const initRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        serverUrl: 'https://relay-a.example.com',
        authCode: 'real-secret-9999',
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { config: { authCodePreview: string } };
    const maskedPreview = initJson.config.authCodePreview;
    expect(maskedPreview).toBe('real••••9999');

    // PATCH with echoed masked preview preserves stored secret
    const echoPatch = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ senderName: 'MaskSafe', authCode: maskedPreview }),
    });
    expect(echoPatch.status).toBe(200);
    expect(srv.dovetPluginStore.getRawConfig().authCode).toBe('real-secret-9999');

    // Same-origin probe with masked preview falls back to eff.authCode without ByteString TypeError
    seenAuths.length = 0;
    const sameProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://relay-a.example.com', authCode: maskedPreview }),
    });
    expect(sameProbe.status).toBe(200);
    const sameProbeJson = (await sameProbe.json()) as { ok: boolean };
    expect(sameProbeJson.ok).toBe(true);
    expect(seenAuths.some((r) => r.auth === 'Bearer real-secret-9999')).toBe(true);

    // Cross-origin probe with masked preview sends empty credentials (no leak, no ByteString error)
    seenAuths.length = 0;
    const crossProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://relay-b.example.com', authCode: maskedPreview }),
    });
    expect(crossProbe.status).toBe(200);
    expect(seenAuths.every((r) => r.auth === null)).toBe(true);

    // Origin switch PATCH with echoed masked preview clears stale auth
    const switchPatch = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://relay-b.example.com', authCode: maskedPreview }),
    });
    expect(switchPatch.status).toBe(200);
    expect(srv.dovetPluginStore.getRawConfig().authCode).toBe('');
  });
});

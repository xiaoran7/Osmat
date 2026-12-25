/**
 * Integration tests for Built-in Dovet Relay v2 Plugin Routes, Local Config Auto-Discovery,
 * Workspace Deliver/Pull Guardrails & Osma Native Agent Tools (`dovet-plugin-routes.test.ts`).
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('streams GET /v1/plugins/dovet/file/* immediately on upstream 200, enforces streaming backpressure on 32 MiB payload, forwards mid-stream aborts, and returns pre-header errors', async () => {
    const dataDir = makeDir('osmat-dovet-stream-data-');
    const wsDir = makeDir('osmat-dovet-stream-ws-');
    const gatedUuid = '33333333333333333333333333333333';
    const largeUuid = '44444444444444444444444444444444';
    const abortUuid = '55555555555555555555555555555555';
    const failUuid = '66666666666666666666666666666666';

    let releaseGatedSecondChunk!: () => void;
    const gatedSecondChunkReady = new Promise<void>((r) => { releaseGatedSecondChunk = r; });
    let upstreamFinished = false;
    let midStreamAborted = false;
    let resolveMidStreamAborted!: () => void;
    const midStreamAbortedReady = new Promise<void>((r) => { resolveMidStreamAborted = r; });

    const largeChunk = new Uint8Array(64 * 1024).fill(0x5a);
    const largeChunkCount = 512; // 32 MiB
    const largeTotalBytes = largeChunk.byteLength * largeChunkCount;
    let largePulledChunks = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      if (u.includes(`/file/${gatedUuid}`)) {
        const part1 = new TextEncoder().encode('FIRST-CHUNK-');
        const part2 = new TextEncoder().encode('SECOND-CHUNK');
        let stage = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (stage === 0) {
              stage = 1;
              controller.enqueue(part1);
              return;
            }
            if (stage === 1) {
              stage = 2;
              await gatedSecondChunkReady;
              controller.enqueue(part2);
              upstreamFinished = true;
              controller.close();
            }
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': String(part1.byteLength + part2.byteLength),
          },
        });
      }
      if (u.includes(`/file/${largeUuid}`)) {
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (largePulledChunks >= largeChunkCount) {
              controller.close();
              return;
            }
            largePulledChunks += 1;
            if (largePulledChunks % 16 === 0) await new Promise((r) => setImmediate(r));
            controller.enqueue(largeChunk);
          },
        });
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(largeTotalBytes),
          },
        });
      }
      if (u.includes(`/file/${abortUuid}`)) {
        init?.signal?.addEventListener('abort', () => {
          midStreamAborted = true;
          resolveMidStreamAborted();
        }, { once: true });
        let sentFirst = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array(4096).fill(0x41));
              return;
            }
            return new Promise(() => { /* stay open until client aborts */ });
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      if (u.includes(`/file/${failUuid}`)) {
        return new Response('missing file', { status: 404 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { port, url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, serverUrl: 'https://clip-stream.example.com', authCode: 'tok-stream' }),
    });

    // 1. Headers flush immediately on upstream 200 BEFORE upstream body completes
    const gatedBody = await new Promise<string>((resolveBody, rejectBody) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${gatedUuid}/stream.txt` },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(upstreamFinished).toBe(false);
          expect(res.headers['x-content-type-options']).toBe('nosniff');
          expect(res.headers['content-security-policy']).toContain('sandbox');
          expect(res.headers['referrer-policy']).toBe('no-referrer');
          expect(res.headers['cache-control']).toBe('private, no-store');
          expect(res.headers['content-length']).toBe('24');
          const parts: Buffer[] = [];
          res.on('data', (chunk: Buffer) => parts.push(chunk));
          res.on('end', () => resolveBody(Buffer.concat(parts).toString('utf8')));
          res.on('error', rejectBody);
          releaseGatedSecondChunk();
        },
      );
      req.on('error', rejectBody);
      req.end();
    });
    expect(gatedBody).toBe('FIRST-CHUNK-SECOND-CHUNK');
    expect(upstreamFinished).toBe(true);

    // 2. Streaming 32 MiB payload applies backpressure when downstream pauses and delivers exact byte count on resume
    let receivedLargeBytes = 0;
    let pulledWhilePaused = 0;
    let stalledWhilePaused = false;
    await new Promise<void>((resolveLarge, rejectLarge) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${largeUuid}/big-32m.bin` },
        async (res) => {
          try {
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-length']).toBe(String(largeTotalBytes));
            expect(res.headers['content-disposition']).toContain('attachment');
            res.pause();
            let prevPulled = -1;
            let stableTicks = 0;
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 25));
              if (largePulledChunks === prevPulled) {
                stableTicks += 1;
                if (stableTicks >= 2) break;
              } else {
                prevPulled = largePulledChunks;
                stableTicks = 0;
              }
            }
            pulledWhilePaused = largePulledChunks;
            stalledWhilePaused = stableTicks >= 2;
            res.on('data', (chunk: Buffer) => { receivedLargeBytes += chunk.byteLength; });
            res.on('end', resolveLarge);
            res.on('error', rejectLarge);
            res.resume();
          } catch (err) {
            rejectLarge(err);
          }
        },
      );
      req.on('error', rejectLarge);
      req.end();
    });
    expect(stalledWhilePaused).toBe(true);
    expect(pulledWhilePaused).toBeGreaterThan(0);
    expect(pulledWhilePaused).toBeLessThan(largeChunkCount);
    expect(receivedLargeBytes).toBe(largeTotalBytes);
    expect(largePulledChunks).toBe(largeChunkCount);

    // 3. Client disconnect mid-stream (after headers are sent) aborts upstream fetch
    await new Promise<void>((resolveAbort) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, method: 'GET', path: `/v1/plugins/dovet/file/${abortUuid}/hang.bin` },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.once('data', () => {
            req.destroy();
            resolveAbort();
          });
        },
      );
      req.on('error', () => { /* expected client destroy */ });
      req.end();
    });
    await midStreamAbortedReady;
    expect(midStreamAborted).toBe(true);

    // 4. Upstream error before headers returns structured JSON error
    const failRes = await fetch(`${url}/v1/plugins/dovet/file/${failUuid}/missing.bin`);
    expect(failRes.status).toBe(404);
    const failJson = (await failRes.json()) as { ok: boolean; code?: string };
    expect(failJson.ok).toBe(false);
    expect(failJson.code).toBe('DOVET_UPSTREAM_ERROR');
  });
});

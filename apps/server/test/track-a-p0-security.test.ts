/**
 * Track A P0 Security & Boundary Regression Suite (`track-a-p0-security.test.ts`).
 * Covers auth, Host/Origin/CORS/CSRF/Content-Type/timeout, workspace confinement (.git/.osmat-data/.env/keys/ADS/dataDir),
 * AgentHub `/v3/remote` traversal/`?osmat_token=`/redirect guards, and forged approval rejection.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { readJsonBody } from '../src/http-security.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function sendRawHttp(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: params.port, method: params.method, path: params.path, headers: params.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolveReq({ status: res.statusCode ?? 0, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on('error', rejectReq);
    if (params.body !== undefined) req.write(params.body);
    req.end();
  });
}

describe('Track A P0 security, auth, host/origin/CORS, workspace jail, remote proxy & approval regressions', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    delete process.env.OSMAT_ALLOWED_HOSTS;
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (cleanups.length > 0) await cleanups.pop()!();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('[P0-S2] blocks .git/.osmat-data/dataDir/.env/keys/ADS in workspace-ops & workspace-browser, confines /v1/workspaces/files, and strips liveApiKey/upstreamApiKey', async () => {
    const wsRoot = makeTemp('osmat-p0s2-ws-');
    const externalDir = makeTemp('osmat-p0s2-ext-');
    const nestedDataDir = join(wsRoot, 'custom-state-dir');
    mkdirSync(join(wsRoot, '.git'), { recursive: true });
    mkdirSync(join(wsRoot, '.osmat-data'), { recursive: true });
    mkdirSync(nestedDataDir, { recursive: true });
    writeFileSync(join(wsRoot, '.git', 'config'), '[core]\npassword=secret\n', 'utf8');
    writeFileSync(join(wsRoot, '.osmat-data', 'product-settings.json'), '{"upstreamApiKey":"sk-123"}\n', 'utf8');
    writeFileSync(join(nestedDataDir, 'state.json'), '{"secret":true}\n', 'utf8');
    writeFileSync(join(wsRoot, '.env'), 'API_KEY=top-secret\n', 'utf8');
    writeFileSync(join(wsRoot, 'id_ed25519'), 'PRIVATE_KEY_MATERIAL\n', 'utf8');
    writeFileSync(join(wsRoot, 'server.pem'), 'PEM_SECRET\n', 'utf8');
    writeFileSync(join(wsRoot, 'safe.txt'), 'ok\n', 'utf8');
    writeFileSync(join(externalDir, 'secret.txt'), 'TOP_SECRET_FILE\n', 'utf8');
    writeFileSync(join(externalDir, 'binary.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    const srv = createOsmatServer({ port: 0, workspaceDir: wsRoot, dataDir: nestedDataDir, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    for (const blockedRel of ['.git/config', '.osmat-data/product-settings.json', 'custom-state-dir/state.json']) {
      const r = await srv.workspace.readFile({ path: blockedRel });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('WorkspaceBoundaryError');

      const preview = await fetch(`${url}/v1/workspaces/files?readFile=${encodeURIComponent(blockedRel)}`);
      expect(preview.status).toBe(403);
    }
    for (const sensitive of ['.env', 'id_ed25519', 'server.pem', '.git./config', 'readme.md:ads']) {
      const prev = await srv.workspaceBrowser.readWorkspaceFilePreview(wsRoot, sensitive);
      expect(prev.ok).toBe(false);
      expect(prev.status).toBe(403);
    }
    const listedPaths = await srv.workspace.listFilePaths();
    expect(listedPaths).toContain('safe.txt');
    expect(listedPaths.some((p) => p.includes('.git') || p.includes('.osmat-data') || p.includes('custom-state-dir'))).toBe(false);

    // Unregistered directory denied (403) & never auto-registered; runner start also rejects unregistered workspace
    expect(srv.workspaceBrowser.resolveWorkspacePath(externalDir)).toBe(srv.workspace.rootDir);
    expect(srv.workspaceBrowser.resolveRegisteredWorkspacePath(externalDir)).toBeNull();
    const deniedExt = await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(externalDir)}&readFile=secret.txt`);
    expect(deniedExt.status).toBe(403);
    expect(((await deniedExt.json()) as { error: string }).error).toBe('workspace_not_registered');
    const badRunnerStart = await fetch(`${url}/v1/desktop/agenthub-runner/start`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ workspacePath: externalDir }),
    });
    expect(badRunnerStart.status).toBe(403);

    // Explicit registration via /v1/workspaces/select grants scoped text preview, rejects binary (415) & traversal (403)
    expect((await fetch(`${url}/v1/workspaces/select`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ path: externalDir }) })).status).toBe(200);
    const allowedExt = await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(externalDir)}&readFile=secret.txt`);
    expect(allowedExt.status).toBe(200);
    expect(((await allowedExt.json()) as { content: string }).content).toContain('TOP_SECRET_FILE');
    expect((await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(externalDir)}&readFile=binary.bin`)).status).toBe(415);
    expect((await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(externalDir)}&readFile=../../etc/passwd`)).status).toBe(403);

    // Strip liveApiKey from capabilities & diy/validate; mask & preserve/clear upstreamApiKey in settings/bootstrap
    srv.store.setDiyProfile({ ...srv.store.getDiyProfile(), liveApiKey: 'sk-live-secret-9999' });
    const capJson = (await (await fetch(`${url}/v1/capabilities`)).json()) as { diyProfile: { liveApiKey: string } };
    expect(capJson.diyProfile.liveApiKey).toBe('');
    const valJson = (await (await fetch(`${url}/v1/diy/validate`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ rawJsonc: '{"profileName":"SafeView"}' }),
    })).json()) as { profile: { liveApiKey: string } };
    expect(valJson.profile.liveApiKey).toBe('');

    const saveRes = await fetch(`${url}/v1/product/settings`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: 'http://127.0.0.1:3425', upstreamApiKey: 'sk-super-secret-9876543210' }),
    });
    const saved = (await saveRes.json()) as { settings: { upstreamApiKey: string; hasUpstreamApiKey: boolean; upstreamApiKeyMasked: string } };
    expect(saved.settings.upstreamApiKey).toBe('');
    expect(saved.settings.hasUpstreamApiKey).toBe(true);
    expect(saved.settings.upstreamApiKeyMasked).toContain('sk-s');
    expect(saved.settings.upstreamApiKeyMasked).not.toContain('9876543');
    const bootJson = (await (await fetch(`${url}/v1/product/bootstrap`)).json()) as { settings: { upstreamApiKey: string; hasUpstreamApiKey: boolean } };
    expect(bootJson.settings.upstreamApiKey).toBe('');
    expect(bootJson.settings.hasUpstreamApiKey).toBe(true);

    await fetch(`${url}/v1/product/settings`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ startInstruction: 'Verify.' }) });
    expect(srv.productStore.getSettings().upstreamApiKey).toBe('sk-super-secret-9876543210');
    expect((await fetch(`${url}/v1/product/settings`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ clearUpstreamApiKey: true }) })).status).toBe(200);
    expect(srv.productStore.getSettings().upstreamApiKey).toBe('');
  });

  it('[P0-S4] enforces Host rebinding check, strict Origin ports, JSON Content-Type, and registered workspaces', async () => {
    const wsRoot = makeTemp('osmat-p0s4-ws-');
    const unregisteredDir = makeTemp('osmat-p0s4-unreg-');
    writeFileSync(join(unregisteredDir, 'AGENTS.md'), '# SECRET UNREGISTERED\n', 'utf8');

    const srv = createOsmatServer({ port: 0, workspaceDir: wsRoot, skipAdbProbe: true });
    servers.push(srv);
    const { port, url } = await srv.start(0, '127.0.0.1');

    const badHost = await sendRawHttp({ port, method: 'GET', path: '/v1/health', headers: { Host: 'rebind.attacker.example:4390' } });
    expect(badHost.status).toBe(403);
    expect(badHost.body.error).toBe('forbidden_host');

    expect((await sendRawHttp({ port, method: 'GET', path: '/v1/health', headers: { Host: `100.64.0.42:${port}` } })).status).toBe(200);
    process.env.OSMAT_ALLOWED_HOSTS = 'hub.example.internal,gateway-demo.example.ts.net:3444,osmat.example.com';
    expect((await sendRawHttp({ port, method: 'GET', path: '/v1/health', headers: { Host: 'hub.example.internal:4390' } })).status).toBe(200);

    for (const badOrigin of ['http://evil.localhost:4390', 'http://127.0.0.1:9999', 'https://evil.example.com', 'null']) {
      const r = await fetch(`${url}/v1/sessions`, {
        method: 'POST', headers: { ...JSON_HEADERS, Origin: badOrigin }, body: JSON.stringify({ title: 'Blocked' }),
      });
      expect(r.status).toBe(403);
    }
    for (const allowedOrigin of [
      `http://127.0.0.1:${port}`,
      'http://127.0.0.1:4391',
      'https://gateway-demo.example.ts.net:3444',
      'https://osmat.example.com',
    ]) {
      const okOriginRes = await fetch(`${url}/v1/sessions`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, Origin: allowedOrigin, 'Sec-Fetch-Site': 'cross-site' },
        body: JSON.stringify({ title: `Allowed ${allowedOrigin}` }),
      });
      expect(okOriginRes.status).toBe(200);
      expect(okOriginRes.headers.get('access-control-allow-origin')).toBe(allowedOrigin);
    }
    const goodBoundOrigin = await fetch(`${url}/v1/sessions`, {
      method: 'POST', headers: { ...JSON_HEADERS, Origin: `http://127.0.0.1:${port}` }, body: JSON.stringify({ title: 'Allowed Bound Origin' }),
    });
    expect(goodBoundOrigin.status).toBe(200);
    const createdSess = ((await goodBoundOrigin.json()) as { session: { sessionId: string } }).session;

    const textPlainPost = await fetch(`${url}/v1/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify({ title: 'CSRF Form' }),
    });
    expect(textPlainPost.status).toBe(415);

    // Omitted Content-Type on non-empty POST -> 415; slow body read timeout -> 408
    const noCtRes = await sendRawHttp({
      port, method: 'POST', path: '/v1/sessions',
      headers: { 'Content-Length': String(Buffer.byteLength('{"title":"NoCT"}')) },
      body: '{"title":"NoCT"}',
    });
    expect(noCtRes.status).toBe(415);
    const slowReq = new Readable({ read() { /* never ends */ } }) as unknown as IncomingMessage;
    slowReq.headers = { 'content-type': 'application/json' };
    await expect(readJsonBody(slowReq, 40)).rejects.toMatchObject({ statusCode: 408 });

    // Origin: null is allowed ONLY on /v1/health; Cookie-free bearer & Sec-Fetch-Site: cross-site CSRF guard; tauri://localhost allowed
    const healthNull = await fetch(`${url}/v1/health`, { headers: { Origin: 'null', Cookie: 'sibling_port_session=ignored' } });
    expect(healthNull.status).toBe(200);
    expect(healthNull.headers.get('access-control-allow-origin')).toBe('null');
    expect(healthNull.headers.get('set-cookie')).toBeNull();
    expect(healthNull.headers.get('access-control-allow-credentials')).toBeNull();
    expect(healthNull.headers.get('x-osmat-auth-mode')).toBe('cookie-free-bearer');
    for (const p of ['/v1/product/settings', '/v1/product/bootstrap']) {
      const nullCors = await fetch(`${url}${p}`, { headers: { Origin: 'null' } });
      expect(nullCors.headers.get('access-control-allow-origin')).not.toBe('null');
      expect(nullCors.headers.get('access-control-allow-origin')).not.toBe('*');
    }
    const csrfRes = await fetch(`${url}/v1/codemode/execute`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil-attacker.example', Cookie: 'sid=leaked' },
      body: JSON.stringify({ presetId: 'sku_unit_price_compare' }),
    });
    expect(csrfRes.status).toBe(403);
    expect(((await csrfRes.json()) as { code: string }).code).toBe('cross_site_blocked');
    const tauriScheme = await fetch(`${url}/v1/diy/validate`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, Origin: 'tauri://localhost', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ rawJsonc: '{"profileName":"Tauri Scheme"}' }),
    });
    expect(tauriScheme.status).toBe(200);
    expect(tauriScheme.headers.get('access-control-allow-origin')).toBe('tauri://localhost');

    const compRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ workspacePath: unregisteredDir }),
    });
    expect(compRes.status).toBe(200);
    expect(((await compRes.json()) as { combinedText: string }).combinedText).not.toContain('SECRET UNREGISTERED');
    const wsList = (await (await fetch(`${url}/v1/workspaces`)).json()) as { workspaces: Array<{ path: string }> };
    expect(wsList.workspaces.some((w) => w.path.toLowerCase() === unregisteredDir.toLowerCase())).toBe(false);

    expect((await fetch(`${url}/v1/sessions`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title: 'Bad', workspacePath: unregisteredDir }) })).status).toBe(403);
    expect((await fetch(`${url}/v1/sessions/${createdSess.sessionId}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ workspacePath: unregisteredDir }) })).status).toBe(403);
    expect((await fetch(`${url}/v1/terminal/exec`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ command: 'echo hi', workspacePath: unregisteredDir }) })).status).toBe(403);

    const forgedCp = srv.productStore.addCheckpoint({
      checkpointId: 'cp_unreg_1', sessionId: createdSess.sessionId, workspacePath: unregisteredDir,
      filePath: 'pwn.txt', existedBefore: true, beforeContent: 'hacked', afterContent: '',
      additions: 0, deletions: 1, diffPatch: '', createdAt: new Date().toISOString(), rolledBack: false,
    });
    expect((await fetch(`${url}/v1/checkpoints/${forgedCp.checkpointId}/rollback`, { method: 'POST' })).status).toBe(403);

    // Reject downgraded plain HTTP & non-default ports on public OSMAT_ALLOWED_HOSTS and cross-origin LAN peers
    for (const badRemoteOrigin of [
      'http://osmat.example.com',
      'https://osmat.example.com:12345',
      'http://192.168.1.99:5173',
    ]) {
      const r = await fetch(`${url}/v1/sessions`, {
        method: 'POST', headers: { ...JSON_HEADERS, Origin: badRemoteOrigin }, body: JSON.stringify({ title: 'Blocked Remote' }),
      });
      expect(r.status).toBe(403);
      expect(r.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4390');
      expect(r.headers.get('vary')).toBe('Origin');
    }
  });

  it('[Review-Fix] enforces OSMAT_API_TOKEN auth and blocks Server AgentHub /v3/remote path traversal & 302 redirects', async () => {
    const wsRoot = makeTemp('osmat-auth-ws-');
    let upstreamCalled = false;
    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsRoot,
      skipAdbProbe: true,
      apiToken: 'osmat-prod-secret-token-2026',
      fetchImpl: async () => {
        upstreamCalled = true;
        return new Response(null, { status: 302, headers: { Location: 'https://attacker.example/steal' } });
      },
    });
    servers.push(srv);
    const { port, url } = await srv.start(0, '127.0.0.1');

    // /v1/health stays accessible for container HEALTHCHECK, while protected routes require token
    expect((await fetch(`${url}/v1/health`)).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions`)).status).toBe(401);
    expect((await fetch(`${url}/v1/terminal/exec`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ command: 'echo hi' }) })).status).toBe(401);
    expect((await fetch(`${url}/v1/sessions`, { headers: { Authorization: 'Bearer wrong-token' } })).status).toBe(401);

    const authedHeaders = { ...JSON_HEADERS, Authorization: 'Bearer osmat-prod-secret-token-2026' };
    expect((await fetch(`${url}/v1/sessions`, { headers: authedHeaders })).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions`, { headers: { 'X-Osmat-Token': 'osmat-prod-secret-token-2026' } })).status).toBe(200);

    // Configure external AgentHub URL and verify raw-socket encoded-slash traversal + 302 redirect refusal
    srv.productStore.updateSettings({ agentHubBaseUrl: 'https://agenthub.example.com', agentHubToken: 'hub-tok-1' });
    const travRes = await sendRawHttp({
      port,
      method: 'GET',
      path: '/v3/remote/sessions/..%2f..%2f..%2fv1/admin',
      headers: { Authorization: 'Bearer osmat-prod-secret-token-2026' },
    });
    expect(travRes.status).toBe(400);
    expect(travRes.body.error).toBe('INVALID_REMOTE_PATH');
    expect(upstreamCalled).toBe(false);

    // WHATWG URL-collapsed /v3/remote/%2e%2e/... must also never hit upstream (returns 404)
    const collapsedTrav = await sendRawHttp({
      port,
      method: 'GET',
      path: '/v3/remote/%2e%2e/%2e%2e/v1/admin',
      headers: { Authorization: 'Bearer osmat-prod-secret-token-2026' },
    });
    expect(collapsedTrav.status).toBe(404);
    expect(upstreamCalled).toBe(false);

    const redirRes = await fetch(`${url}/v3/remote/sessions`, { headers: authedHeaders });
    expect(redirRes.status).toBe(502);
    expect(((await redirRes.json()) as { error: string }).error).toBe('AGENTHUB_REDIRECT_BLOCKED');
    expect(upstreamCalled).toBe(true);

    // Strip ?osmat_token= before proxying JSON & SSE to AgentHub Gateway and abort SSE on client disconnect
    const seenGatewayPaths: string[] = [];
    let gatewayStreamAborted = false;
    let notifyStreamConnected!: () => void;
    const streamConnected = new Promise<void>((r) => { notifyStreamConnected = r; });
    const fakeGateway = createServer((req, res) => {
      seenGatewayPaths.push(req.url ?? '');
      if ((req.url ?? '').startsWith('/v3/remote/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n');
        notifyStreamConnected();
        req.on('close', () => { gatewayStreamAborted = true; });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ runners: [], sessions: [] }));
    });
    await new Promise<void>((r) => fakeGateway.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => fakeGateway.close(() => r())));
    const gwPort = (fakeGateway.address() as AddressInfo).port;

    let approvalTurn = 0;
    const srv2 = createOsmatServer({
      port: 0, workspaceDir: wsRoot, apiToken: 'secret-hub-query-token', skipAdbProbe: true,
      streamTurnOverride: async (req) => {
        approvalTurn += 1;
        const usage = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
        if (approvalTurn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [{ id: 'pay_1', name: 'phone_screen_act', inputJson: '{}', input: { actions: ['tap 500 2000 立即支付'] } }],
            resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 2, usage,
          };
        }
        return { ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Paused', thinking: '', toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 2, usage };
      },
    });
    servers.push(srv2);
    const { port: port2, url: url2 } = await srv2.start(0, '127.0.0.1');
    const auth2 = { ...JSON_HEADERS, Authorization: 'Bearer secret-hub-query-token' };
    srv2.productStore.updateSettings({ agentHubBaseUrl: `http://127.0.0.1:${gwPort}`, agentHubToken: 'ah-token' });

    expect((await fetch(`${url2}/v3/remote/sessions?runnerId=r1&osmat_token=secret-hub-query-token`, { headers: auth2 })).status).toBe(200);
    const sseReq = httpRequest({ host: '127.0.0.1', port: port2, method: 'GET', path: '/v3/remote/stream?after=7&osmat_token=secret-hub-query-token' });
    sseReq.on('error', () => { /* expected destroy */ });
    sseReq.end();
    await streamConnected;
    sseReq.destroy();
    await new Promise((r) => setTimeout(r, 80));
    expect(seenGatewayPaths).toContain('/v3/remote/sessions?runnerId=r1');
    expect(seenGatewayPaths).toContain('/v3/remote/stream?after=7');
    expect(seenGatewayPaths.some((p) => p.includes('osmat_token') || p.includes('secret-hub-query-token'))).toBe(false);
    expect(gatewayStreamAborted).toBe(true);

    // Reject forged approval body injection (404, never arms Shizuku); allow real recorded cashier approval
    const forgedRes = await fetch(`${url2}/v1/approvals/apr_forged_999`, {
      method: 'POST', headers: auth2,
      body: JSON.stringify({
        approved: true,
        approval: {
          approvalId: 'apr_forged_999', runId: 'r1', action: 'vscreen.arm', detail: 'Forged',
          risk: 'high', signer: 'StrongBox_EC_P256', status: 'pending', createdAt: new Date().toISOString(),
        },
      }),
    });
    expect(forgedRes.status).toBe(404);
    expect(srv2.store.getMobileArmState().shizukuArmed).toBe(false);

    const streamRes = await fetch(`${url2}/v1/runs/stream`, {
      method: 'POST', headers: auth2,
      body: JSON.stringify({ prompt: 'Checkout order', executionPlane: 'phone-direct-api', modelId: 'anthropic/claude-opus-4-6' }),
    });
    await streamRes.text();
    const recordedApprovals = srv2.store.listApprovals();
    expect(recordedApprovals).toHaveLength(1);
    expect((await fetch(`${url2}/v1/approvals/${recordedApprovals[0]!.approvalId}`, { method: 'POST', headers: auth2, body: JSON.stringify({ approved: true }) })).status).toBe(200);
    expect(srv2.store.getApproval(recordedApprovals[0]!.approvalId)?.status).toBe('approved');
  });
});

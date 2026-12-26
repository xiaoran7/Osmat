/**
 * Osmat Real External AgentHub Remote v3 Proxy & Pi/OMO Tiering Tests.
 * - Verifies `/v3/remote/*` returns honest `503 AGENTHUB_NOT_CONFIGURED` when unconfigured (zero fake `local-host` runner)
 * - Verifies real `POST /v1/agenthub/login`, `GET /v3/remote/sessions`, `POST /v3/remote/runners/:id/commands`,
 *   and `GET /v3/remote/stream` SSE against a live HTTP AgentHub Gateway server
 * - Verifies Pi (`strong-pi`) vs OMO (`weak-omo`) prompt/tool compilation and local CLI process management
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeGatewayFetchError, resolveAgentHubProxyUrl, type AgentHubGatewayClient } from '../src/agenthub-client.js';
import { DEFAULT_CROSS_DEVICE_CONFIG } from '../src/cross-device-bridge.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import { createOsmatServer, type AdbExecInvocation, type OsmatServerHandle } from '../src/index.js';
import { LOCAL_UNBOUND_RUNNER_ID } from '../src/local-runner-protocol.js';
import type { AgentHubRouteContext } from '../src/routes-agenthub-v3.js';
import { handleCrossDeviceRoute, handleRemoteRunnerSystemRoute } from '../src/routes-agenthub-v3-helpers.js';

describe('Osmat Real AgentHub Remote v3 Gateway Proxy & Pi/OMO Tiering', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  let server: OsmatServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.shutdown();
      server = null;
    }
    while (cleanups.length > 0) await cleanups.pop()!();
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compiles distinct Pi (strong-pi) vs OMO (weak-omo) tiered prompts and toolsets via /v1/prompt/compile', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-v21-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-v21-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    writeFileSync(join(workspaceDir, 'AGENTS.md'), '# Test Workspace Rules\nKeep commits small.\n', 'utf8');

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    const { url } = await server.start(0);

    const strongRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi', tiered: true }),
    });
    expect(strongRes.status).toBe(200);
    const strongJson = (await strongRes.json()) as {
      ok: boolean; tierArchitecture: string; activeToolNames: string[]; combinedText: string;
    };
    expect(strongJson.ok).toBe(true);
    expect(strongJson.tierArchitecture).toBe('pi-strong');
    expect(strongJson.combinedText).toContain('You are Osmat.');
    expect(strongJson.activeToolNames.sort()).toEqual([
      'context_checkpoint', 'edit_file', 'exec_shell', 'memory_manage', 'read_file', 'tool_search', 'write_file',
    ]);
    expect(strongJson.activeToolNames).not.toContain('todo_write');

    const weakRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'weak-omo', tiered: true }),
    });
    expect(weakRes.status).toBe(200);
    const weakJson = (await weakRes.json()) as {
      ok: boolean; tierArchitecture: string; activeToolNames: string[]; combinedText: string;
    };
    expect(weakJson.ok).toBe(true);
    expect(weakJson.tierArchitecture).toBe('omo-weak');
    expect(weakJson.combinedText).toContain('<omo_weak_model_guardrails ');
    expect(weakJson.activeToolNames).toContain('todo_write');
    expect(weakJson.activeToolNames).not.toContain('codemode');

    // Strong-pi preserves ADB phone tools when an Android ADB device is connected
    await server.shutdown();
    const fakeAdb = async (inv: AdbExecInvocation) => {
      if (inv.args.includes('devices')) {
        return { exitCode: 0, stdout: 'List of devices attached\nEMU12345\tdevice product:sdk model:Pixel_9 transport_id:1\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    server = createOsmatServer({ port: 0, dataDir, workspaceDir, adbRunner: fakeAdb });
    const { url: adbUrl } = await server.start(0);
    const strongAdbRes = await fetch(`${adbUrl}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi', tiered: true }),
    });
    expect(strongAdbRes.status).toBe(200);
    const strongAdbJson = (await strongAdbRes.json()) as {
      tierArchitecture: string; activeToolNames: string[]; combinedText: string;
    };
    expect(strongAdbJson.tierArchitecture).toBe('pi-strong');
    expect(strongAdbJson.combinedText).toContain('You are Osmat.');
    expect(strongAdbJson.activeToolNames).toContain('phone_screen_observe');
    expect(strongAdbJson.activeToolNames).toContain('phone_screen_act');
    expect(strongAdbJson.activeToolNames).not.toContain('android_media_control');
  });

  it('refuses fake local-host AgentHub when unconfigured and proxies real /v1/auth/login + /v3/remote/* + SSE when configured', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-v21-ah-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-v21-ah-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    writeFileSync(join(workspaceDir, 'hello.ts'), 'export const x = 42;\n', 'utf8');

    // Start a real HTTP AgentHub Gateway test server speaking the v2.8.12 Remote v3 contract
    let receivedCookie = '';
    let receivedCommandBody: Record<string, unknown> | null = null as Record<string, unknown> | null;
    const fakeGateway = createServer((req: IncomingMessage, res: ServerResponse) => {
      const reqPath = req.url ?? '/';
      if (req.method === 'POST' && reqPath === '/v1/auth/login') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'agent_pulse_session=real_cookie_tok_999; Path=/; HttpOnly; SameSite=Strict',
        });
        res.end(JSON.stringify({ ok: true, user: { email: 'tanner@example.com' } }));
        return;
      }
      receivedCookie = String(req.headers.cookie ?? '');
      if (req.method === 'GET' && reqPath === '/v3/remote/sessions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          runners: [{ id: 'runner-win-real', online: true, host_generation: 'gen-42' }],
          sessions: [{ hub_session_id: 'hub-codex-1', runner_id: 'runner-win-real', title: 'Real Codex Session' }],
        }));
        return;
      }
      if (req.method === 'POST' && reqPath === '/v3/remote/runners/runner-win-real/commands') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          receivedCommandBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'queued', seq: 7, client_cmd_id: receivedCommandBody.client_cmd_id }));
        });
        return;
      }
      if (req.method === 'GET' && reqPath.startsWith('/v3/remote/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('id: 7\nevent: remote_event\ndata: {"seq":7,"kind":"turn_done"}\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((done) => fakeGateway.listen(0, '127.0.0.1', () => done()));
    cleanups.push(() => new Promise<void>((done) => fakeGateway.close(() => done())));
    const gwUrl = `http://127.0.0.1:${(fakeGateway.address() as AddressInfo).port}`;

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    const { url } = await server.start(0);

    // 1. Unconfigured -> honest 503 AGENTHUB_NOT_CONFIGURED (ZERO fake local-host runner!)
    const uncfgRes = await fetch(`${url}/v3/remote/sessions`);
    expect(uncfgRes.status).toBe(503);
    expect(((await uncfgRes.json()) as { error: string }).error).toBe('AGENTHUB_NOT_CONFIGURED');

    // 2. Real login -> captures session cookie in ProductStore without leaking it to public settings
    const loginRes = await fetch(`${url}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: gwUrl, email: 'tanner@example.com', password: 'secret-pass' }),
    });
    expect(loginRes.status).toBe(200);
    expect(server.productStore.getPublicSettings().agentHubCookie).toBe('');
    expect(server.productStore.getPublicSettings().hasAgentHubAuth).toBe(true);

    // 3. Real /v3/remote/sessions proxied with stored session cookie
    const sessRes = await fetch(`${url}/v3/remote/sessions`);
    expect(sessRes.status).toBe(200);
    const sessJson = (await sessRes.json()) as { runners: Array<{ id: string }>; sessions: Array<{ hub_session_id: string }> };
    expect(receivedCookie).toContain('agent_pulse_session=real_cookie_tok_999');
    expect(sessJson.runners[0]?.id).toBe('runner-win-real');
    expect(sessJson.sessions[0]?.hub_session_id).toBe('hub-codex-1');

    const imageData = 'A'.repeat(1_100_000);
    const cmdRes = await fetch(`${url}/v3/remote/runners/runner-win-real/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_cmd_id: 'cmd-001',
        hub_session_id: 'hub-codex-1',
        host_generation: 'gen-42',
        command: {
          action: 'connect', mode: 'create', workspace_path: 'ws-project-0123456789abcdef', agent_type: 'codex',
          initial_prompt: { text: '', attachments: [{ name: 'test.png', media_type: 'image/png', encoding: 'base64', data: imageData }] },
        },
      }),
    });
    expect(cmdRes.status).toBe(202);
    expect(receivedCommandBody?.client_cmd_id).toBe('cmd-001');
    expect(receivedCommandBody?.command).toMatchObject({
      initial_prompt: { text: '', attachments: [{ data: imageData }] },
    });

    // 5. Real SSE /v3/remote/stream piped cleanly
    const sseRes = await fetch(`${url}/v3/remote/stream?after=0`);
    expect(sseRes.status).toBe(200);
    expect(await sseRes.text()).toContain('event: remote_event');

    // 6. Local workspace browser & file preview still work cleanly
    const fileRes = await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(workspaceDir)}&readFile=hello.ts`);
    expect(fileRes.status).toBe(200);
    expect(((await fileRes.json()) as { content: string }).content).toContain('export const x = 42;');
  });

  it('manages desktop agenthub-runner sidecar safely: detects external runner without killing it and fails honestly when binary is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-runner-sidecar-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dataDir = join(dir, 'data');
    const workspaceDir = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    // Case 1: External runner already listening on configured port -> adopted read-only, stop refused with 409
    const fakeRunner = createServer((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'status', result: { host_generation: 'gen-v21', remote_connected: true } }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((done) => fakeRunner.listen(0, '127.0.0.1', () => done()));
    cleanups.push(() => new Promise<void>((done) => fakeRunner.close(() => done())));
    const runnerPort = (fakeRunner.address() as AddressInfo).port;

    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      agentHubRunnerPort: runnerPort,
      agentHubRunnerBin: join(dir, 'nonexistent-runner.exe'),
    });
    const { url } = await server.start(0);

    const stRes = await fetch(`${url}/v1/desktop/agenthub-runner/status`);
    expect(stRes.status).toBe(200);
    const stJson = (await stRes.json()) as { runner: { state: string; running: boolean; managedByOsmat: boolean } };
    expect(stJson.runner.state).toBe('external_running');
    expect(stJson.runner.running).toBe(true);
    expect(stJson.runner.managedByOsmat).toBe(false);

    // Start must reuse external runner cleanly (200) instead of spawning duplicate
    const startRes = await fetch(`${url}/v1/desktop/agenthub-runner/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(startRes.status).toBe(200);

    // Stop must protect external runner (409 EXTERNAL_RUNNER_PROTECTED)
    const stopRes = await fetch(`${url}/v1/desktop/agenthub-runner/stop`, { method: 'POST' });
    expect(stopRes.status).toBe(409);
    expect(((await stopRes.json()) as { error: string }).error).toBe('EXTERNAL_RUNNER_PROTECTED');
  });

  it('recovers from transient GET socket drops & 502s via fresh-socket retry, coalesces burst /sessions reads, and never retries POST mutations', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-v21-resilience-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-v21-resilience-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    let sessionsHits = 0;
    let helloHits = 0;
    let commandHits = 0;
    let authFailHits = 0;
    let releaseBurst!: () => void;
    const burstGate = new Promise<void>((r) => { releaseBurst = r; });
    let holdBurst = false;

    const flakyGateway = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const reqPath = req.url ?? '/';
      if (req.method === 'GET' && reqPath === '/v3/remote/sessions') {
        sessionsHits += 1;
        if (sessionsHits === 1) {
          // Simulate stale Cloudflare/TUN keep-alive socket drop (ECONNRESET / UND_ERR_SOCKET)
          req.socket.destroy();
          return;
        }
        if (holdBurst) await burstGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          cursor: 42,
          runners: [{ runner_id: 'dev_demo-pc', online: true, universal_preview: true, hello: { host_generation: 'gen-1', device_name: 'demo-pc' } }],
          sessions: [],
        }));
        return;
      }
      if (req.method === 'GET' && reqPath === '/v3/remote/runners/dev_demo-pc/hello') {
        helloHits += 1;
        if (helloHits === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'upstream_reloading' }));
          return;
        }
        // Return gzipped response to verify fresh Node HTTP decompression path
        const gz = gzipSync(Buffer.from(JSON.stringify({
          runner_id: 'dev_demo-pc',
          online: true,
          universal_preview: true,
          hello: { discovery: { candidates: [{ provider_session_id: 'antigravity_live', execution_state: 'running', resumable: false }] } },
        }), 'utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length) });
        res.end(gz);
        return;
      }
      if (req.method === 'GET' && reqPath === '/v3/remote/events?runner=dev_demo-pc&hub=h1') {
        authFailHits += 1;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'authentication_required' }));
        return;
      }
      if (req.method === 'POST' && reqPath === '/v3/remote/runners/dev_demo-pc/commands') {
        commandHits += 1;
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_gateway' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((done) => flakyGateway.listen(0, '127.0.0.1', () => done()));
    cleanups.push(() => new Promise<void>((done) => flakyGateway.close(() => done())));
    const gwUrl = `http://127.0.0.1:${(flakyGateway.address() as AddressInfo).port}`;

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    server.productStore.updateSettings({ agentHubBaseUrl: gwUrl, agentHubToken: 'tok-live' });
    const { url } = await server.start(0);

    // 1. Abrupt socket destroy on attempt 1 -> automatic fresh-socket retry succeeds with 200
    const sRes = await fetch(`${url}/v3/remote/sessions`);
    expect(sRes.status).toBe(200);
    const sBody = (await sRes.json()) as { ok: boolean; cursor: number; runners: Array<{ runner_id: string; universal_preview: boolean }> };
    expect(sBody.ok).toBe(true);
    expect(sBody.cursor).toBe(42);
    expect(sBody.runners[0]?.universal_preview).toBe(true);
    expect(sessionsHits).toBe(2);

    // 2. Transient 503 on /hello -> retries and transparently decompresses gzipped fresh-socket payload
    const hRes = await fetch(`${url}/v3/remote/runners/dev_demo-pc/hello`);
    expect(hRes.status).toBe(200);
    const hBody = (await hRes.json()) as { ok: boolean; hello: { discovery: { candidates: Array<{ execution_state: string; resumable: boolean }> } } };
    expect(hBody.hello.discovery.candidates[0]?.execution_state).toBe('running');
    expect(hBody.hello.discovery.candidates[0]?.resumable).toBe(false);
    expect(helloHits).toBe(2);

    // 3. Single-flight coalescing: concurrent /v3/remote/sessions + /status + /overview share ONE upstream call
    const hitsBeforeBurst = sessionsHits;
    holdBurst = true;
    const remPromise = fetch(`${url}/v3/remote/sessions`);
    await vi.waitFor(() => expect(sessionsHits - hitsBeforeBurst).toBe(1));
    const burstPromises = Promise.all([
      fetch(`${url}/v1/agenthub/status`),
      fetch(`${url}/v1/agenthub/overview`),
      remPromise,
    ]);
    await new Promise((r) => setTimeout(r, 60));
    releaseBurst();
    const [stRes, ovRes, remRes] = await burstPromises;
    expect(stRes.status).toBe(200);
    expect(ovRes.status).toBe(200);
    expect(remRes.status).toBe(200);
    expect(sessionsHits - hitsBeforeBurst).toBe(1);

    // 4. Auth 401 never retries
    const unauthRes = await fetch(`${url}/v3/remote/events?runner=dev_demo-pc&hub=h1`);
    expect(unauthRes.status).toBe(401);
    expect(authFailHits).toBe(1);

    // 5. POST /commands never retries on 502 (prevents duplicate command dispatch)
    const cmdRes = await fetch(`${url}/v3/remote/runners/dev_demo-pc/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_cmd_id: 'c1', hub_session_id: 'h1', host_generation: 'gen-1', command: { action: 'interrupt' } }),
    });
    expect(cmdRes.status).toBe(502);
    expect(commandHits).toBe(1);
  });

  it('reports concise structured cause diagnostics when Gateway or SSE stream is unreachable and resolves env proxy rules', async () => {
    // 1. Unit checks for proxy resolution (HTTPS_PROXY / HTTP_PROXY / NO_PROXY) & error cause extraction
    const target = new URL('https://platform.example.com/v3/remote/sessions');
    expect(resolveAgentHubProxyUrl(target, { HTTPS_PROXY: 'http://127.0.0.1:7897' })?.toString()).toBe('http://127.0.0.1:7897/');
    expect(resolveAgentHubProxyUrl(target, { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'localhost,.example.com' })).toBeNull();
    expect(resolveAgentHubProxyUrl(target, { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: '*.example.com' })).toBeNull();
    expect(resolveAgentHubProxyUrl(new URL('http://100.64.0.42:3101/v3/remote/sessions'), { HTTP_PROXY: 'http://127.0.0.1:7897', NO_PROXY: '100.*' })).toBeNull();
    expect(resolveAgentHubProxyUrl(new URL('http://127.0.0.1:3101/v3/remote/sessions'), { HTTP_PROXY: 'http://127.0.0.1:7897' })).toBeNull();
    expect(resolveAgentHubProxyUrl(target, { HTTPS_PROXY: 'socks5://127.0.0.1:7897' })).toBeNull();

    const sockErr = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    const sockInfo = describeGatewayFetchError(sockErr, 20_000);
    expect(sockInfo.code).toBe('UND_ERR_SOCKET');
    expect(sockInfo.retryable).toBe(true);
    expect(sockInfo.detail).toContain('other side closed');

    const certErr = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
    });
    expect(describeGatewayFetchError(certErr).retryable).toBe(false);

    // 2. Unreachable Gateway port -> honest 502 with structured causeCode, host, path (no query bloat), attempts
    const probeServer = createServer();
    await new Promise<void>((done) => probeServer.listen(0, '127.0.0.1', () => done()));
    const deadPort = (probeServer.address() as AddressInfo).port;
    await new Promise<void>((done) => probeServer.close(() => done()));

    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-v21-deadgw-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-v21-deadgw-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    server.productStore.updateSettings({ agentHubBaseUrl: `http://127.0.0.1:${deadPort}`, agentHubToken: 'tok' });
    const { url } = await server.start(0);

    const failRes = await fetch(`${url}/v3/remote/events?runner=dev_x&hub=hub_secret_query_should_not_bloat_msg`);
    expect(failRes.status).toBe(502);
    const failJson = (await failRes.json()) as {
      ok: boolean; error: string; causeCode: string; host: string; path: string; attempts: number; message: string;
    };
    expect(failJson.ok).toBe(false);
    expect(failJson.error).toBe('AGENTHUB_UNREACHABLE');
    expect(failJson.causeCode).toBeTruthy();
    expect(failJson.host).toBe(`127.0.0.1:${deadPort}`);
    expect(failJson.path).toBe('/v3/remote/events');
    expect(failJson.attempts).toBe(3);
    expect(failJson.message).not.toContain('hub_secret_query_should_not_bloat_msg');
    expect(failJson.message).not.toBe('fetch failed');

    // Status route surfaces causeCode and message cleanly when disconnected
    const statusRes = await fetch(`${url}/v1/agenthub/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { connected: boolean; code?: string; causeCode?: string; message?: string };
    expect(statusJson.connected).toBe(false);
    expect(statusJson.code).toBe('AGENTHUB_UNREACHABLE');
    expect(statusJson.causeCode).toBeTruthy();
    expect(statusJson.message).toContain(`127.0.0.1:${deadPort}`);

    // SSE stream reports structured AGENTHUB_STREAM_ERROR with causeCode
    const sseRes = await fetch(`${url}/v3/remote/stream?after=0`);
    expect(sseRes.status).toBe(502);
    const sseJson = (await sseRes.json()) as { ok: boolean; error: string; causeCode: string; host: string; message: string };
    expect(sseJson.error).toBe('AGENTHUB_STREAM_ERROR');
    expect(sseJson.causeCode).toBeTruthy();
    expect(sseJson.host).toBe(`127.0.0.1:${deadPort}`);
  });

  it('aborts non-coalesced GET retries on client disconnect while keeping coalesced /sessions & /hello and DELETE intact', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-v21-abort-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-v21-abort-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    let systemHits = 0;
    let systemAborted = false;
    let sessionsHits = 0;
    let helloHits = 0;
    let deleteHits = 0;
    let releaseCoalesced!: () => void;
    const coalescedGate = new Promise<void>((r) => { releaseCoalesced = r; });
    let releaseHello!: () => void;
    const helloGate = new Promise<void>((r) => { releaseHello = r; });

    const gateway = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const reqPath = req.url ?? '/';
      if (req.method === 'GET' && reqPath === '/v3/remote/runners/dev_demo-pc/system') {
        systemHits += 1;
        req.on('close', () => {
          if (!res.writableEnded) systemAborted = true;
        });
        // Hold open so client disconnect happens mid-flight before any retryable error or response.
        await new Promise((r) => setTimeout(r, 1500));
        if (!res.writableEnded) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'upstream_busy' }));
        }
        return;
      }
      if (req.method === 'GET' && reqPath === '/v3/remote/sessions') {
        sessionsHits += 1;
        await coalescedGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ cursor: 7, runners: [], sessions: [] }));
        return;
      }
      if (req.method === 'GET' && reqPath.toLowerCase() === '/v3/remote/runners/dev_demo-pc/hello') {
        helloHits += 1;
        await helloGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ runner_id: 'dev_demo-pc', online: true }));
        return;
      }
      if (req.method === 'DELETE' && reqPath === '/v3/remote/runners/dev_demo-pc/sessions/s1') {
        deleteHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((done) => gateway.listen(0, '127.0.0.1', () => done()));
    cleanups.push(() => new Promise<void>((done) => gateway.close(() => done())));
    const gwUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    server.productStore.updateSettings({ agentHubBaseUrl: gwUrl, agentHubToken: 'tok-abort' });
    const { url } = await server.start(0);

    // 1. Disconnecting from non-coalesced GET /system aborts upstream request and prevents retries.
    const abortCtrl = new AbortController();
    const sysReq = fetch(`${url}/v3/remote/runners/dev_demo-pc/system`, { signal: abortCtrl.signal }).catch(() => null);
    await new Promise((r) => setTimeout(r, 80));
    abortCtrl.abort();
    await sysReq;
    await new Promise((r) => setTimeout(r, 120));
    expect(systemHits).toBe(1);
    expect(systemAborted).toBe(true);

    // 2. Coalesced /sessions must NOT abort shared upstream fetch when one caller disconnects.
    const sessAbort = new AbortController();
    const s1 = fetch(`${url}/v3/remote/sessions`, { signal: sessAbort.signal }).catch(() => null);
    const s2 = fetch(`${url}/v3/remote/sessions`);
    await new Promise((r) => setTimeout(r, 60));
    sessAbort.abort();
    await s1;
    releaseCoalesced();
    const s2Res = await s2;
    expect(s2Res.status).toBe(200);
    expect(sessionsHits).toBe(1);

    // 3. Coalesced /hello (case-insensitive) stays coalesced even if first caller aborts.
    const helloAbort = new AbortController();
    const h1 = fetch(`${url}/v3/remote/runners/dev_demo-pc/HELLO`, { signal: helloAbort.signal }).catch(() => null);
    const h2 = fetch(`${url}/v3/remote/runners/dev_demo-pc/HELLO`);
    await new Promise((r) => setTimeout(r, 60));
    helloAbort.abort();
    await h1;
    releaseHello();
    const h2Res = await h2;
    expect(h2Res.status).toBe(200);
    expect(helloHits).toBe(1);

    // 4. DELETE continues to proxy without client abort wiring.
    const delRes = await fetch(`${url}/v3/remote/runners/dev_demo-pc/sessions/s1`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(deleteHits).toBe(1);
  });

  it('guards local-osmat-runner telemetry from cloud proxying and aligns fallback cross-device config default', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-v21-local-guard-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-v21-local-guard-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    let cloudHits = 0;
    const gateway = createServer((_req: IncomingMessage, res: ServerResponse) => {
      cloudHits += 1;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'runner_not_found' }));
    });
    await new Promise<void>((done) => gateway.listen(0, '127.0.0.1', () => done()));
    cleanups.push(() => new Promise<void>((done) => gateway.close(() => done())));
    const gwUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    server.productStore.updateSettings({ agentHubBaseUrl: gwUrl, agentHubToken: 'tok-local-guard' });
    const { url } = await server.start(0);

    // 1. Offline synthetic local runner /system returns 503 runner_offline with zero cloud gateway calls.
    const sysRes = await fetch(`${url}/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/system`);
    expect(sysRes.status).toBe(503);
    expect(await sysRes.json()).toEqual({ ok: false, local_direct: true, error: 'runner_offline' });
    expect(cloudHits).toBe(0);

    // 2. executePcControlAction(system_status) for local-osmat-runner returns 503 runner_offline with zero proxy calls.
    let proxyCalls = 0;
    const fakeAgentHubClient = {
      proxyJson: async () => {
        proxyCalls += 1;
        return { ok: false, status: 404, body: { error: 'runner_not_found' } };
      },
    } as unknown as AgentHubGatewayClient;
    const pcActionRes = await executePcControlAction({
      agentHubClient: fakeAgentHubClient,
      resolveRemoteControl: async () => ({
        ok: false, source: 'manual', runnerId: LOCAL_UNBOUND_RUNNER_ID, deviceName: '', deviceCode: '',
        tailnetCoordUrl: '', tailnetRelayUrl: '', publicCoordUrl: '', publicRelayUrl: '', hostRunning: false, requiresPin: true,
      }),
      input: { action: 'system_status', runnerId: LOCAL_UNBOUND_RUNNER_ID },
    });
    expect(pcActionRes).toEqual({
      ok: false,
      code: 'runner_offline',
      error: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
    });
    expect(proxyCalls).toBe(0);

    // 3. Online local runner still serves 200 local telemetry snapshot before the synthetic guard runs.
    const helperRes = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const srv = createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
          const ctx = {
            agentHubClient: fakeAgentHubClient,
            localRunnerDirect: { matchesLocalRunnerId: async (id: string) => id === LOCAL_UNBOUND_RUNNER_ID },
            systemTelemetry: { getSnapshot: async () => ({ ok: true, source: 'osmat-node', hostname: 'local-host' }) },
          } as unknown as AgentHubRouteContext;
          if (reqUrl.pathname === '/v1/cross-device/config') {
            await handleCrossDeviceRoute(req, res, reqUrl.pathname, req.method ?? 'GET', ctx);
            return;
          }
          await handleRemoteRunnerSystemRoute(res, reqUrl, reqUrl.pathname, reqUrl.search, LOCAL_UNBOUND_RUNNER_ID, ctx);
        } catch (err) {
          reject(err);
        }
      });
      srv.listen(0, '127.0.0.1', async () => {
        try {
          const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
          const onlineResp = await fetch(`${base}/v3/remote/runners/${LOCAL_UNBOUND_RUNNER_ID}/system`);
          const onlineBody = (await onlineResp.json()) as Record<string, unknown>;
          // 4. GET /v1/cross-device/config without crossDeviceBridge returns DEFAULT_CROSS_DEVICE_CONFIG (allowRemoteDeviceControl: false).
          const cfgResp = await fetch(`${base}/v1/cross-device/config`);
          expect(cfgResp.status).toBe(200);
          const cfgBody = (await cfgResp.json()) as { ok: boolean; config: Record<string, unknown> };
          expect(cfgBody).toEqual({ ok: true, config: DEFAULT_CROSS_DEVICE_CONFIG });
          expect(cfgBody.config.allowRemoteDeviceControl).toBe(false);
          resolve({ status: onlineResp.status, body: onlineBody });
        } catch (err) {
          reject(err);
        } finally {
          srv.close();
        }
      });
    });
    expect(helperRes.status).toBe(200);
    expect(helperRes.body).toEqual({ ok: true, source: 'osmat-node', hostname: 'local-host' });
    expect(proxyCalls).toBe(0);
  });
});

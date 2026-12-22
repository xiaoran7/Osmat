/**
 * Osmat v2.6.4 Phase 2 Regression Tests (`v264-phase2-runner-and-cross-device.test.ts`):
 * - Single-sign-on `osmat-runner` auto-bind with real `local-web.token` Bearer + `X-AgentHub-Csrf` headers
 * - Runner-backed Remote Control session resolver (`POST /v1/remote-control/session`) blocking public relays & spoofed Tailnet URLs
 * - Toggleable bidirectional Phone <-> PC cross-device tools, real `runner.hello` & `RemoteCommand` contract parity
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import {
  buildCrossDeviceAgentToolsRuntime,
  CrossDeviceBridge,
  DEFAULT_CROSS_DEVICE_CONFIG,
  sanitizeRemoteControlUrl,
} from '../src/cross-device-bridge.js';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { ProductStore } from '../src/product-store.js';

function startJsonServer(
  handler: (
    method: string,
    url: string,
    body: Record<string, unknown>,
    headers: Record<string, string | string[] | undefined>,
  ) => {
    status: number;
    headers?: Record<string, string | string[]>;
    body: unknown;
    rawText?: string;
  },
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolveDone) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          if (text.trim()) parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        const out = handler((req.method ?? 'GET').toUpperCase(), req.url ?? '/', parsed, req.headers);
        if (out.rawText !== undefined) {
          res.writeHead(out.status, { 'Content-Type': 'text/html; charset=utf-8', ...(out.headers ?? {}) });
          res.end(out.rawText);
        } else {
          res.writeHead(out.status, { 'Content-Type': 'application/json', ...(out.headers ?? {}) });
          res.end(JSON.stringify(out.body));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolveDone({
        server,
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('Osmat v2.6.4 Phase 2 — osmat-runner auto-bind, runner Remote Control & bidirectional Phone<->PC tools', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('auto-binds local osmat-runner with Bearer+CSRF auth, resolves sanitized Remote Control metadata, and dispatches valid RemoteCommands', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-p2-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    // Seed real runner local-web.token inside isolated runner dir
    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    const LOCAL_WEB_TOKEN = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const CSRF_TOKEN = 'fedcba9876543210fedcba9876543210';
    writeFileSync(join(runnerDir, 'local-web.token'), `${LOCAL_WEB_TOKEN}\n`, 'utf8');

    const runnerBoundCalls: Array<{ gateway: string; binding_code: string; auth?: string; csrf?: string }> = [];
    const dispatchedCommands: Array<Record<string, unknown>> = [];
    let runnerIsBound = false;

    const fakeRunner = await startJsonServer((method, url, body, headers) => {
      if (method === 'GET' && url === '/api/status') {
        return {
          status: 200,
          body: {
            ok: true,
            device_id: runnerIsBound ? 'dev-auto-99' : null,
            device_name: 'Demo-Workstation',
          },
        };
      }
      if (method === 'GET' && url === '/') {
        if (headers.authorization !== `Bearer ${LOCAL_WEB_TOKEN}`) {
          return { status: 401, body: { error: 'unauthorized' } };
        }
        return {
          status: 200,
          body: {},
          rawText: `<script>window.AppLayout = { csrfToken: "${CSRF_TOKEN}" };</script>`,
        };
      }
      if (method === 'POST' && url === '/api/device/bind') {
        if (headers.authorization !== `Bearer ${LOCAL_WEB_TOKEN}`) {
          return { status: 401, body: { error: 'unauthorized' } };
        }
        if (headers['x-agenthub-csrf'] !== CSRF_TOKEN) {
          return { status: 403, body: { error: 'csrf_required' } };
        }
        runnerBoundCalls.push({
          gateway: String(body.gateway ?? ''),
          binding_code: String(body.binding_code ?? ''),
          auth: String(headers.authorization ?? ''),
          csrf: String(headers['x-agenthub-csrf'] ?? ''),
        });
        runnerIsBound = true;
        return {
          status: 200,
          body: { ok: true, binding: { device_id: 'dev-auto-99', registered: true } },
        };
      }
      return { status: 404, body: { ok: false } };
    });
    cleanups.push(fakeRunner.close);

    const VALID_WS_ID = 'ws-osmat-00c635a8e14d1949';
    const fakePlatform = await startJsonServer((method, url, body) => {
      if (method === 'POST' && url === '/v1/auth/login') {
        return {
          status: 200,
          headers: { 'Set-Cookie': ['agent_pulse_session=sess-tok-abc; Path=/; HttpOnly'] },
          body: { ok: true, user: { email: String(body.email ?? '') } },
        };
      }
      if (method === 'POST' && url === '/v1/device-bindings') {
        return {
          status: 201,
          body: { binding_code: 'BIND-CODE-7788', expires_at: '2026-12-09T12:00:00Z' },
        };
      }
      if (method === 'GET' && url === '/v3/remote/sessions') {
        return {
          status: 200,
          body: {
            runners: [
              {
                runner_id: 'pc-demo-pc',
                online: true,
                hello: {
                  device_name: 'demo-pc',
                  host_generation: 'gen-hello-42',
                  workspaces: [VALID_WS_ID],
                  available_agents: [{ id: 'osmat', available: true, launchable: true }],
                },
              },
            ],
            sessions: [],
          },
        };
      }
      if (method === 'POST' && url === '/v3/remote/runners/pc-demo-pc/commands') {
        dispatchedCommands.push(body);
        return { status: 202, body: { status: 'queued', seq: 1, client_cmd_id: body.client_cmd_id } };
      }
      if (method === 'POST' && url === '/v3/remote/runners/pc-demo-pc/remote-control/session') {
        return {
          status: 200,
          body: {
            ok: true,
            device_code: '987654321',
            tailnet_coord_url: 'http://100.64.0.10:8787/?secret=drop',
            tailnet_relay_url: 'http://10.attacker.com:3340',
            public_coord_url: 'https://coord.example.com',
            public_relay_url: 'https://relay.1kb.ren',
            host_running: true,
          },
        };
      }
      if (method === 'GET' && url === '/v3/remote/mobile-nodes') {
        return {
          status: 200,
          body: {
            nodes: [
              { node_id: 'phone-vivo-1', device_name: 'vivo X200', online: true, capabilities: ['observe', 'act', 'launch', 'termux_exec', 'media'] },
            ],
          },
        };
      }
      if (method === 'POST' && url === '/v3/remote/mobile-nodes/phone-vivo-1/invoke') {
        return {
          status: 200,
          body: { ok: true, action: body.action, activePackage: 'dev.tanner.osmat' },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(fakePlatform.close);

    const hub = createOsmatServer({
      workspaceDir: tempDir,
      dataDir: tempDir,
      agentHubHomeDir: join(tempDir, 'legacy-agenthub'),
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: fakeRunner.port,
    });
    const started = await hub.start(0, '127.0.0.1');
    cleanups.push(() => hub.shutdown());
    const base = started.url;

    // 1. Login once -> reads local-web.token + fetches CSRF + binds runner
    const loginResp = await fetch(`${base}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${fakePlatform.port}`,
        email: 'tanner@example.test',
        password: 'demo-password',
      }),
    });
    expect(loginResp.status).toBe(200);
    const loginJson = (await loginResp.json()) as {
      ok: boolean;
      runnerBinding?: { attempted?: boolean; bound?: boolean; deviceId?: string };
    };
    expect(loginJson.ok).toBe(true);
    expect(loginJson.runnerBinding?.bound).toBe(true);
    expect(loginJson.runnerBinding?.deviceId).toBe('dev-auto-99');
    expect(runnerBoundCalls).toHaveLength(1);
    expect(runnerBoundCalls[0]?.binding_code).toBe('BIND-CODE-7788');
    expect(runnerBoundCalls[0]?.csrf).toBe(CSRF_TOKEN);

    // 2. Runner-backed Remote Control session resolution sanitizes URLs & blocks 1kb.ren + 10.attacker.com
    const rcResp = await fetch(`${base}/v1/remote-control/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'pc-demo-pc', deviceName: 'demo-pc' }),
    });
    expect(rcResp.status).toBe(200);
    const rcJson = (await rcResp.json()) as {
      ok: boolean;
      source: string;
      deviceCode: string;
      tailnetCoordUrl: string;
      tailnetRelayUrl: string;
      publicCoordUrl: string;
      publicRelayUrl: string;
    };
    expect(rcJson.ok).toBe(true);
    expect(rcJson.source).toBe('osmat-runner');
    expect(rcJson.deviceCode).toBe('987654321');
    expect(rcJson.tailnetCoordUrl).toBe('http://100.64.0.10:8787');
    expect(rcJson.tailnetRelayUrl).toBe('');
    expect(rcJson.publicCoordUrl).toBe('https://coord.example.com');
    expect(rcJson.publicRelayUrl).toBe('');

    // 3. Peers extract nested runner.hello device_name & workspaces, and dispatch_session emits valid connect(create) command
    const peersResp = await fetch(`${base}/v1/cross-device/peers`);
    const peersJson = (await peersResp.json()) as {
      pcs: Array<{ id: string; name: string; workspaces?: string[] }>;
      phones: Array<{ id: string }>;
    };
    expect(peersJson.pcs[0]?.id).toBe('pc-demo-pc');
    expect(peersJson.pcs[0]?.name).toBe('demo-pc');
    expect(peersJson.pcs[0]?.workspaces).toEqual([VALID_WS_ID]);
    expect(peersJson.phones[0]?.id).toBe('phone-vivo-1');

    const dispatchResp = await fetch(`${base}/v1/cross-device/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'pc_control',
        input: { runnerId: 'pc-demo-pc', action: 'dispatch_session', prompt: 'run tests' },
      }),
    });
    expect(dispatchResp.status).toBe(200);
    expect(dispatchedCommands).toHaveLength(1);
    expect(dispatchedCommands[0]?.host_generation).toBe('gen-hello-42');
    expect(dispatchedCommands[0]?.command).toEqual({
      action: 'connect',
      mode: 'create',
      workspace_path: VALID_WS_ID,
      agent_type: 'osmat',
      initial_prompt: { text: 'run tests' },
    });

    // 4. PC -> Phone invocation & 403 enforcement when disabled
    const invokeResp = await fetch(`${base}/v1/cross-device/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'remote_phone_control', input: { action: 'observe' } }),
    });
    expect(invokeResp.status).toBe(200);
    const invokeJson = (await invokeResp.json()) as { ok: boolean; data?: { activePackage?: string } };
    expect(invokeJson.ok).toBe(true);
    expect(invokeJson.data?.activePackage).toBe('dev.tanner.osmat');

    await fetch(`${base}/v1/cross-device/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enablePhoneControlTools: false, reuseRunnerForRemoteControl: false }),
    });

    const blockedResp = await fetch(`${base}/v1/cross-device/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'remote_phone_control', input: { action: 'observe' } }),
    });
    expect(blockedResp.status).toBe(403);

    // 5. Disabling reuseRunnerForRemoteControl forces manual fallback
    const manualRcResp = await fetch(`${base}/v1/remote-control/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'pc-demo-pc', deviceName: 'demo-pc' }),
    });
    const manualRcJson = (await manualRcResp.json()) as { ok: boolean; source: string };
    expect(manualRcJson.ok).toBe(false);
    expect(manualRcJson.source).toBe('manual');
  });

  it('defaults allowRemoteDeviceControl to false, sanitizes URLs strictly, and toggles agent tool specs', () => {
    expect(DEFAULT_CROSS_DEVICE_CONFIG.allowRemoteDeviceControl).toBe(false);
    expect(sanitizeRemoteControlUrl('https://relay.1kb.ren', 'relay', 'public').normalized).toBe('');
    expect(sanitizeRemoteControlUrl('https://node.iroh.link', 'relay', 'public').normalized).toBe('');
    expect(sanitizeRemoteControlUrl('http://10.attacker.com:8787', 'coord', 'tailnet').normalized).toBe('');
    expect(sanitizeRemoteControlUrl('https://user:pass@coord.example.com', 'coord', 'public').normalized).toBe('');
    expect(sanitizeRemoteControlUrl('http://100.64.1.2:8787/?x=1', 'coord', 'tailnet').normalized).toBe('http://100.64.1.2:8787');

    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-p2-tools-'));
    const productStore = new ProductStore({ dataDir: tempDir, workspaceRoot: tempDir });
    cleanups.push(async () => {
      productStore.close();
      rmSync(tempDir, { recursive: true, force: true });
    });
    const ahClient = new AgentHubGatewayClient(productStore);
    const bridge = new CrossDeviceBridge(ahClient, undefined, undefined, null);

    const allRuntime = buildCrossDeviceAgentToolsRuntime(bridge);
    expect(allRuntime?.tools.map((t) => t.name)).toEqual([
      'pc_list_devices',
      'pc_control',
      'remote_phone_list',
      'remote_phone_control',
    ]);

    bridge.updateConfig({ enablePcControlTools: false, enablePhoneControlTools: true });
    const phoneOnly = buildCrossDeviceAgentToolsRuntime(bridge);
    expect(phoneOnly?.tools.map((t) => t.name)).toEqual(['remote_phone_list', 'remote_phone_control']);

    bridge.updateConfig({ enablePcControlTools: false, enablePhoneControlTools: false });
    expect(buildCrossDeviceAgentToolsRuntime(bridge)).toBeNull();
  });

  it('prefers non-ephemeral workspaces, normalizes claude -> claude_code, and exposes workspaceLabels/availableAgents', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-p2-sweep-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const EPHEMERAL_WS = 'ws-agenthub-native-sample-dd629ce9a25b0884';
    const REAL_WS = 'ws-example-app-project-b77e8064ab2d45ce';
    const dispatched: Array<Record<string, unknown>> = [];

    const fakePlatform = await startJsonServer((method, url, body) => {
      if (method === 'POST' && url === '/v1/auth/login') {
        return {
          status: 200,
          headers: { 'Set-Cookie': ['agent_pulse_session=sess-sweep; Path=/; HttpOnly'] },
          body: { ok: true },
        };
      }
      if (method === 'GET' && url === '/v3/remote/sessions') {
        return {
          status: 200,
          body: {
            runners: [
              {
                runner_id: 'dev-demo-pc',
                online: true,
                hello: {
                  device_name: 'demo-pc',
                  host_generation: 'gen-sweep-1',
                  workspaces: [EPHEMERAL_WS, REAL_WS],
                  workspace_labels: {
                    [EPHEMERAL_WS]: '~/AppData/Local/Temp/agenthub-native-sample',
                    [REAL_WS]: 'D: Demospace/Project/Example-App',
                  },
                  available_agents: [
                    { id: 'codex', available: true, launchable: true },
                    { id: 'claude_code', available: true, launchable: true },
                    { id: 'disabled_cli', available: false, launchable: false },
                  ],
                },
              },
            ],
            sessions: [],
          },
        };
      }
      if (method === 'GET' && url === '/v3/remote/mobile-nodes') {
        return { status: 200, body: { nodes: [] } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/dev-demo-pc/hub-1/replies?after=6') {
        return { status: 200, body: { cursor: 8, state: 'idle', replies: [{ cursor: 8, text: 'verified' }] } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/dev-demo-pc/hub-1/replies?after=6&commandId=cmd-1') {
        return { status: 200, body: { cursor: 6, commandId: 'cmd-1', status: 'rejected', code: 'busy', replies: [] } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/dev-demo-pc/hub-1/replies?after=6&commandId=cmd-2') {
        return { status: 200, body: { cursor: 8, state: 'idle', replies: [] } };
      }
      if (method === 'POST' && url === '/v3/remote/runners/dev-demo-pc/commands') {
        dispatched.push(body);
        if (body.hub_session_id === 'timeout') return { status: 504, body: { error: 'gateway_timeout' } };
        return { status: 202, body: { status: 'queued', client_cmd_id: body.hub_session_id === 'unknown' ? 'wrong' : body.client_cmd_id } };
      }
      return { status: 404, body: { ok: false } };
    });
    cleanups.push(fakePlatform.close);

    const productStore = new ProductStore({ dataDir: tempDir, workspaceRoot: tempDir });
    cleanups.push(async () => productStore.close());
    const ahClient = new AgentHubGatewayClient(productStore);
    await ahClient.login({ baseUrl: `http://127.0.0.1:${fakePlatform.port}`, email: 't@e.test', password: 'pw' });
    const bridge = new CrossDeviceBridge(ahClient, undefined, undefined, tempDir);

    const peers = await bridge.listPeers();
    expect(peers.pcs[0]?.workspaceLabels?.[REAL_WS]).toBe('D: Demospace/Project/Example-App');
    expect(peers.pcs[0]?.availableAgents).toEqual(['codex', 'claude_code']);

    const invalid = await bridge.executeTool('pc_control', {
      runnerId: 'dev-demo-pc', action: 'dispatch_session', workspacePath: 'unknown', prompt: 'check',
    });
    expect(invalid.code).toBe('INVALID_WORKSPACE_ID');
    expect(dispatched).toHaveLength(0);
    const dispatchRes = await bridge.executeTool('pc_control', {
      runnerId: 'dev-demo-pc',
      action: 'dispatch_session',
      agent: 'claude',
      prompt: 'audit tests',
    });
    expect(dispatchRes.ok).toBe(true);
    expect(dispatchRes.data).toMatchObject({
      status: 'queued', hubSessionId: dispatched[0]?.hub_session_id, commandId: dispatched[0]?.client_cmd_id,
    });
    expect(dispatchRes.data).not.toHaveProperty('accepted');
    const readCommand = (commandId: string) => bridge.executeTool('pc_control', {
      runnerId: 'dev-demo-pc', action: 'read_session', hubSessionId: 'hub-1', after: 6, commandId,
    });
    expect((await readCommand('cmd-1')).data).toMatchObject({ status: 'rejected', code: 'busy', cursor: 6 });
    expect(await readCommand('cmd-2')).toMatchObject({ ok: false, code: 'COMMAND_STATUS_UNAVAILABLE' });
    const read = await bridge.executeTool('pc_control', {
      runnerId: 'dev-demo-pc', action: 'read_session', hubSessionId: 'hub-1', after: 6,
    });
    expect(read.data).toMatchObject({ cursor: 8, replies: [{ text: 'verified' }] });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.command).toEqual({
      action: 'connect',
      mode: 'create',
      workspace_path: REAL_WS,
      agent_type: 'claude_code',
      initial_prompt: { text: 'audit tests' },
    });
    const unknown = await bridge.executeTool('pc_control', {
      runnerId: 'dev-demo-pc', action: 'dispatch_session', hubSessionId: 'unknown', prompt: 'follow up',
    });
    expect(unknown).toMatchObject({ ok: false, code: 'COMMAND_OUTCOME_UNKNOWN', data: { hubSessionId: 'unknown' } });
    expect(dispatched[1]?.command).toEqual({ action: 'send_prompt', text: 'follow up', acquire_control: true });
    const timeout = await bridge.executeTool('pc_control', {
      runnerId: 'dev-demo-pc', action: 'dispatch_session', hubSessionId: 'timeout', prompt: 'follow up',
    });
    expect(timeout).toMatchObject({ ok: false, data: { status: 'indeterminate', commandId: dispatched[2]?.client_cmd_id } });
    expect(dispatched).toHaveLength(3);
  });

  it('replaces credentials atomically on same-origin login, re-binds runner on account switch, and tears down state on logout', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-acct-iso-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerDir = join(tempDir, 'runner');
    mkdirSync(runnerDir, { recursive: true });
    const LOCAL_WEB_TOKEN = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
    const CSRF_TOKEN = 'aabbccddeeff00112233445566778899';
    writeFileSync(join(runnerDir, 'local-web.token'), `${LOCAL_WEB_TOKEN}\n`, 'utf8');

    const bindCalls: Array<{ binding_code: string; gateway: string }> = [];
    const seenSessionAuth: Array<{ auth: string | null; cookie: string | null }> = [];
    let activeDeviceId = 'dev-acct-a';

    const fakeRunner = await startJsonServer((method, url, body, headers) => {
      if (method === 'GET' && url === '/api/status') {
        return { status: 200, body: { ok: true, device_id: activeDeviceId, host_generation: 'gen-iso-1' } };
      }
      if (method === 'GET' && url === '/') {
        if (headers.authorization !== `Bearer ${LOCAL_WEB_TOKEN}`) return { status: 401, body: { error: 'unauthorized' } };
        return { status: 200, body: {}, rawText: `<script>window.AppLayout = { csrfToken: "${CSRF_TOKEN}" };</script>` };
      }
      if (method === 'POST' && url === '/api/device/bind') {
        if (headers.authorization !== `Bearer ${LOCAL_WEB_TOKEN}` || headers['x-agenthub-csrf'] !== CSRF_TOKEN) {
          return { status: 403, body: { error: 'forbidden' } };
        }
        bindCalls.push({ binding_code: String(body.binding_code ?? ''), gateway: String(body.gateway ?? '') });
        activeDeviceId = body.binding_code === 'CODE-B' ? 'dev-acct-b' : 'dev-acct-a';
        writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify({ device_id: activeDeviceId }), 'utf8');
        writeFileSync(join(runnerDir, 'binding.json'), JSON.stringify({
          device_id: activeDeviceId, gateway: String(body.gateway ?? ''), registered: true,
        }), 'utf8');
        return { status: 200, body: { ok: true, binding: { device_id: activeDeviceId, registered: true } } };
      }
      return { status: 404, body: { ok: false } };
    });
    cleanups.push(fakeRunner.close);

    const fakeGateway = await startJsonServer((method, url, body, headers) => {
      if (method === 'POST' && url === '/v1/auth/login') {
        if (body.email === 'acct-a@example.test') {
          return { status: 200, body: { ok: true, token: 'tok-account-A', user: { id: 'usr-a', email: 'acct-a@example.test' } } };
        }
        return {
          status: 200,
          headers: { 'Set-Cookie': ['agent_pulse_session=cookie-account-B; Path=/; HttpOnly'] },
          body: { ok: true, user: { id: 'usr-b', email: 'acct-b@example.test' } },
        };
      }
      if (method === 'POST' && url === '/v1/device-bindings') {
        const isB = String(headers.cookie ?? '').includes('cookie-account-B');
        return { status: 201, body: { binding_code: isB ? 'CODE-B' : 'CODE-A', expires_at: '2026-12-22T12:00:00Z' } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions') {
        seenSessionAuth.push({
          auth: typeof headers.authorization === 'string' ? headers.authorization : null,
          cookie: typeof headers.cookie === 'string' ? headers.cookie : null,
        });
        return { status: 200, body: { runners: [], sessions: [] } };
      }
      return { status: 404, body: { ok: false } };
    });
    cleanups.push(fakeGateway.close);

    const hub = createOsmatServer({
      workspaceDir: tempDir,
      dataDir: tempDir,
      agentHubHomeDir: join(tempDir, 'legacy-agenthub'),
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubRunnerPort: fakeRunner.port,
    });
    const started = await hub.start(0, '127.0.0.1');
    cleanups.push(() => hub.shutdown());
    const base = started.url;
    const gwUrl = `http://127.0.0.1:${fakeGateway.port}`;

    // Login as Account A (Bearer token) -> binds runner for Account A
    const loginA = await fetch(`${base}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: gwUrl, email: 'acct-a@example.test', password: 'pw-a' }),
    });
    expect(loginA.status).toBe(200);
    expect(bindCalls.map((b) => b.binding_code)).toEqual(['CODE-A']);

    // Same-origin login as Account B (Cookie) -> clears prior Bearer token & forces runner re-bind
    const loginB = await fetch(`${base}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: gwUrl, email: 'acct-b@example.test', password: 'pw-b' }),
    });
    expect(loginB.status).toBe(200);
    const loginBJson = (await loginB.json()) as { accountId?: string; runnerBinding?: { attempted?: boolean; deviceId?: string } };
    expect(loginBJson.accountId).toBe('usr-b');
    expect(loginBJson.runnerBinding?.attempted).toBe(true);
    expect(loginBJson.runnerBinding?.deviceId).toBe('dev-acct-b');
    expect(bindCalls.map((b) => b.binding_code)).toEqual(['CODE-A', 'CODE-B']);

    // Subsequent gateway request sends ONLY Cookie, never Account A's Bearer token
    const statusResp = await fetch(`${base}/v1/agenthub/status`);
    expect(statusResp.status).toBe(200);
    expect(seenSessionAuth.at(-1)).toEqual({ auth: null, cookie: 'agent_pulse_session=cookie-account-B' });

    // Same-origin settings patch replacing cookie with token clears cookie atomically
    const patchResp = await fetch(`${base}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentHubBaseUrl: gwUrl, agentHubToken: 'tok-manual-C' }),
    });
    expect(patchResp.status).toBe(200);
    await fetch(`${base}/v1/agenthub/status`);
    expect(seenSessionAuth.at(-1)).toEqual({ auth: 'Bearer tok-manual-C', cookie: null });

    // Logout clears both credentials and accountId
    const logoutResp = await fetch(`${base}/v1/agenthub/logout`, { method: 'POST' });
    expect(logoutResp.status).toBe(200);
    await fetch(`${base}/v1/agenthub/status`);
    expect(seenSessionAuth.at(-1)).toEqual({ auth: null, cookie: null });
  });
});

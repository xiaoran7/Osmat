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
import { validateAndEnrichReadSessionPage } from '../src/cross-device-session-helpers.js';
import type { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { ProductStore } from '../src/product-store.js';
import { createAccountSwitchConcurrencyClient } from './helpers/local-runner-epoch-fixtures.js';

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
            type: 'status',
            result: {
              host_generation: 'gen-v264',
              remote_connected: true,
              device_id: runnerIsBound ? 'dev-auto-99' : null,
              device_name: 'Demo-Workstation',
            },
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

    const VALID_WS_ID = 'ws-osmat-0123456789abcdef';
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

    const EPHEMERAL_WS = 'ws-agenthub-native-0dlleB-9b19a8c580ab4080';
    const REAL_WS = 'ws-agent-nexus-project-54060c8b4de94dc0';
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
                    [EPHEMERAL_WS]: '~/AppData/Local/Temp/agenthub-native-0dlleB',
                    [REAL_WS]: 'D: Demospace/Project/Agent-Nexus',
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
      if (method === 'GET' && url === '/v3/remote/sessions/dev-demo-pc/hub-2/replies?after=6&commandId=cmd-1') {
        return { status: 200, body: { cursor: 7, commandId: 'cmd-1', status: 'accepted', replies: [{ text: 'other' }] } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/dev-demo-pc/hub-2/replies?after=7&commandId=cmd-1') {
        return { status: 200, body: { cursor: 7, commandId: 'cmd-1', status: 'accepted', replies: [] } };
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
    expect(peers.pcs[0]?.workspaceLabels?.[REAL_WS]).toBe('D: Demospace/Project/Agent-Nexus');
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
    // A matching local Runner must never intercept cloud command receipts or replay earlier pages.
    const local = { matchesLocalRunnerId: async () => true } as LocalOsmatRunnerDirectClient;
    const readCloud = (hubSessionId: string, after: number) =>
      new CrossDeviceBridge(ahClient, undefined, undefined, tempDir, local).executeTool('pc_control', {
        runnerId: 'dev-demo-pc', action: 'read_session', hubSessionId, after, commandId: 'cmd-1',
      });
    const [first, second] = await Promise.all([readCloud('hub-1', 6), readCloud('hub-2', 6)]);
    expect(first.data).toMatchObject({ status: 'rejected', replies: [] });
    expect(second.data).toMatchObject({ status: 'accepted', cursor: 7, replies: [{ text: 'other' }] });
    expect((await readCloud('hub-2', 7)).data).toMatchObject({ cursor: 7, replies: [] });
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

  it('enriches read_session with runnerId/hubSessionId, separates 400 caller cursor vs 502 gateway cursor, and reconciles indeterminate/cancel/AbortSignal/catalog', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-p2-xdev-w2-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const dispatched: Array<Record<string, unknown>> = [];
    const fakePlatform = await startJsonServer((method, url, body) => {
      if (method === 'POST' && url === '/v1/auth/login') {
        return {
          status: 200,
          headers: { 'Set-Cookie': ['agent_pulse_session=sess-w2; Path=/; HttpOnly'] },
          body: { ok: true },
        };
      }
      if (method === 'GET' && url === '/v3/remote/sessions') {
        return {
          status: 200,
          body: {
            cursor: 42,
            runners: [
              {
                runner_id: 'pc-rec',
                online: true,
                hello: {
                  device_name: 'Reconcile-PC',
                  host_generation: 'gen-rec-1',
                  workspaces: ['ws-rec-0123456789abcdef'],
                  workspace_labels: { 'ws-rec-0123456789abcdef': 'D:/Demospace/Osmat/osmat' },
                  available_agents: [{ id: 'claude_code', available: true, launchable: true }],
                },
              },
            ],
            sessions: [],
          },
        };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/pc-rec/hub-ok/replies?after=10') {
        return { status: 200, body: { cursor: 18, state: 'running', replies: [{ cursor: 18, text: 'page-2' }] } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/pc-rec/hub-regress/replies?after=18') {
        return { status: 200, body: { cursor: 3, state: 'running', replies: [] } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/pc-rec/hub-bad/replies?after=5') {
        return { status: 200, body: { cursor: 'not-a-number', state: 'running', replies: [] } };
      }
      if (method === 'GET' && url === '/v3/remote/sessions/pc-rec/missing-hub/replies?after=0') {
        return {
          status: 404,
          body: { error: 'session_not_found', code: 'SESSION_NOT_FOUND', message: 'Delegated session does not exist.' },
        };
      }
      if (method === 'POST' && url === '/v3/remote/runners/pc-rec/commands') {
        dispatched.push(body);
        const hub = String(body.hub_session_id ?? '');
        if (hub === 'hub-408') return { status: 408, body: { error: 'request_timeout', message: 'Timed out' } };
        if (hub === 'hub-429') return { status: 429, body: { error: 'rate_limited', message: 'Rate limited' } };
        if (hub === 'hub-503') return { status: 503, body: { error: 'unavailable', message: 'Upstream busy' } };
        if (hub === 'hub-400') return { status: 400, body: { error: 'invalid_payload', message: 'Bad request' } };
        if (hub === 'hub-acc-direct') return { status: 200, body: { status: 'accepted' } };
        if (hub === 'hub-acc-match') return { status: 200, body: { status: 'accepted', client_cmd_id: body.client_cmd_id } };
        return { status: 202, body: { status: 'queued', client_cmd_id: body.client_cmd_id } };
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
    });
    const started = await hub.start(0, '127.0.0.1');
    cleanups.push(() => hub.shutdown());
    const base = started.url;

    const loginResp = await fetch(`${base}/v1/agenthub/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${fakePlatform.port}`,
        email: 'tanner@example.test',
        password: 'pw',
      }),
    });
    expect(loginResp.status).toBe(200);

    const invoke = (input: Record<string, unknown>) =>
      fetch(`${base}/v1/cross-device/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'pc_control', input }),
      });

    // 1. Enriched read_session + status mapping (502 upstream invalid/regressive cursor vs 400 caller bad cursor/missing hub)
    const okResp = await invoke({ runnerId: 'pc-rec', action: 'read_session', hubSessionId: 'hub-ok', after: 10 });
    expect(okResp.status).toBe(200);
    expect(await okResp.json()).toMatchObject({
      ok: true,
      data: { runnerId: 'pc-rec', hubSessionId: 'hub-ok', cursor: 18, state: 'running' },
    });

    const regResp = await invoke({ runnerId: 'pc-rec', action: 'read_session', hubSessionId: 'hub-regress', after: 18 });
    expect(regResp.status).toBe(502);
    expect(await regResp.json()).toMatchObject({ ok: false, code: 'CURSOR_REGRESSION' });

    const badGwResp = await invoke({ runnerId: 'pc-rec', action: 'read_session', hubSessionId: 'hub-bad', after: 5 });
    expect(badGwResp.status).toBe(502);
    expect(await badGwResp.json()).toMatchObject({ ok: false, code: 'GATEWAY_INVALID_CURSOR' });

    const badReqResp = await invoke({ runnerId: 'pc-rec', action: 'read_session', hubSessionId: 'hub-ok', after: -1 });
    expect(badReqResp.status).toBe(400);
    expect(await badReqResp.json()).toMatchObject({ ok: false, code: 'INVALID_SESSION_CURSOR' });

    const noHubCancelResp = await invoke({ runnerId: 'pc-rec', action: 'cancel_session' });
    expect(noHubCancelResp.status).toBe(400);
    expect(await noHubCancelResp.json()).toMatchObject({ ok: false, code: 'HUB_SESSION_ID_REQUIRED' });

    // 2. Direct bridge tests: 408/429/503/400/200-accepted/read-404/cancel/AbortSignal/catalog+canonicalWorkspacePathKey
    const productStore = new ProductStore({ dataDir: tempDir, workspaceRoot: tempDir });
    cleanups.push(async () => productStore.close());
    const ahClient = new AgentHubGatewayClient(productStore);
    await ahClient.login({ baseUrl: `http://127.0.0.1:${fakePlatform.port}`, email: 't@e.test', password: 'pw' });
    const bridge = new CrossDeviceBridge(ahClient, undefined, undefined, tempDir);

    for (const hubId of ['hub-408', 'hub-429', 'hub-503']) {
      const res = await bridge.executeTool('pc_control', {
        runnerId: 'pc-rec', action: 'dispatch_session', hubSessionId: hubId, prompt: 'check',
      });
      const sent = dispatched.at(-1);
      expect(res).toMatchObject({
        ok: false,
        code: 'COMMAND_OUTCOME_UNKNOWN',
        data: { runnerId: 'pc-rec', hubSessionId: hubId, commandId: sent?.client_cmd_id, cursor: 42, status: 'indeterminate' },
      });
    }

    const badReq = await bridge.executeTool('pc_control', {
      runnerId: 'pc-rec', action: 'dispatch_session', hubSessionId: 'hub-400', prompt: 'check',
    });
    expect(badReq).toMatchObject({ ok: false, code: 'invalid_payload', status: 400 });

    for (const hubId of ['hub-acc-direct', 'hub-acc-match']) {
      const acc = await bridge.executeTool('pc_control', {
        runnerId: 'pc-rec', action: 'dispatch_session', hubSessionId: hubId, prompt: 'fast run',
      });
      expect(acc).toMatchObject({
        ok: true,
        data: { runnerId: 'pc-rec', hubSessionId: hubId, commandId: dispatched.at(-1)?.client_cmd_id, cursor: 42, status: 'accepted' },
      });
    }

    const read404 = await bridge.executeTool('pc_control', {
      runnerId: 'pc-rec', action: 'read_session', hubSessionId: 'missing-hub', after: 0,
    });
    expect(read404).toMatchObject({
      ok: false, code: 'SESSION_NOT_FOUND', error: 'session_not_found', status: 404, message: 'Delegated session does not exist.',
    });

    for (const action of ['cancel_session', 'interrupt']) {
      const cancelRes = await bridge.executeTool('pc_control', {
        runnerId: 'pc-rec', action, hubSessionId: 'hub-active-1',
      });
      const sent = dispatched.at(-1);
      expect(cancelRes).toMatchObject({
        ok: true,
        data: { runnerId: 'pc-rec', hubSessionId: 'hub-active-1', commandId: sent?.client_cmd_id, status: 'queued' },
      });
      expect(sent?.host_generation).toBe('gen-rec-1');
      expect(sent?.command).toEqual({ action: 'interrupt' });
    }

    // Case-insensitive + backslash workspacePath matching via 2.10.7 canonicalWorkspacePathKey + auto-agent fallback
    const slashMatch = await bridge.executeTool('pc_control', {
      runnerId: 'pc-rec', action: 'dispatch_session', workspacePath: 'd:\\demospace\\osmat\\osmat\\', prompt: 'path match',
    });
    expect(slashMatch.ok).toBe(true);
    expect(dispatched.at(-1)?.command).toMatchObject({
      action: 'connect', mode: 'create', workspace_path: 'ws-rec-0123456789abcdef', agent_type: 'claude_code',
    });

    // Local direct catalog mode + indeterminate receipt compatibility (`error: "indeterminate"` / `indeterminate: true`)
    const enrichModes: unknown[] = [];
    let directVariant: 'err-indet' | 'flag-indet' = 'err-indet';
    const mockLocalDirect = {
      enrichRemoteSessionsResponse: async (status: number, body: Record<string, unknown>, mode?: unknown) => {
        enrichModes.push(mode);
        return { status, body };
      },
      executeCommandDirect: async () =>
        directVariant === 'err-indet'
          ? { handled: true, status: 200, body: { ok: false, error: 'indeterminate' } }
          : { handled: true, status: 200, body: { ok: false, indeterminate: true, error: 'rpc_timeout' } },
    } as unknown as LocalOsmatRunnerDirectClient;
    const directBridge = new CrossDeviceBridge(ahClient, undefined, undefined, tempDir, mockLocalDirect);
    const localIndet1 = await directBridge.executeTool('pc_control', {
      runnerId: 'pc-rec', action: 'dispatch_session', hubSessionId: 'hub-loc-1', prompt: 'local indet 1',
    });
    expect(enrichModes).toEqual(['catalog']);
    expect(localIndet1).toMatchObject({
      ok: false, code: 'COMMAND_OUTCOME_UNKNOWN', data: { hubSessionId: 'hub-loc-1', status: 'indeterminate' },
    });
    directVariant = 'flag-indet';
    const localIndet2 = await directBridge.executeTool('pc_control', {
      runnerId: 'pc-rec', action: 'dispatch_session', hubSessionId: 'hub-loc-2', prompt: 'local indet 2',
    });
    expect(localIndet2).toMatchObject({
      ok: false, code: 'COMMAND_OUTCOME_UNKNOWN', data: { hubSessionId: 'hub-loc-2', status: 'indeterminate' },
    });

    // Runtime schema exposes cancel_session & interrupt; AbortSignal produces 499 CLIENT_ABORTED and preserves commandId on POST abort
    const runtime = buildCrossDeviceAgentToolsRuntime(bridge);
    const actionEnum = (runtime?.tools.find((t) => t.name === 'pc_control')?.inputSchema.properties?.action as { enum?: string[] } | undefined)?.enum ?? [];
    expect(actionEnum).toContain('cancel_session');
    expect(actionEnum).toContain('interrupt');

    const ac = new AbortController();
    ac.abort();
    const abortedRes = await runtime!.execute(
      { name: 'pc_control', input: { runnerId: 'pc-rec', action: 'read_session', hubSessionId: 'hub-1', after: 0 } },
      { signal: ac.signal },
    );
    expect(abortedRes?.ok).toBe(false);
    expect(JSON.parse(abortedRes!.content)).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });

    const midAbort = new AbortController();
    const origProxy = ahClient.proxyJson.bind(ahClient);
    ahClient.proxyJson = async (method, path, payload, opts) => {
      if (method === 'POST' && path.endsWith('/commands')) midAbort.abort();
      return origProxy(method, path, payload, opts);
    };
    try {
      const res499 = await bridge.executeTool(
        'pc_control',
        { runnerId: 'pc-rec', action: 'dispatch_session', hubSessionId: 'hub-499', prompt: 'abort mid-flight' },
        { signal: midAbort.signal },
      );
      expect(res499).toMatchObject({
        ok: false, code: 'COMMAND_OUTCOME_UNKNOWN', status: 499,
        data: { runnerId: 'pc-rec', hubSessionId: 'hub-499', cursor: 42, status: 'indeterminate' },
      });
      expect(typeof (res499.data as Record<string, unknown>)?.commandId).toBe('string');
    } finally {
      ahClient.proxyJson = origProxy;
    }
  });

  it('validateAndEnrichReadSessionPage accepts reset: true with cursor < after and still rejects non-reset regressions', () => {
    const resetOk = validateAndEnrichReadSessionPage({
      runnerId: 'pc-rec', hubSessionId: 'hub-reset', after: 20, commandId: '',
      body: { cursor: 3, reset: true, state: 'running', replies: [{ cursor: 3, text: 'new-epoch' }] },
    });
    expect(resetOk).toEqual({
      ok: true,
      data: { runnerId: 'pc-rec', hubSessionId: 'hub-reset', cursor: 3, reset: true, state: 'running', replies: [{ cursor: 3, text: 'new-epoch' }] },
    });
    for (const body of [{ cursor: 3 }, { cursor: 3, reset: false }, { cursor: 3, reset: 'true' }, { cursor: 3, reset: 1 }]) {
      expect(validateAndEnrichReadSessionPage({ runnerId: 'pc-rec', hubSessionId: 'hub-reg', after: 20, commandId: '', body })).toMatchObject({
        ok: false,
        code: 'CURSOR_REGRESSION',
      });
    }
  });

  it('isolates in-flight Account A workspace labels and reply deltas across invalidateAccountCaches()', async () => {
    const wsA = 'ws-acca-0123456789abcdef';
    const { client, cloudBodyA, release } = createAccountSwitchConcurrencyClient(wsA);
    const pending = Promise.all([
      client.enrichRemoteSessionsResponse(200, cloudBodyA),
      client.readSessionDirect('pc-ep', 'h1', 0),
    ]);
    await Promise.resolve();
    client.invalidateAccountCaches();
    release();
    await pending;
    const resB = await client.enrichRemoteSessionsResponse(503, {}, true);
    expect(JSON.stringify(resB.body)).not.toContain(wsA);
    const readB = await client.readSessionDirect('pc-ep', 'h1', 5);
    expect(((readB.body.replies as Array<{ text: string }>)[0])?.text).toBe('SEC_A:b');
  });
});

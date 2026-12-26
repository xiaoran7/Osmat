/**
 * Unit tests for cross-device abort propagation, strict HTTP 404 vs 501 splitting
 * (remote_phone_control & pc_control system_status), and HTTP 499 CLIENT_ABORTED
 * translation in local-runner-protocol.
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { crossDeviceToolErrorStatus } from '../src/cross-device-session-helpers.js';
import { createOsmatServer } from '../src/index.js';
import { translateLocalExecuteResponse } from '../src/local-runner-protocol.js';

describe('cross-device abort propagation, 404/501 split, and HTTP 499 translation', () => {
  it('translates HTTP 499 in translateLocalExecuteResponse to CLIENT_ABORTED instead of local_runner_rejected', () => {
    const plain499 = translateLocalExecuteResponse(
      { ok: false, status: 499, json: null },
      'runner_1',
      'hub_1',
    );
    expect(plain499.result.handled).toBe(true);
    expect(plain499.result.status).toBe(499);
    expect(plain499.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      message: 'Client disconnected.',
    });
    expect(plain499.result.body.pre_send_abort).toBeUndefined();
    expect(plain499.invalidateRunnerStatus).toBe(false);
    expect(plain499.invalidateSnapshots).toBe(false);

    const preSend499 = translateLocalExecuteResponse(
      { ok: false, status: 499, json: { pre_send_abort: true, message: 'Aborted before send.' } },
      'runner_1',
      'hub_1',
    );
    expect(preSend499.result.status).toBe(499);
    expect(preSend499.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      pre_send_abort: true,
      message: 'Aborted before send.',
    });
  });

  it('prevents dispatch after pre-abort or abort during peer discovery and propagates mid-flight abort to LocalPhoneExecutorAdapter', async () => {
    let localInvokeCalls = 0;
    let proxyCalls = 0;
    let observedSignal: AbortSignal | undefined;

    const mockAgentHub = {
      getStatusSummary: () => ({ configured: false, hasAuth: false }),
      proxyJson: async () => {
        proxyCalls += 1;
        return { ok: true, status: 200, body: {} };
      },
    } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0];

    const preAborted = new AbortController();
    preAborted.abort();

    const bridge = new CrossDeviceBridge(
      mockAgentHub,
      undefined,
      {
        isAvailable: async () => true,
        invoke: async (_action, _params, opts) => {
          localInvokeCalls += 1;
          observedSignal = opts?.signal;
          return { ok: true, data: { screen: 'ok' } };
        },
      },
      null,
    );

    const preRes = await bridge.executeTool('remote_phone_control', { action: 'observe' }, { signal: preAborted.signal });
    expect(preRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(localInvokeCalls).toBe(0);
    expect(proxyCalls).toBe(0);

    // Abort triggered during listPeers must NOT proceed to invoke()
    const midListController = new AbortController();
    let midListInvokeCalls = 0;
    const midListBridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async (_method: string, path: string) => {
          if (path === '/v3/remote/mobile-nodes') {
            midListController.abort();
            return { ok: true, status: 200, body: { nodes: [{ node_id: 'phone-1', online: true }] } };
          }
          if (path.includes('/invoke')) {
            midListInvokeCalls += 1;
          }
          return { ok: true, status: 200, body: { runners: [], sessions: [] } };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      {
        isAvailable: async () => true,
        invoke: async () => {
          midListInvokeCalls += 1;
          return { ok: true };
        },
      },
      null,
    );
    const midListRes = await midListBridge.executeTool(
      'remote_phone_control',
      { action: 'observe' },
      { signal: midListController.signal },
    );
    expect(midListRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(midListInvokeCalls).toBe(0);

    // Mid-flight abort inside LocalPhoneExecutorAdapter.invoke passes signal and resolves promptly
    const midInvokeController = new AbortController();
    let releaseHungInvoke!: () => void;
    const midInvokeBridge = new CrossDeviceBridge(
      mockAgentHub,
      undefined,
      {
        isAvailable: async () => true,
        invoke: async (_action, _params, opts) => {
          observedSignal = opts?.signal;
          await new Promise<void>((resolve) => {
            releaseHungInvoke = resolve;
          });
          return { ok: true };
        },
      },
      null,
    );

    const startMs = Date.now();
    const pending = midInvokeBridge.executeTool(
      'remote_phone_control',
      { action: 'observe' },
      { signal: midInvokeController.signal },
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(observedSignal).toBe(midInvokeController.signal);
    midInvokeController.abort();
    const midInvokeRes = await pending;
    releaseHungInvoke();

    expect(midInvokeRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(Date.now() - startMs).toBeLessThan(1_000);
  });

  it('forwards signal to /v3/remote/mobile-nodes/:id/invoke and strictly splits HTTP 404 vs 501 for remote_phone_control and system_status', async () => {
    let forwardedInvokeSignal: AbortSignal | undefined;
    let mobileInvokeResponse: { ok: boolean; status: number; code?: string; body: Record<string, unknown> } = {
      ok: false,
      status: 404,
      code: 'PHONE_NODE_OFFLINE',
      body: { message: 'Phone node offline.' },
    };
    let systemStatusResponse: { ok: boolean; status: number; code?: string; body: Record<string, unknown> } = {
      ok: false,
      status: 404,
      code: 'RUNNER_OFFLINE_404',
      body: { message: 'Runner missing.' },
    };

    const bridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async (
          _method: string,
          path: string,
          _body?: unknown,
          opts?: { signal?: AbortSignal },
        ) => {
          if (path === '/v3/remote/sessions') return { ok: true, status: 200, body: { runners: [], sessions: [] } };
          if (path === '/v3/remote/mobile-nodes') {
            return { ok: true, status: 200, body: { nodes: [{ node_id: 'phone-1', device_name: 'Pixel', online: true }] } };
          }
          if (path === '/v3/remote/mobile-nodes/phone-1/invoke') {
            forwardedInvokeSignal = opts?.signal;
            return mobileInvokeResponse;
          }
          if (path === '/v3/remote/runners/pc-1/system') {
            return systemStatusResponse;
          }
          return { ok: false, status: 404, body: {} };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      undefined,
      null,
    );

    const reqController = new AbortController();
    const phone404Custom = await bridge.executeTool(
      'remote_phone_control',
      { nodeId: 'phone-1', action: 'observe' },
      { signal: reqController.signal },
    );
    expect(forwardedInvokeSignal).toBe(reqController.signal);
    expect(phone404Custom).toMatchObject({ ok: false, code: 'PHONE_NODE_OFFLINE', status: 404 });

    mobileInvokeResponse = { ok: false, status: 404, body: {} };
    const phone404Default = await bridge.executeTool('remote_phone_control', { nodeId: 'phone-1', action: 'observe' });
    expect(phone404Default).toMatchObject({ ok: false, code: 'MOBILE_NODE_NOT_FOUND', status: 404 });

    mobileInvokeResponse = { ok: false, status: 501, body: {} };
    const phone501 = await bridge.executeTool('remote_phone_control', { nodeId: 'phone-1', action: 'observe' });
    expect(phone501).toMatchObject({ ok: false, code: 'UNSUPPORTED_GATEWAY_FEATURE', status: 501 });

    const sys404Custom = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys404Custom).toMatchObject({ ok: false, code: 'RUNNER_OFFLINE_404', status: 404 });

    systemStatusResponse = { ok: false, status: 404, body: {} };
    const sys404Default = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys404Default).toMatchObject({ ok: false, code: 'RUNNER_NOT_FOUND', status: 404 });

    systemStatusResponse = { ok: false, status: 501, body: {} };
    const sys501 = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys501).toMatchObject({ ok: false, code: 'UNSUPPORTED_GATEWAY_FEATURE', status: 501 });
  });

  it('preserves upstream 400/401/403/404/429/499/501/503/504 statuses and maps 501/404 codes in crossDeviceToolErrorStatus', () => {
    expect(crossDeviceToolErrorStatus({ ok: false, code: 'UNSUPPORTED_GATEWAY_FEATURE' })).toBe(501);
    expect(crossDeviceToolErrorStatus({ ok: false, code: 'RUNNER_NOT_FOUND' })).toBe(404);
    expect(crossDeviceToolErrorStatus({ ok: false, code: 'MOBILE_NODE_NOT_FOUND' })).toBe(404);
    for (const status of [400, 401, 403, 404, 429, 499, 501, 503, 504]) {
      expect(crossDeviceToolErrorStatus({ ok: false, code: `HTTP_${status}`, status })).toBe(status);
    }
    expect(crossDeviceToolErrorStatus({ ok: false, code: 'HTTP_500', status: 500 })).toBe(502);
    expect(crossDeviceToolErrorStatus({ ok: false, code: 'UNKNOWN_FAILURE' })).toBe(502);
  });

  it('returns CLIENT_ABORTED (499) for pc_list_devices and remote_phone_list and skips enrichment/isAvailable after abort', async () => {
    let enrichCalls = 0;
    let isAvailableCalls = 0;
    let observedIsAvailableSignal: AbortSignal | undefined;

    const preAborted = new AbortController();
    preAborted.abort();
    const bridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async () => ({ ok: true, status: 200, body: { runners: [], nodes: [] } }),
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      {
        isAvailable: async (opts) => {
          isAvailableCalls += 1;
          observedIsAvailableSignal = opts?.signal;
          return true;
        },
        invoke: async () => ({ ok: true }),
      },
      null,
      {
        enrichRemoteSessionsResponse: async (status: number, body: Record<string, unknown>) => {
          enrichCalls += 1;
          return { status, body };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[4],
    );

    expect(await bridge.executeTool('pc_list_devices', {}, { signal: preAborted.signal })).toMatchObject({
      ok: false,
      code: 'CLIENT_ABORTED',
      status: 499,
    });
    expect(await bridge.executeTool('remote_phone_list', {}, { signal: preAborted.signal })).toMatchObject({
      ok: false,
      code: 'CLIENT_ABORTED',
      status: 499,
    });
    expect(enrichCalls).toBe(0);
    expect(isAvailableCalls).toBe(0);

    // Mid-flight abort during proxyJson skips enrichRemoteSessionsResponse and any post-abort localPhoneAdapter.isAvailable call
    const midAc = new AbortController();
    let isAvailableAfterAbort = 0;
    const midBridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async () => {
          midAc.abort();
          return { ok: false, status: 499, code: 'CLIENT_ABORTED', body: {} };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      {
        isAvailable: async () => {
          isAvailableCalls += 1;
          if (midAc.signal.aborted) isAvailableAfterAbort += 1;
          return true;
        },
        invoke: async () => ({ ok: true }),
      },
      null,
      {
        enrichRemoteSessionsResponse: async (status: number, body: Record<string, unknown>) => {
          enrichCalls += 1;
          return { status, body };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[4],
    );
    expect(await midBridge.executeTool('pc_list_devices', {}, { signal: midAc.signal })).toMatchObject({
      ok: false,
      code: 'CLIENT_ABORTED',
      status: 499,
    });
    expect(enrichCalls).toBe(0);
    expect(isAvailableCalls).toBe(1);
    expect(isAvailableAfterAbort).toBe(0);

    // Non-aborted call forwards signal into localPhoneAdapter.isAvailable
    const liveAc = new AbortController();
    const liveList = await bridge.executeTool('remote_phone_list', {}, { signal: liveAc.signal });
    expect(liveList.ok).toBe(true);
    expect(observedIsAvailableSignal).toBe(liveAc.signal);
  });
});

describe('AgentHub v3 GET /v3/remote/sessions and /v3/remote/runners/:id/hello abort propagation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function reserveUnusedPort(): Promise<number> {
    return new Promise((resolvePort, rejectPort) => {
      const probe = createNetServer();
      probe.once('error', rejectPort);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        probe.close((err) => (err ? rejectPort(err) : resolvePort(port)));
      });
    });
  }

  it.each(['/v3/remote/sessions', '/v3/remote/runners/runner-win-01/hello'] as const)(
    'aborts upstream gateway request promptly when client disconnects from GET %s',
    async (targetPath) => {
      const tempDir = mkdtempSync(join(tmpdir(), 'osmat-v3-get-abort-'));
      cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

      let allowSlowSessions = false;
      const upstreamRecords: Array<{ url: string; aborted: boolean; completed: boolean; done: Promise<void> }> = [];
      const gateway: Server = createServer((req, res) => {
        const url = req.url ?? '/';
        if (req.method === 'POST' && url === '/v1/auth/login') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': ['agent_pulse_session=tok-v3-abort; Path=/; HttpOnly'],
          });
          res.end(JSON.stringify({ ok: true, user: { email: 'tanner@example.test' } }));
          return;
        }
        if (req.method === 'POST' && url === '/v1/device-bindings') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'not_found' }));
          return;
        }
        if (url === '/v3/remote/sessions' && !allowSlowSessions) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runners: [], sessions: [] }));
          return;
        }
        let resolveDone!: () => void;
        const done = new Promise<void>((r) => { resolveDone = r; });
        const rec = { url, aborted: false, completed: false, done };
        upstreamRecords.push(rec);
        const timer = setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          rec.completed = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, runners: [], sessions: [] }));
          resolveDone();
        }, 1_500);
        res.on('close', () => {
          if (!res.writableEnded) {
            clearTimeout(timer);
            rec.aborted = true;
            resolveDone();
          }
        });
      });

      await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
      const gwPort = (gateway.address() as { port: number }).port;
      cleanups.push(() => new Promise<void>((r) => { gateway.closeAllConnections?.(); gateway.close(() => r()); }));

      const unusedRunnerPort = await reserveUnusedPort();
      const prevRunnerDir = process.env.OSMAT_RUNNER_DIR;
      process.env.OSMAT_RUNNER_DIR = join(tempDir, 'runner');
      let hub: ReturnType<typeof createOsmatServer>;
      try {
        hub = createOsmatServer({
          workspaceDir: tempDir,
          dataDir: join(tempDir, 'data'),
          agentHubHomeDir: join(tempDir, 'legacy-agenthub'),
          agentHubRunnerBin: join(tempDir, 'nonexistent-osmat-runner'),
          agentHubRunnerPort: unusedRunnerPort,
          autoStartRunner: false,
          skipAdbProbe: true,
        });
      } finally {
        if (prevRunnerDir === undefined) delete process.env.OSMAT_RUNNER_DIR;
        else process.env.OSMAT_RUNNER_DIR = prevRunnerDir;
      }
      const started = await hub.start(0, '127.0.0.1');
      cleanups.push(() => hub.shutdown());

      const loginResp = await fetch(`${started.url}/v1/agenthub/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: `http://127.0.0.1:${gwPort}`,
          email: 'tanner@example.test',
          password: 'demo-password',
        }),
      });
      expect(loginResp.status).toBe(200);

      allowSlowSessions = true;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 100);
      await expect(fetch(`${started.url}${targetPath}`, { signal: ac.signal })).rejects.toThrow();
      clearTimeout(timer);

      expect(upstreamRecords).toHaveLength(1);
      await upstreamRecords[0]!.done;
      expect(upstreamRecords[0]!.url).toBe(targetPath);
      expect(upstreamRecords[0]!.aborted).toBe(true);
      expect(upstreamRecords[0]!.completed).toBe(false);
    },
  );
});

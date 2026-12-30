/**
 * Behavioral regression tests for remote-control session local routing, synthetic runner blocking,
 * AbortSignal / upstream error propagation, gated `/system` fallback, and tri-state `host_running` announce.
 * Author: Tanner
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import type { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { crossDeviceToolErrorStatus } from '../src/cross-device-session-helpers.js';
import type { DesktopNativeBridge } from '../src/desktop-bridge.js';
import { DesktopSystemTelemetryService } from '../src/desktop-system-telemetry.js';
import type { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LOCAL_UNBOUND_RUNNER_ID } from '../src/local-runner-protocol.js';
import type { ProductStore } from '../src/product-store.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';
import type { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';

function createMockRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const stream = new Readable({
    read() {
      if (payload) this.push(payload);
      this.push(null);
    },
  }) as unknown as IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = payload ? { 'content-type': 'application/json' } : {};
  return stream;
}

function createMockResponse() {
  const emitter = new EventEmitter();
  const state = {
    res: null as unknown as ServerResponse,
    statusCode: 0,
    bodyText: '',
  };
  const res = Object.assign(emitter, {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead(status: number) {
      state.statusCode = status;
      this.headersSent = true;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        state.bodyText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      }
      this.writableEnded = true;
      emitter.emit('close');
      return this;
    },
  }) as unknown as ServerResponse;
  state.res = res;
  return state;
}

function makeRouteCtx(crossDeviceBridge: CrossDeviceBridge, agentHubClient: AgentHubGatewayClient): AgentHubRouteContext {
  return {
    productStore: { getSettings: () => ({}) } as unknown as ProductStore,
    agentHubClient,
    crossDeviceBridge,
    workspaceBrowser: {
      listWorkspaces: vi.fn(async () => []),
      resolveRegisteredWorkspacePath: vi.fn(() => null),
    } as unknown as RegisteredWorkspaceBrowser,
    runnerSidecar: {
      getStatus: vi.fn(async () => ({ state: 'stopped', running: false, binaryFound: false })),
      hasConfirmedBindingFor: vi.fn(() => ({ bound: false, deviceId: null, boundGateway: null, routes: [] })),
    } as unknown as AgentHubRunnerSidecarManager,
  };
}

function makeLocalTelemetryStub(openuu: { running: boolean; deviceCode: string; coordUrl: string; relayUrl?: string | null }) {
  return {
    getSnapshot: vi.fn(async () => ({
      ok: true,
      source: 'osmat-node',
      hostname: 'LOCAL-WORKSTATION',
      remoteDesktop: {
        openuu: {
          installed: true,
          serviceInstalled: false,
          ...openuu,
        },
      },
    })),
    getRemoteControlHostInfo: vi.fn(() => ({
      installed: true,
      running: openuu.running,
      serviceInstalled: false,
      deviceCode: openuu.deviceCode,
      coordUrl: openuu.coordUrl,
      relayUrl: openuu.relayUrl ?? null,
      binaryPath: null,
    })),
  } as unknown as DesktopSystemTelemetryService;
}

describe('Remote control local routing, error propagation, and tri-state host_running', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('routes matched local runner directly to local telemetry with zero cloud proxy calls', async () => {
    const proxyJson = vi.fn(async () => ({ ok: false, status: 500, body: { error: 'should_not_call' } }));
    const agentHubClient = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson,
    } as unknown as AgentHubGatewayClient;
    const systemTelemetry = makeLocalTelemetryStub({
      running: true,
      deviceCode: '123-456-789',
      coordUrl: 'http://100.64.0.9:8787',
      relayUrl: 'ws://100.64.0.9:8788',
    });
    const localRunnerDirect = {
      matchesLocalRunnerId: vi.fn(async (id: string) => id === LOCAL_UNBOUND_RUNNER_ID),
    } as unknown as LocalOsmatRunnerDirectClient;

    const bridge = new CrossDeviceBridge(agentHubClient, systemTelemetry, undefined, null, localRunnerDirect);
    const ctx = makeRouteCtx(bridge, agentHubClient);

    // 1. pc_control(action="remote_control_info")
    const toolRes = await bridge.executeTool('pc_control', {
      runnerId: LOCAL_UNBOUND_RUNNER_ID,
      action: 'remote_control_info',
    });
    expect(toolRes.ok).toBe(true);
    expect(crossDeviceToolErrorStatus(toolRes)).toBe(200);
    expect(toolRes.data).toMatchObject({
      ok: true,
      source: 'local-telemetry',
      deviceCode: '123456789',
      tailnetCoordUrl: 'http://100.64.0.9:8787',
      tailnetRelayUrl: 'ws://100.64.0.9:8788',
      hostRunning: true,
    });

    // 2. POST /v1/remote-control/session
    const mockRes = createMockResponse();
    await handleEmbeddedAgentHubRoute(
      createMockRequest('POST', '/v1/remote-control/session', { runnerId: LOCAL_UNBOUND_RUNNER_ID }),
      mockRes.res,
      new URL('http://127.0.0.1/v1/remote-control/session'),
      ctx,
    );
    expect(mockRes.statusCode).toBe(200);
    expect(JSON.parse(mockRes.bodyText)).toMatchObject({
      ok: true,
      source: 'local-telemetry',
      deviceCode: '123456789',
      hostRunning: true,
    });
    expect(proxyJson).not.toHaveBeenCalled();
  });

  it('blocks offline synthetic local-osmat-runner with HTTP 503 runner_offline and zero cloud calls', async () => {
    const proxyJson = vi.fn(async () => ({ ok: false, status: 404, body: { error: 'runner_not_found' } }));
    const agentHubClient = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson,
    } as unknown as AgentHubGatewayClient;
    const localRunnerDirect = {
      matchesLocalRunnerId: vi.fn(async () => false),
    } as unknown as LocalOsmatRunnerDirectClient;

    const bridge = new CrossDeviceBridge(agentHubClient, undefined, undefined, null, localRunnerDirect);
    const ctx = makeRouteCtx(bridge, agentHubClient);

    const invokeRes = createMockResponse();
    await handleEmbeddedAgentHubRoute(
      createMockRequest('POST', '/v1/cross-device/invoke', {
        tool: 'pc_control',
        input: { runnerId: LOCAL_UNBOUND_RUNNER_ID, action: 'remote_control_info' },
      }),
      invokeRes.res,
      new URL('http://127.0.0.1/v1/cross-device/invoke'),
      ctx,
    );
    expect(invokeRes.statusCode).toBe(503);
    expect(JSON.parse(invokeRes.bodyText)).toMatchObject({
      ok: false,
      code: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
    });

    const sessionRes = createMockResponse();
    await handleEmbeddedAgentHubRoute(
      createMockRequest('POST', '/v1/remote-control/session', { runnerId: LOCAL_UNBOUND_RUNNER_ID }),
      sessionRes.res,
      new URL('http://127.0.0.1/v1/remote-control/session'),
      ctx,
    );
    expect(sessionRes.statusCode).toBe(503);
    expect(JSON.parse(sessionRes.bodyText)).toMatchObject({
      ok: false,
      code: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
    });
    expect(proxyJson).not.toHaveBeenCalled();
  });

  it('returns HTTP 499 CLIENT_ABORTED and fires zero fallback /system calls when aborted', async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    const proxyJson = vi.fn(async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      controller.abort();
      return { ok: false, status: 404, code: 'NOT_FOUND', body: { error: 'not_found' } };
    });
    const agentHubClient = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson,
    } as unknown as AgentHubGatewayClient;
    const bridge = new CrossDeviceBridge(agentHubClient, undefined, undefined, null);

    // Pre-aborted signal -> 0 proxy calls
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await bridge.executeTool(
      'pc_control',
      { runnerId: 'remote-pc-1', action: 'remote_control_info' },
      { signal: preAborted.signal },
    );
    expect(preRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(crossDeviceToolErrorStatus(preRes)).toBe(499);
    expect(calls).toHaveLength(0);

    // Mid-flight abort during POST -> skips /system even when POST returned 404
    const midRes = await bridge.executeTool(
      'pc_control',
      { runnerId: 'remote-pc-1', action: 'remote_control_info' },
      { signal: controller.signal },
    );
    expect(midRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(crossDeviceToolErrorStatus(midRes)).toBe(499);
    expect(calls).toEqual(['POST /v3/remote/runners/remote-pc-1/remote-control/session']);
  });

  it('skips /system fallback on upstream 401/403/429/503 and preserves exact HTTP status', async () => {
    for (const status of [401, 403, 429, 503]) {
      const calls: string[] = [];
      const proxyJson = vi.fn(async (method: string, path: string) => {
        calls.push(`${method} ${path}`);
        return {
          ok: false,
          status,
          code: `ERR_${status}`,
          body: { error: `ERR_${status}`, message: `Upstream failed with ${status}` },
        };
      });
      const agentHubClient = {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson,
      } as unknown as AgentHubGatewayClient;
      const bridge = new CrossDeviceBridge(agentHubClient, undefined, undefined, null);
      const ctx = makeRouteCtx(bridge, agentHubClient);

      const invokeRes = createMockResponse();
      await handleEmbeddedAgentHubRoute(
        createMockRequest('POST', '/v1/cross-device/invoke', {
          tool: 'pc_control',
          input: { runnerId: 'remote-pc-2', action: 'remote_control_info' },
        }),
        invokeRes.res,
        new URL('http://127.0.0.1/v1/cross-device/invoke'),
        ctx,
      );
      expect(invokeRes.statusCode).toBe(status);
      expect(JSON.parse(invokeRes.bodyText)).toMatchObject({
        ok: false,
        code: `ERR_${status}`,
        status,
      });

      const sessionRes = createMockResponse();
      await handleEmbeddedAgentHubRoute(
        createMockRequest('POST', '/v1/remote-control/session', { runnerId: 'remote-pc-2' }),
        sessionRes.res,
        new URL('http://127.0.0.1/v1/remote-control/session'),
        ctx,
      );
      expect(sessionRes.statusCode).toBe(status);
      expect(JSON.parse(sessionRes.bodyText)).toMatchObject({
        ok: false,
        code: `ERR_${status}`,
        status,
      });
      expect(calls).toEqual([
        'POST /v3/remote/runners/remote-pc-2/remote-control/session',
        'POST /v3/remote/runners/remote-pc-2/remote-control/session',
      ]);
    }
  });

  it('falls back to GET /system on 404/405/501 and keeps HTTP 200 on normal manual fallback', async () => {
    for (const status of [404, 405, 501]) {
      const calls: string[] = [];
      const proxyJson = vi.fn(async (method: string, path: string) => {
        calls.push(`${method} ${path}`);
        if (method === 'POST') {
          return { ok: false, status, body: { error: 'unsupported' } };
        }
        return {
          ok: true,
          status: 200,
          body: {
            system: {
              remoteDesktop: {
                openuu: {
                  running: true,
                  deviceCode: '555666777',
                  coordUrl: 'http://100.64.1.20:8787',
                },
              },
            },
          },
        };
      });
      const agentHubClient = {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson,
      } as unknown as AgentHubGatewayClient;
      const bridge = new CrossDeviceBridge(agentHubClient, undefined, undefined, null);
      const plan = await bridge.resolveRunnerRemoteControlSession({ runnerId: 'remote-pc-3' });
      expect(plan).toMatchObject({
        ok: true,
        source: 'osmat-runner',
        deviceCode: '555666777',
        tailnetCoordUrl: 'http://100.64.1.20:8787',
        hostRunning: true,
      });
      expect(calls).toEqual([
        'POST /v3/remote/runners/remote-pc-3/remote-control/session',
        'GET /v3/remote/runners/remote-pc-3/system',
      ]);
    }

    // Normal manual fallback (200 /system without OpenUU metadata) stays HTTP 200
    const manualAgentHub = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson: vi.fn(async (method: string) =>
        method === 'POST'
          ? { ok: false, status: 404, body: { error: 'not_found' } }
          : { ok: true, status: 200, body: { system: { hostname: 'REMOTE-NO-RC' } } },
      ),
    } as unknown as AgentHubGatewayClient;
    const manualBridge = new CrossDeviceBridge(manualAgentHub, undefined, undefined, null);
    const manualRes = createMockResponse();
    await handleEmbeddedAgentHubRoute(
      createMockRequest('POST', '/v1/remote-control/session', { runnerId: 'remote-pc-4' }),
      manualRes.res,
      new URL('http://127.0.0.1/v1/remote-control/session'),
      makeRouteCtx(manualBridge, manualAgentHub),
    );
    expect(manualRes.statusCode).toBe(200);
    expect(JSON.parse(manualRes.bodyText)).toMatchObject({ ok: false, source: 'manual' });
  });

  it('omits host_running on cold or expired telemetry cache without spawning driver and publishes boolean when fresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));

    const dir = mkdtempSync(join(tmpdir(), 'osmat-rc-host-state-'));
    tempDirs.push(dir);
    const cfgPath = join(dir, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        device_code: '246813579',
        coord_url: 'http://100.64.0.42:8787',
        relay_url: 'ws://100.64.0.42:8788',
      }),
      'utf8',
    );

    const desktopBridge = {
      systemStatus: vi.fn(async () => ({
        ok: true,
        source: 'osmat-win-driver' as const,
        hostname: 'WIN-LOCAL',
        osName: 'Windows',
        osVersion: '10.0.26100',
        arch: 'x64',
        activityState: 'active' as const,
        idleSeconds: 1,
        power: { source: 'ac' as const, batteryPct: null, charging: null },
        cpu: { model: 'Test CPU', logicalCores: 8, usagePct: 12 },
        memory: { totalBytes: 1024, availableBytes: 512, usedBytes: 512, usedPct: 50 },
        disk: { mount: 'C:\\', totalBytes: 1024, freeBytes: 512, usedBytes: 512, usedPct: 50 },
        version: { component: 'osmat-desktop' as const, currentVersion: '2.11.7' },
        remoteDesktop: {
          openuu: {
            installed: true,
            running: false,
            serviceInstalled: false,
            deviceCode: '246813579',
            coordUrl: 'http://100.64.0.42:8787',
            relayUrl: 'ws://100.64.0.42:8788',
            binaryPath: null,
          },
          sunshineDetected: false,
          rdpEnabled: false,
        },
        sampledAt: new Date().toISOString(),
      })),
    } as unknown as DesktopNativeBridge;
    const telemetry = new DesktopSystemTelemetryService({
      desktopBridge,
      serverVersion: '2.11.7',
      openUuConfigPaths: [cfgPath],
      probes: { cpus: () => [] },
    });

    const announcePayloads: Array<Record<string, unknown>> = [];
    const agentHubClient = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson: vi.fn(async (_method: string, _path: string, payload?: Record<string, unknown>) => {
        if (payload) announcePayloads.push(payload);
        return { ok: true, status: 200, body: { ok: true } };
      }),
    } as unknown as AgentHubGatewayClient;

    const bridge = new CrossDeviceBridge(agentHubClient, telemetry, undefined, null);
    bridge.updateConfig({ allowRemoteDeviceControl: true, reuseRunnerForRemoteControl: true });

    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      // 1. Cold cache -> running is null, host_running omitted, zero subprocess spawns
      expect(telemetry.getRemoteControlHostInfo().running).toBeNull();
      expect(await bridge.announceLocalRemoteControl('dev-local-1')).toBe(true);
      expect(announcePayloads[0]).toEqual({
        device_code: '246813579',
        tailnet_coord_url: 'http://100.64.0.42:8787',
        tailnet_relay_url: 'ws://100.64.0.42:8788',
        public_coord_url: '',
        public_relay_url: '',
      });
      expect(Object.prototype.hasOwnProperty.call(announcePayloads[0], 'host_running')).toBe(false);
      expect(desktopBridge.systemStatus).not.toHaveBeenCalled();

      // 2. Fresh cached native snapshot -> running is boolean, host_running included
      await telemetry.getSnapshot(false);
      expect(typeof telemetry.getRemoteControlHostInfo().running).toBe('boolean');
      expect(await bridge.announceLocalRemoteControl('dev-local-1')).toBe(true);
      expect(announcePayloads[1]).toMatchObject({
        device_code: '246813579',
        host_running: false,
      });

      // 3. After 2.5s TTL expires -> running reverts to null and host_running is omitted again
      vi.advanceTimersByTime(3_000);
      expect(telemetry.getRemoteControlHostInfo().running).toBeNull();
      expect(await bridge.announceLocalRemoteControl('dev-local-1')).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(announcePayloads[2], 'host_running')).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });

  it('preserves tri-state nullable hostRunning across /remote-control/session, pc_control, and POST /v1/remote-control/session', async () => {
    const cases: Array<{ label: string; body: Record<string, unknown>; expected: boolean | null }> = [
      { label: 'omitted', body: { device_code: '111-222-333' }, expected: null },
      { label: 'explicit null', body: { device_code: '111-222-333', host_running: null }, expected: null },
      { label: 'string', body: { device_code: '111-222-333', host_running: 'true' }, expected: null },
      { label: 'explicit false', body: { device_code: '111-222-333', host_running: false }, expected: false },
      { label: 'explicit true', body: { device_code: '111-222-333', host_running: true }, expected: true },
    ];

    for (const testCase of cases) {
      const agentHubClient = {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: vi.fn(async () => ({ ok: true, status: 200, body: testCase.body })),
      } as unknown as AgentHubGatewayClient;
      const bridge = new CrossDeviceBridge(agentHubClient, undefined, undefined, null);
      const ctx = makeRouteCtx(bridge, agentHubClient);

      const plan = await bridge.resolveRunnerRemoteControlSession({ runnerId: 'remote-pc-tri' });
      expect(plan.ok, testCase.label).toBe(true);
      expect(plan.hostRunning, testCase.label).toBe(testCase.expected);

      const toolRes = await bridge.executeTool('pc_control', {
        runnerId: 'remote-pc-tri',
        action: 'remote_control_info',
      });
      expect(toolRes.ok, testCase.label).toBe(true);
      expect((toolRes.data as { hostRunning: boolean | null }).hostRunning, testCase.label).toBe(testCase.expected);

      const sessionRes = createMockResponse();
      await handleEmbeddedAgentHubRoute(
        createMockRequest('POST', '/v1/remote-control/session', { runnerId: 'remote-pc-tri' }),
        sessionRes.res,
        new URL('http://127.0.0.1/v1/remote-control/session'),
        ctx,
      );
      expect(sessionRes.statusCode, testCase.label).toBe(200);
      expect(JSON.parse(sessionRes.bodyText).hostRunning, testCase.label).toBe(testCase.expected);
    }

    // Manual mode returns hostRunning: null
    const manualClient = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson: vi.fn(async () => ({ ok: true, status: 200, body: { device_code: '111-222-333', host_running: true } })),
    } as unknown as AgentHubGatewayClient;
    const manualBridge = new CrossDeviceBridge(manualClient, undefined, undefined, null);
    manualBridge.updateConfig({ reuseRunnerForRemoteControl: false });
    const manualPlan = await manualBridge.resolveRunnerRemoteControlSession({ runnerId: 'remote-pc-tri' });
    expect(manualPlan.ok).toBe(false);
    expect(manualPlan.source).toBe('manual');
    expect(manualPlan.hostRunning).toBeNull();
  });

  it('preserves tri-state nullable hostRunning across /system fallback and local telemetry', async () => {
    const fallbackCases: Array<{ label: string; openuu: Record<string, unknown>; expected: boolean | null }> = [
      { label: 'fallback omitted', openuu: { deviceCode: '444555666' }, expected: null },
      { label: 'fallback null', openuu: { deviceCode: '444555666', running: null }, expected: null },
      { label: 'fallback string', openuu: { deviceCode: '444555666', running: 'false' }, expected: null },
      { label: 'fallback false', openuu: { deviceCode: '444555666', running: false }, expected: false },
      { label: 'fallback true', openuu: { deviceCode: '444555666', running: true }, expected: true },
    ];

    for (const testCase of fallbackCases) {
      const agentHubClient = {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: vi.fn(async (method: string) =>
          method === 'POST'
            ? { ok: false, status: 404, body: { error: 'not_found' } }
            : { ok: true, status: 200, body: { system: { remoteDesktop: { openuu: testCase.openuu } } } },
        ),
      } as unknown as AgentHubGatewayClient;
      const bridge = new CrossDeviceBridge(agentHubClient, undefined, undefined, null);
      const plan = await bridge.resolveRunnerRemoteControlSession({ runnerId: 'remote-pc-fallback' });
      expect(plan.ok, testCase.label).toBe(true);
      expect(plan.source, testCase.label).toBe('osmat-runner');
      expect(plan.hostRunning, testCase.label).toBe(testCase.expected);
    }

    for (const running of [null, false, true] as const) {
      const telemetry = {
        getSnapshot: vi.fn(async () => ({
          ok: true,
          source: 'osmat-node',
          hostname: 'LOCAL-WORKSTATION',
          remoteDesktop: {
            openuu: { installed: true, serviceInstalled: false, running, deviceCode: '777888999', coordUrl: 'http://100.64.0.9:8787' },
          },
        })),
      } as unknown as DesktopSystemTelemetryService;
      const agentHubClient = {
        getStatusSummary: () => ({ configured: false, hasAuth: false }),
        proxyJson: vi.fn(),
      } as unknown as AgentHubGatewayClient;
      const bridge = new CrossDeviceBridge(agentHubClient, telemetry, undefined, null);
      const plan = await bridge.resolveRunnerRemoteControlSession({ isLocalHost: true });
      expect(plan.ok).toBe(true);
      expect(plan.source).toBe('local-telemetry');
      expect(plan.hostRunning).toBe(running);
    }
  });
});

/**
 * Behavioral regression tests for:
 * 1. Local-direct `GET /v3/remote/runners/:id/system` during gateway outages & fallback when telemetry is absent
 * 2. Bounded (`timeoutMs=10s`, `maxRetries=0`) and coalesced remote `/system` reads with isolated caller aborts and forced bypass
 * 3. Mid-flight client disconnect `AbortSignal` propagation across five routes and HTTP 499 `CLIENT_ABORTED` mapping
 * Author: Tanner
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import type { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import type { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { crossDeviceToolErrorStatus } from '../src/cross-device-session-helpers.js';
import type { DesktopSystemTelemetryService } from '../src/desktop-system-telemetry.js';
import type { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { ProductStore } from '../src/product-store.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';
import type { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';

interface MockResponse {
  res: ServerResponse;
  statusCode: number;
  headers: Record<string, unknown>;
  bodyText: string;
  writeHeadCalls: number;
  disconnectClient: () => void;
}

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

function createMockResponse(): MockResponse {
  const emitter = new EventEmitter();
  const state: MockResponse = {
    res: null as unknown as ServerResponse,
    statusCode: 0,
    headers: {},
    bodyText: '',
    writeHeadCalls: 0,
    disconnectClient: () => {
      (res as unknown as { destroyed: boolean }).destroyed = true;
      emitter.emit('close');
    },
  };
  const res = Object.assign(emitter, {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead(status: number, headers?: Record<string, unknown>) {
      state.writeHeadCalls += 1;
      state.statusCode = status;
      state.headers = headers ?? {};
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

function makeFakeSnapshot(hostname: string) {
  return {
    ok: true,
    source: 'node-os',
    hostname,
    osName: 'Linux',
    osVersion: '6.8',
    arch: 'x64',
    activityState: 'active',
    idleSeconds: 0,
    power: { source: 'ac', batteryPct: null, charging: null },
    cpu: { model: 'Test CPU', logicalCores: 8, usagePct: 12.5 },
    memory: { totalBytes: 16_000_000_000, availableBytes: 8_000_000_000, usedBytes: 8_000_000_000, usedPct: 50 },
    disk: { mount: '/', totalBytes: 100_000_000_000, freeBytes: 50_000_000_000, usedBytes: 50_000_000_000, usedPct: 50 },
    version: { component: 'osmat-server', currentVersion: '2.10.9', upToDate: null },
    sampledAt: '2026-12-24T12:00:00.000Z',
    cached: false,
    staleAfterMs: 30_000,
  };
}

describe('System telemetry routing, coalescing, and client abort propagation', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeStore(): ProductStore {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-sys-route-'));
    tempDirs.push(dir);
    const store = new ProductStore(dir);
    store.updateSettings({
      agentHubBaseUrl: 'http://127.0.0.1:49999',
      agentHubToken: 'test-token',
    });
    return store;
  }

  function makeRouteCtx(overrides: Partial<AgentHubRouteContext> & { productStore: ProductStore; agentHubClient: AgentHubGatewayClient }): AgentHubRouteContext {
    return {
      workspaceBrowser: {
        listWorkspaces: vi.fn(async () => []),
        resolveRegisteredWorkspacePath: vi.fn(() => null),
      } as unknown as RegisteredWorkspaceBrowser,
      runnerSidecar: {
        getStatus: vi.fn(async () => ({ state: 'stopped', running: false, binaryFound: false })),
        hasConfirmedBindingFor: vi.fn(() => ({ bound: false, deviceId: null, boundGateway: null, routes: [] })),
      } as unknown as AgentHubRunnerSidecarManager,
      ...overrides,
    };
  }

  it('serves local GET /v3/remote/runners/:id/system directly from systemTelemetry during gateway 503 outage and falls through when telemetry is absent', async () => {
    const productStore = makeStore();
    let gatewayCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      gatewayCalls += 1;
      return new Response(JSON.stringify({ error: 'gateway_down' }), { status: 503 });
    };
    const agentHubClient = new AgentHubGatewayClient(productStore, fetchImpl);
    const getSnapshot = vi.fn(async (force?: boolean) => ({ ...makeFakeSnapshot('LOCAL-HOST'), forced: Boolean(force) }));
    const localRunnerDirect = {
      matchesLocalRunnerId: vi.fn(async (id: string) => id === 'runner-local-1'),
    } as unknown as LocalOsmatRunnerDirectClient;

    const ctx = makeRouteCtx({
      productStore,
      agentHubClient,
      localRunnerDirect,
      systemTelemetry: { getSnapshot } as unknown as DesktopSystemTelemetryService,
    });

    // 1. Local runner served directly -> HTTP 200, 0 gateway calls, force flag forwarded
    const req1 = createMockRequest('GET', '/v3/remote/runners/runner-local-1/system?force=1');
    const mockRes1 = createMockResponse();
    const handled1 = await handleEmbeddedAgentHubRoute(req1, mockRes1.res, new URL('http://127.0.0.1/v3/remote/runners/runner-local-1/system?force=1'), ctx);
    expect(handled1).toBe(true);
    expect(mockRes1.statusCode).toBe(200);
    expect(JSON.parse(mockRes1.bodyText)).toMatchObject({ ok: true, hostname: 'LOCAL-HOST', forced: true });
    expect(getSnapshot).toHaveBeenCalledWith(true);
    expect(gatewayCalls).toBe(0);

    // 2. When ctx.systemTelemetry is undefined, fall through to bounded gateway proxy (1 call, maxRetries=0)
    const ctxNoTelemetry = makeRouteCtx({ productStore, agentHubClient, localRunnerDirect });
    const req2 = createMockRequest('GET', '/v3/remote/runners/runner-local-1/system');
    const mockRes2 = createMockResponse();
    const handled2 = await handleEmbeddedAgentHubRoute(req2, mockRes2.res, new URL('http://127.0.0.1/v3/remote/runners/runner-local-1/system'), ctxNoTelemetry);
    expect(handled2).toBe(true);
    expect(mockRes2.statusCode).toBe(503);
    expect(gatewayCalls).toBe(1);
  });

  it('coalesces concurrent non-forced remote /system calls with maxRetries=0, isolates caller aborts, and bypasses coalescing on forced refreshes', async () => {
    const productStore = makeStore();

    // 1. Two concurrent non-forced remote /system 503s -> 1 upstream call total (instead of 6)
    let release503!: () => void;
    let calls503 = 0;
    const fetch503: typeof fetch = async () => {
      calls503 += 1;
      await new Promise<void>((r) => { release503 = r; });
      return new Response(JSON.stringify({ error: 'service_unavailable' }), { status: 503 });
    };
    const client503 = new AgentHubGatewayClient(productStore, fetch503);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = client503.proxyJson('GET', '/v3/remote/runners/remote-1/system', undefined, { signal: ac1.signal });
    const p2 = client503.proxyJson('GET', '/v3/remote/runners/remote-1/system', undefined, { signal: ac2.signal });
    await vi.waitFor(() => expect(calls503).toBe(1));
    release503();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls503).toBe(1);
    expect(r1.status).toBe(503);
    expect(r2.status).toBe(503);

    // 2. Caller 1 aborts mid-flight -> caller 1 gets 499, shared upstream fetch continues for caller 2
    let releaseOk!: () => void;
    let callsOk = 0;
    let upstreamSignalAborted = false;
    const fetchOk: typeof fetch = async (_url, init) => {
      callsOk += 1;
      init?.signal?.addEventListener('abort', () => { upstreamSignalAborted = true; });
      await new Promise<void>((r) => { releaseOk = r; });
      return new Response(JSON.stringify({ hostname: 'REMOTE-BOX', cpu: { usagePct: 22 } }), { status: 200 });
    };
    const clientOk = new AgentHubGatewayClient(productStore, fetchOk);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const shared1 = clientOk.proxyJson('GET', '/v3/remote/runners/remote-2/system', undefined, { signal: c1.signal });
    const shared2 = clientOk.proxyJson('GET', '/v3/remote/runners/remote-2/system', undefined, { signal: c2.signal });
    await vi.waitFor(() => expect(callsOk).toBe(1));
    c1.abort();
    expect(await shared1).toMatchObject({ ok: false, status: 499, code: 'CLIENT_ABORTED' });
    expect(upstreamSignalAborted).toBe(false);
    releaseOk();
    expect(await shared2).toMatchObject({ ok: true, status: 200, body: { ok: true, hostname: 'REMOTE-BOX' } });
    expect(callsOk).toBe(1);

    // 3. Forced refreshes (?force=1 and ?force=true) bypass inFlightGets coalescing and still use maxRetries=0
    const resolvers: Array<() => void> = [];
    let forcedCalls = 0;
    const fetchForced: typeof fetch = async () => {
      forcedCalls += 1;
      const idx = forcedCalls;
      await new Promise<void>((r) => { resolvers.push(r); });
      return new Response(JSON.stringify({ seq: idx }), { status: idx === 1 ? 503 : 200 });
    };
    const clientForced = new AgentHubGatewayClient(productStore, fetchForced);
    const f1 = clientForced.proxyJson('GET', '/v3/remote/runners/remote-3/system?force=1');
    const f2 = clientForced.proxyJson('GET', '/v3/remote/runners/remote-3/system?force=true');
    const f3 = clientForced.proxyJson('GET', '/v3/remote/runners/remote-3/system?force=1');
    await vi.waitFor(() => expect(forcedCalls).toBe(3));
    for (const r of resolvers) r();
    const [fr1, fr2, fr3] = await Promise.all([f1, f2, f3]);
    expect(forcedCalls).toBe(3);
    expect(fr1.status).toBe(503);
    expect(fr2.status).toBe(200);
    expect(fr3.status).toBe(200);
  });

  it('propagates live AbortSignal on all five routes on mid-flight disconnect and maps CLIENT_ABORTED to HTTP 499', async () => {
    expect(crossDeviceToolErrorStatus({ ok: false, code: 'CLIENT_ABORTED' })).toBe(499);
    expect(crossDeviceToolErrorStatus({ ok: true })).toBe(200);
    expect(crossDeviceToolErrorStatus({ ok: false, code: 'UNKNOWN_FAILURE' })).toBe(502);

    const productStore = makeStore();
    const observedSignals: Record<string, AbortSignal | undefined> = {};

    // Helper to create a deferred promise that captures signal and resolves after client disconnects
    const makeDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    };

    const sysDef = makeDeferred();
    const peersDef = makeDeferred();
    const invokeDef = makeDeferred();
    const rcDef = makeDeferred();
    const statusDef = makeDeferred();

    const systemTelemetry = {
      getSnapshot: vi.fn(async () => {
        await sysDef.promise;
        return makeFakeSnapshot('LOCAL-HOST');
      }),
    } as unknown as DesktopSystemTelemetryService;

    const crossDeviceBridge = {
      listPeers: vi.fn(async (opts?: { signal?: AbortSignal }) => {
        observedSignals.peers = opts?.signal;
        await peersDef.promise;
        return { ok: true, pcs: [], phones: [] };
      }),
      executeTool: vi.fn(async (_tool: string, _input: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
        observedSignals.invoke = opts?.signal;
        await invokeDef.promise;
        return { ok: false, code: 'CLIENT_ABORTED', message: 'Client disconnected.' };
      }),
      resolveRunnerRemoteControlSession: vi.fn(async (params: { signal?: AbortSignal }) => {
        observedSignals.rc = params.signal;
        await rcDef.promise;
        return { ok: false, source: 'manual' };
      }),
    } as unknown as CrossDeviceBridge;

    const agentHubClient = {
      getStatusSummary: vi.fn(() => ({ configured: true, baseUrl: 'http://127.0.0.1:49999', hasAuth: true, authFingerprint: 'fp' })),
      proxyJson: vi.fn(async (_method: string, _path: string, _payload?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
        observedSignals.status = opts?.signal;
        await statusDef.promise;
        return { ok: false, status: 499, code: 'CLIENT_ABORTED', body: { ok: false, error: 'CLIENT_ABORTED' } };
      }),
    } as unknown as AgentHubGatewayClient;

    const ctx = makeRouteCtx({ productStore, agentHubClient, systemTelemetry, crossDeviceBridge });

    // 1. GET /v1/desktop/system-status
    const sysRes = createMockResponse();
    const sysTask = handleEmbeddedAgentHubRoute(createMockRequest('GET', '/v1/desktop/system-status'), sysRes.res, new URL('http://127.0.0.1/v1/desktop/system-status'), ctx);
    await vi.waitFor(() => expect(systemTelemetry.getSnapshot).toHaveBeenCalledTimes(1));
    sysRes.disconnectClient();
    sysDef.resolve();
    expect(await sysTask).toBe(true);
    expect(sysRes.writeHeadCalls).toBe(0);

    // 2. GET /v1/cross-device/peers
    const peersRes = createMockResponse();
    const peersTask = handleEmbeddedAgentHubRoute(createMockRequest('GET', '/v1/cross-device/peers'), peersRes.res, new URL('http://127.0.0.1/v1/cross-device/peers'), ctx);
    await vi.waitFor(() => expect(observedSignals.peers).toBeDefined());
    expect(observedSignals.peers?.aborted).toBe(false);
    peersRes.disconnectClient();
    expect(observedSignals.peers?.aborted).toBe(true);
    peersDef.resolve();
    expect(await peersTask).toBe(true);
    expect(peersRes.writeHeadCalls).toBe(0);

    // 3. POST /v1/cross-device/invoke (signal created AFTER readJsonBody -> not prematurely aborted)
    const invokeRes = createMockResponse();
    const invokeTask = handleEmbeddedAgentHubRoute(
      createMockRequest('POST', '/v1/cross-device/invoke', { tool: 'pc_list_devices', input: {} }),
      invokeRes.res,
      new URL('http://127.0.0.1/v1/cross-device/invoke'),
      ctx,
    );
    await vi.waitFor(() => expect(observedSignals.invoke).toBeDefined());
    expect(observedSignals.invoke?.aborted).toBe(false);
    invokeRes.disconnectClient();
    expect(observedSignals.invoke?.aborted).toBe(true);
    invokeDef.resolve();
    expect(await invokeTask).toBe(true);
    expect(invokeRes.writeHeadCalls).toBe(0);

    // 4. POST /v1/remote-control/session (signal created AFTER readJsonBody -> not prematurely aborted)
    const rcRes = createMockResponse();
    const rcTask = handleEmbeddedAgentHubRoute(
      createMockRequest('POST', '/v1/remote-control/session', { runnerId: 'remote-1', isLocalHost: false }),
      rcRes.res,
      new URL('http://127.0.0.1/v1/remote-control/session'),
      ctx,
    );
    await vi.waitFor(() => expect(observedSignals.rc).toBeDefined());
    expect(observedSignals.rc?.aborted).toBe(false);
    rcRes.disconnectClient();
    expect(observedSignals.rc?.aborted).toBe(true);
    rcDef.resolve();
    expect(await rcTask).toBe(true);
    expect(rcRes.writeHeadCalls).toBe(0);

    // 5. GET /v1/agenthub/status
    const statusRes = createMockResponse();
    const statusTask = handleEmbeddedAgentHubRoute(
      createMockRequest('GET', '/v1/agenthub/status'),
      statusRes.res,
      new URL('http://127.0.0.1/v1/agenthub/status'),
      ctx,
    );
    await vi.waitFor(() => expect(observedSignals.status).toBeDefined());
    expect(observedSignals.status?.aborted).toBe(false);
    statusRes.disconnectClient();
    expect(observedSignals.status?.aborted).toBe(true);
    statusDef.resolve();
    expect(await statusTask).toBe(true);
    expect(statusRes.writeHeadCalls).toBe(0);

    // 6. Verify HTTP 499 returned when executeTool returns CLIENT_ABORTED on an open response
    const abortBridge = {
      executeTool: vi.fn(async () => ({ ok: false, code: 'CLIENT_ABORTED', message: 'Upstream aborted.' })),
    } as unknown as CrossDeviceBridge;
    const invoke499Res = createMockResponse();
    await handleEmbeddedAgentHubRoute(
      createMockRequest('POST', '/v1/cross-device/invoke', { tool: 'pc_list_devices', input: {} }),
      invoke499Res.res,
      new URL('http://127.0.0.1/v1/cross-device/invoke'),
      makeRouteCtx({ productStore, agentHubClient, crossDeviceBridge: abortBridge }),
    );
    expect(invoke499Res.statusCode).toBe(499);
    expect(JSON.parse(invoke499Res.bodyText)).toMatchObject({ ok: false, code: 'CLIENT_ABORTED' });
  });
});

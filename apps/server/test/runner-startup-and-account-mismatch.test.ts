/**
 * Regression tests for `tauri-host` startup auto-bind preflight, fresh post-login status probing,
 * and account binding mismatch exposure on `/v1/desktop/osmat-runner/status`.
 * Kept in a dedicated file to respect the 800-line file size gate.
 * Author: Tanner
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { hasConfirmedRunnerBindingFor } from '../src/osmat-runner-migration.js';
import { handleEmbeddedAgentHubRoute } from '../src/routes-agenthub-v3.js';
import { enrichRunnerAccountBindingStatus, tryAutoBindRunnerAfterLogin } from '../src/runner-bind-helpers.js';
import { resolveAutoBindPreflightFailure, type DesktopRunnerStatus } from '../src/runner-status-probe.js';

const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeValidIdentity(dir: string): string {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const pubBytes = spki.subarray(spki.length - 32);
  const privBytes = pkcs8.subarray(pkcs8.length - 32);
  const deviceId = `dev_${createHash('sha256').update(pubBytes).digest('hex').slice(0, 32)}`;
  writeFileSync(
    join(dir, 'identity.json'),
    JSON.stringify({
      version: 1,
      device_id: deviceId,
      public_key: pubBytes.toString('hex'),
      private_key: privBytes.toString('hex'),
      created_at: '2026-01-01T00:00:00Z',
    }),
    'utf8',
  );
  return deviceId;
}

function makeRunnerStatus(overrides: Partial<DesktopRunnerStatus> = {}): DesktopRunnerStatus {
  return {
    state: 'stopped',
    running: false,
    managedByOsmat: false,
    supervisedBy: 'tauri-host',
    portOccupiedByOther: false,
    runnerStarting: false,
    hostNotRunning: false,
    binaryFound: true,
    binaryName: 'osmat-runner.exe',
    binaryPath: '/fake/osmat-runner.exe',
    port: 4200,
    consoleUrl: 'http://127.0.0.1:4200',
    deviceId: null,
    deviceName: null,
    boundGateway: null,
    configDir: '/fake/.Osmat/runner',
    configSource: 'osmat-home',
    unifiedHomeActive: true,
    legacyMigrationAvailable: false,
    pid: null,
    lastError: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveAutoBindPreflightFailure for tauri-host startup', () => {
  it('allows tauri-host startup when runnerStarting is true and hostNotRunning is not true', () => {
    expect(
      resolveAutoBindPreflightFailure(
        makeRunnerStatus({ supervisedBy: 'tauri-host', running: false, runnerStarting: true, hostNotRunning: false }),
      ),
    ).toBeNull();
    expect(
      resolveAutoBindPreflightFailure(
        makeRunnerStatus({ supervisedBy: 'tauri-host', running: false, runnerStarting: true, hostNotRunning: undefined }),
      ),
    ).toBeNull();
  });

  it('still blocks hostNotRunning, portOccupiedByOther, and truly stopped tauri-host states', () => {
    expect(
      resolveAutoBindPreflightFailure(
        makeRunnerStatus({ supervisedBy: 'tauri-host', running: false, runnerStarting: true, hostNotRunning: true }),
      ),
    ).toMatchObject({ ok: false, statusCode: 409, error: 'RUNNER_NOT_RUNNING' });

    expect(
      resolveAutoBindPreflightFailure(
        makeRunnerStatus({ supervisedBy: 'tauri-host', running: false, runnerStarting: true, portOccupiedByOther: true }),
      ),
    ).toMatchObject({ ok: false, statusCode: 409, error: 'RUNNER_PORT_CONFLICT' });

    expect(
      resolveAutoBindPreflightFailure(
        makeRunnerStatus({ supervisedBy: 'tauri-host', running: false, runnerStarting: false, hostNotRunning: false }),
      ),
    ).toMatchObject({ ok: false, statusCode: 409, error: 'RUNNER_NOT_RUNNING' });
  });
});

describe('host-supervised startup auto-bind & fresh post-login probe', () => {
  it('handleDesktopRunnerAutoBindRoute waits for tauri-host runnerStarting and binds cleanly', async () => {
    const root = makeTmp('osmat-tauri-startup-route-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    let statusCalls = 0;
    let boundDeviceId = '';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/status')) {
        statusCalls += 1;
        if (statusCalls <= 2) {
          return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
        }
        return Response.json({ type: 'status', result: { host_generation: 'gen-tauri-1', remote_connected: true } });
      }
      if (url.endsWith('/api/csrf')) {
        return Response.json({ csrf_token: 'csrf-1' });
      }
      if (url.endsWith('/api/device/bind')) {
        boundDeviceId = writeValidIdentity(osmatRunnerDir);
        writeFileSync(
          join(osmatRunnerDir, 'binding.json'),
          JSON.stringify({ device_id: boundDeviceId, gateway: 'https://hub.example.test', registered: true }),
          'utf8',
        );
        return Response.json({ ok: true, device_id: boundDeviceId, gateway: 'https://hub.example.test' });
      }
      return new Response('not found', { status: 404 });
    });

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14221,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      hostSupervisedWaitMs: 2_000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const createDeviceBindingCode = vi.fn(async () => ({
      ok: true,
      status: 200,
      bindingCode: 'BIND-TAURI-1',
      baseUrl: 'https://hub.example.test',
    }));

    const httpSrv = createHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, {
        workspaceBrowser: {} as never,
        productStore: {} as never,
        runnerSidecar: sidecar,
        agentHubClient: {
          loginGeneration: 1,
          getStatusSummary: () => ({
            configured: true,
            hasAuth: true,
            baseUrl: 'https://hub.example.test',
            authFingerprint: 'fp-user-a',
          }),
          createDeviceBindingCode,
        } as never,
      });
    });

    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const addr = httpSrv.address();
    if (!addr || typeof addr === 'string') throw new Error('missing http listener');
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const res = await fetch(`${base}/v1/desktop/osmat-runner/auto-bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const json = (await res.json()) as {
        ok: boolean;
        deviceId?: string;
        boundGateway?: string;
        status?: DesktopRunnerStatus;
      };
      expect(res.status).toBe(200);
      expect(json.ok).toBe(true);
      expect(json.deviceId).toBe(boundDeviceId);
      expect(json.boundGateway).toBe('https://hub.example.test');
      expect(json.status?.accountBindingConfirmed).toBe(true);
      expect(json.status?.accountBindingMismatch).toBe(false);
      expect(statusCalls).toBeGreaterThanOrEqual(3);
      expect(createDeviceBindingCode).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });

  it('tryAutoBindRunnerAfterLogin forces getStatus(true), bypasses stale cache, and waits for tauri-host startup', async () => {
    const root = makeTmp('osmat-tauri-startup-login-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    let phase: 'stopped' | 'starting' | 'ready' = 'stopped';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/status')) {
        if (phase === 'stopped') throw new Error('ECONNREFUSED');
        if (phase === 'starting') {
          phase = 'ready';
          return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
        }
        return Response.json({ type: 'status', result: { host_generation: 'gen-login-1', remote_connected: true } });
      }
      if (url.endsWith('/api/csrf')) return Response.json({ csrf_token: 'csrf-login' });
      if (url.endsWith('/api/device/bind')) {
        writeFileSync(join(osmatRunnerDir, 'identity.json'), JSON.stringify({ device_id: 'dev-login-1' }), 'utf8');
        writeFileSync(
          join(osmatRunnerDir, 'binding.json'),
          JSON.stringify({ device_id: 'dev-login-1', gateway: 'https://hub.example.test', registered: true }),
          'utf8',
        );
        return Response.json({ ok: true, device_id: 'dev-login-1', gateway: 'https://hub.example.test' });
      }
      return new Response('not found', { status: 404 });
    });

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14222,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      hostSupervisedWaitMs: 2_000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Prime stale cache with a stopped snapshot
    const cachedStopped = await sidecar.getStatus(true);
    expect(cachedStopped.running).toBe(false);
    expect(cachedStopped.runnerStarting).toBe(false);

    // Runner transitions to daemon_starting before post-login auto-bind runs
    phase = 'starting';
    const getStatusSpy = vi.spyOn(sidecar, 'getStatus');
    const outcomeBody: Record<string, unknown> = {};
    await tryAutoBindRunnerAfterLogin(
      {
        workspaceBrowser: {} as never,
        productStore: {} as never,
        runnerSidecar: sidecar,
        agentHubClient: {
          createDeviceBindingCode: async () => ({
            ok: true,
            status: 200,
            bindingCode: 'BIND-LOGIN-1',
            baseUrl: 'https://hub.example.test',
          }),
        } as never,
      },
      outcomeBody,
      'https://hub.example.test',
      'fp-login-1',
      () => true,
    );

    expect(getStatusSpy).toHaveBeenCalledWith(true);
    expect(outcomeBody.runnerBinding).toEqual({
      attempted: true,
      bound: true,
      alreadyBound: false,
      deviceId: 'dev-login-1',
    });
  });
});

describe('GET /v1/desktop/osmat-runner/status account binding mismatch exposure', () => {
  it('exposes accountBindingConfirmed and accountBindingMismatch across confirmed, mismatched, different-gateway, and unauthenticated states', async () => {
    const root = makeTmp('osmat-account-mismatch-status-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    const deviceId = writeValidIdentity(osmatRunnerDir);
    writeFileSync(
      join(osmatRunnerDir, 'binding.json'),
      JSON.stringify({ device_id: deviceId, gateway: 'https://hub.example.test', registered: true }),
      'utf8',
    );
    writeFileSync(
      join(osmatRunnerDir, 'gateway-sync.json'),
      JSON.stringify({ gatewayUrl: 'https://hub.example.test', authFingerprint: 'fp-account-1' }),
      'utf8',
    );

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14223,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      fetchImpl: (async () =>
        Response.json({ type: 'status', result: { host_generation: 'gen-acct', remote_connected: true } })) as unknown as typeof fetch,
    });

    let summary = {
      configured: true,
      hasAuth: true,
      baseUrl: 'https://hub.example.test',
      authFingerprint: 'fp-account-1',
    };

    const httpSrv = createHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, {
        workspaceBrowser: {} as never,
        productStore: {} as never,
        runnerSidecar: sidecar,
        agentHubClient: {
          getStatusSummary: () => summary,
        } as never,
      });
    });

    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const addr = httpSrv.address();
    if (!addr || typeof addr === 'string') throw new Error('missing http listener');
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const query = async () => {
        const res = await fetch(`${base}/v1/desktop/osmat-runner/status`);
        const data = (await res.json()) as { ok: boolean; runner: DesktopRunnerStatus };
        return data.runner;
      };

      // 1) Confirmed same account & gateway
      const confirmed = await query();
      expect(confirmed.accountBindingConfirmed).toBe(true);
      expect(confirmed.accountBindingMismatch).toBe(false);

      // 2) Same gateway, switched to a different account -> mismatch!
      summary = {
        configured: true,
        hasAuth: true,
        baseUrl: 'https://hub.example.test/',
        authFingerprint: 'fp-account-2',
      };
      const mismatched = await query();
      expect(mismatched.accountBindingConfirmed).toBe(false);
      expect(mismatched.accountBindingMismatch).toBe(true);

      // 3) Different gateway -> unconfirmed, but gatewayMismatch handles it (not accountBindingMismatch)
      summary = {
        configured: true,
        hasAuth: true,
        baseUrl: 'https://other-hub.example.test',
        authFingerprint: 'fp-account-2',
      };
      const otherGateway = await query();
      expect(otherGateway.accountBindingConfirmed).toBe(false);
      expect(otherGateway.accountBindingMismatch).toBe(false);

      // 4) Unauthenticated -> fields omitted
      summary = {
        configured: true,
        hasAuth: false,
        baseUrl: 'https://hub.example.test',
        authFingerprint: '',
      };
      const unauth = await query();
      expect(unauth.accountBindingConfirmed).toBeUndefined();
      expect(unauth.accountBindingMismatch).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });

  it('enriches account binding fields across POST /migrate-legacy, POST /start, POST /stop (including 409), and GET /v1/agenthub/overview', async () => {
    const root = makeTmp('osmat-all-routes-enrich-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    const deviceId = writeValidIdentity(osmatRunnerDir);
    writeFileSync(
      join(osmatRunnerDir, 'binding.json'),
      JSON.stringify({ device_id: deviceId, gateway: 'https://hub.example.test', registered: true }),
      'utf8',
    );
    writeFileSync(
      join(osmatRunnerDir, 'gateway-sync.json'),
      JSON.stringify({ gatewayUrl: 'https://hub.example.test', authFingerprint: 'fp-account-1' }),
      'utf8',
    );

    let externalAlive = true;
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14224,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      fetchImpl: (async () => {
        if (!externalAlive) throw new Error('ECONNREFUSED');
        return Response.json({ type: 'status', result: { host_generation: 'gen-routes', remote_connected: true } });
      }) as unknown as typeof fetch,
    });

    let summary = {
      configured: true,
      hasAuth: true,
      baseUrl: 'https://hub.example.test',
      authFingerprint: 'fp-account-2',
    };

    const httpSrv = createHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, {
        workspaceBrowser: { listWorkspaces: async () => [] } as never,
        productStore: {} as never,
        runnerSidecar: sidecar,
        agentHubClient: {
          getStatusSummary: () => summary,
          proxyJson: async () => ({ ok: true, status: 200, body: { runners: [], sessions: [] } }),
        } as never,
      });
    });

    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const addr = httpSrv.address();
    if (!addr || typeof addr === 'string') throw new Error('missing http listener');
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      // Mismatched account: all 4 routes must expose accountBindingConfirmed=false, accountBindingMismatch=true
      const migrateRes = await fetch(`${base}/v1/desktop/osmat-runner/migrate-legacy`, { method: 'POST' });
      const migrateJson = (await migrateRes.json()) as { ok: boolean; runner: DesktopRunnerStatus };
      expect(migrateRes.status).toBe(200);
      expect(migrateJson.runner.accountBindingConfirmed).toBe(false);
      expect(migrateJson.runner.accountBindingMismatch).toBe(true);

      const startRes = await fetch(`${base}/v1/desktop/osmat-runner/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const startJson = (await startRes.json()) as { ok: boolean; runner: DesktopRunnerStatus };
      expect(startRes.status).toBe(200);
      expect(startJson.runner.accountBindingConfirmed).toBe(false);
      expect(startJson.runner.accountBindingMismatch).toBe(true);

      // External runner protected -> preserves 409 EXTERNAL_RUNNER_PROTECTED while still enriching runner status
      const stopProtectedRes = await fetch(`${base}/v1/desktop/osmat-runner/stop`, { method: 'POST' });
      const stopProtectedJson = (await stopProtectedRes.json()) as {
        ok: boolean;
        error?: string;
        runner: DesktopRunnerStatus;
      };
      expect(stopProtectedRes.status).toBe(409);
      expect(stopProtectedJson.ok).toBe(false);
      expect(stopProtectedJson.error).toBe('EXTERNAL_RUNNER_PROTECTED');
      expect(stopProtectedJson.runner.accountBindingConfirmed).toBe(false);
      expect(stopProtectedJson.runner.accountBindingMismatch).toBe(true);

      const overviewRes = await fetch(`${base}/v1/agenthub/overview`);
      const overviewJson = (await overviewRes.json()) as { ok: boolean; runner: DesktopRunnerStatus };
      expect(overviewRes.status).toBe(200);
      expect(overviewJson.runner.accountBindingConfirmed).toBe(false);
      expect(overviewJson.runner.accountBindingMismatch).toBe(true);

      // Matching account & stopped runner -> stop returns 200 with confirmed=true, mismatch=false
      externalAlive = false;
      summary = {
        configured: true,
        hasAuth: true,
        baseUrl: 'https://hub.example.test',
        authFingerprint: 'fp-account-1',
      };
      const stopOkRes = await fetch(`${base}/v1/desktop/osmat-runner/stop`, { method: 'POST' });
      const stopOkJson = (await stopOkRes.json()) as { ok: boolean; runner: DesktopRunnerStatus };
      expect(stopOkRes.status).toBe(200);
      expect(stopOkJson.ok).toBe(true);
      expect(stopOkJson.runner.accountBindingConfirmed).toBe(true);
      expect(stopOkJson.runner.accountBindingMismatch).toBe(false);
    } finally {
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });

  it('normalizes default :443 and :80 ports in hasConfirmedRunnerBindingFor without false mismatch or empty routes', () => {
    const root = makeTmp('osmat-url-norm-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    const deviceId = writeValidIdentity(osmatRunnerDir);
    writeFileSync(
      join(osmatRunnerDir, 'binding.json'),
      JSON.stringify({
        device_id: deviceId,
        gateway: 'https://Hub.Example.Test:443/',
        registered: true,
        preferred_gateways: ['https://tailnet-1.example.test'],
        fallback_gateways: ['https://hub.example.test:443/'],
      }),
      'utf8',
    );
    writeFileSync(
      join(osmatRunnerDir, 'gateway-sync.json'),
      JSON.stringify({ gatewayUrl: 'https://hub.example.test', authFingerprint: 'fp-443' }),
      'utf8',
    );

    const httpsMatch = hasConfirmedRunnerBindingFor(osmatRunnerDir, legacyDir, 'https://hub.example.test', 'fp-443');
    expect(httpsMatch.bound).toBe(true);
    expect(httpsMatch.deviceId).toBe(deviceId);
    expect(httpsMatch.routes).toEqual(['https://tailnet-1.example.test', 'https://hub.example.test:443/']);

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14225,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
    });
    const enrichedHttps = enrichRunnerAccountBindingStatus(
      makeRunnerStatus({ boundGateway: 'https://Hub.Example.Test:443/' }),
      {
        runnerSidecar: sidecar,
        agentHubClient: {
          getStatusSummary: () => ({
            configured: true,
            hasAuth: true,
            baseUrl: 'https://hub.example.test',
            authFingerprint: 'fp-443',
          }),
        } as never,
      },
    );
    expect(enrichedHttps.accountBindingConfirmed).toBe(true);
    expect(enrichedHttps.accountBindingMismatch).toBe(false);

    // Non-default port must still NOT match default :443
    const nonDefault = hasConfirmedRunnerBindingFor(osmatRunnerDir, legacyDir, 'https://hub.example.test:3443', 'fp-443');
    expect(nonDefault.bound).toBe(false);
    expect(nonDefault.routes).toEqual([]);

    // HTTP default port :80 normalization
    writeFileSync(
      join(osmatRunnerDir, 'binding.json'),
      JSON.stringify({
        device_id: deviceId,
        gateway: 'http://hub.example.test:80/',
        registered: true,
        preferred_gateways: ['http://tailnet-http.example.test'],
      }),
      'utf8',
    );
    const httpMatch = hasConfirmedRunnerBindingFor(osmatRunnerDir, legacyDir, 'http://hub.example.test/', 'fp-443');
    expect(httpMatch.bound).toBe(true);
    expect(httpMatch.routes).toEqual(['http://tailnet-http.example.test']);
  });
});

describe('autoBindToGateway with daemon_starting external runner outside PATH', () => {
  it('waits for readiness via start() and binds instead of failing with RUNNER_BINARY_MISSING', async () => {
    const root = makeTmp('osmat-autobind-ext-starting-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');
    vi.stubEnv('OSMAT_RUNNER_BIN', '');
    vi.stubEnv('OSMAT_AGENTHUB_RUNNER_BIN', '');
    vi.stubEnv('PATH', root);

    let statusCalls = 0;
    let bindCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/status')) {
        statusCalls += 1;
        if (statusCalls <= 3) {
          return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
        }
        return Response.json({ type: 'status', result: { host_generation: 'gen-ext-ready', remote_connected: true } });
      }
      if (url.endsWith('/')) {
        return new Response('<html></html>', { status: 200, headers: { 'x-agenthub-csrf': 'csrf_token_1234567890' } });
      }
      if (url.endsWith('/api/device/bind')) {
        bindCalls += 1;
        const devId = writeValidIdentity(osmatRunnerDir);
        writeFileSync(
          join(osmatRunnerDir, 'binding.json'),
          JSON.stringify({ device_id: devId, gateway: 'https://hub.example.test', registered: true }),
          'utf8',
        );
        return Response.json({ ok: true, binding: { device_id: devId } });
      }
      return new Response('not found', { status: 404 });
    });

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14229,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // External runner outside PATH is still starting -> stop() must preserve 409 EXTERNAL_RUNNER_PROTECTED.
    const protectedStop = await sidecar.stop();
    expect(protectedStop.ok).toBe(false);
    expect(protectedStop.statusCode).toBe(409);
    expect(protectedStop.error).toBe('EXTERNAL_RUNNER_PROTECTED');
    expect(protectedStop.status.binaryFound).toBe(false);
    expect(protectedStop.status.runnerStarting).toBe(true);

    // autoBindToGateway() sees runnerStarting=true, proceeds into start(), waits for ready, and binds.
    const bound = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-EXT-STARTING', {
      authFingerprint: 'fp-ext-1',
    });
    expect(bound.ok).toBe(true);
    expect(bound.error).toBeUndefined();
    expect(bindCalls).toBe(1);
    expect(bound.status.running).toBe(true);
    expect(bound.status.state).toBe('external_running');
  });

  it('still returns RUNNER_BINARY_MISSING when binary is absent and no runner is starting', async () => {
    const root = makeTmp('osmat-autobind-missing-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');
    vi.stubEnv('OSMAT_RUNNER_BIN', '');
    vi.stubEnv('OSMAT_AGENTHUB_RUNNER_BIN', '');
    vi.stubEnv('PATH', root);

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14230,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });

    const res = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-MISSING');
    expect(res.ok).toBe(false);
    expect(res.error).toBe('RUNNER_BINARY_MISSING');
  });
});

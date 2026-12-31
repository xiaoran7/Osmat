/**
 * Regression tests for fail-fast `host_not_running` guards in `waitForStartingRunner`,
 * `waitForHostSupervisedRunner`, and `resolveAutoBindPreflightFailure` (plus auto-bind route/login paths).
 * Kept in a dedicated file to respect the 800-line file size gate.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { handleEmbeddedAgentHubRoute } from '../src/routes-agenthub-v3.js';
import { tryAutoBindRunnerAfterLogin } from '../src/runner-bind-helpers.js';
import {
  resolveAutoBindPreflightFailure,
  waitForHostSupervisedRunner,
  waitForStartingRunner,
  type DesktopRunnerStatus,
  type LocalStatusProbe,
} from '../src/runner-status-probe.js';

const HOST_NOT_RUNNING_MSG = 'osmat-runner 主循环未响应，请等待恢复后重试。';
const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeRunnerStatus(overrides: Partial<DesktopRunnerStatus> = {}): DesktopRunnerStatus {
  return {
    state: 'stopped',
    running: false,
    managedByOsmat: false,
    supervisedBy: 'osmat-server',
    portOccupiedByOther: false,
    runnerStarting: false,
    hostNotRunning: false,
    binaryFound: true,
    binaryName: 'osmat-runner',
    binaryPath: '/fake/osmat-runner',
    port: 14250,
    consoleUrl: 'http://127.0.0.1:14250',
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

function makeProbe(overrides: Partial<LocalStatusProbe> = {}): LocalStatusProbe {
  return {
    reachable: false,
    portOccupiedByOther: false,
    starting: false,
    hostNotRunning: false,
    remoteConnected: null,
    remoteTransport: null,
    remoteEndpoint: null,
    hostGeneration: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('waitForStartingRunner host_not_running fail-fast guard', () => {
  it('fails fast with 409 EXTERNAL_RUNNER_PROTECTED for external runner without calling onTimeout or overwriting lastError', async () => {
    const externalHostNotRunning = makeRunnerStatus({
      managedByOsmat: false,
      hostNotRunning: true,
      lastError: HOST_NOT_RUNNING_MSG,
    });
    const probe = vi.fn<() => Promise<LocalStatusProbe>>()
      .mockResolvedValueOnce(makeProbe({ starting: true }))
      .mockResolvedValueOnce(makeProbe({ hostNotRunning: true }));
    const onTimeout = vi.fn();
    const onLastError = vi.fn();

    const startedAt = Date.now();
    const result = await waitForStartingRunner({
      timeoutMs: 3_000,
      pollIntervalMs: 15,
      probe,
      refreshStatus: async () => externalHostNotRunning,
      isCancelled: () => false,
      onCancelled: async () => ({
        ok: false,
        statusCode: 409,
        status: externalHostNotRunning,
        error: 'RUNNER_START_CANCELLED',
      }),
      onLastError,
      onTimeout,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(409);
    expect(result.error).toBe('EXTERNAL_RUNNER_PROTECTED');
    expect(result.status.lastError).toBe(HOST_NOT_RUNNING_MSG);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(onLastError).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(350);
  });

  it('reaps managed runner via onTimeout, preserves lastError, and returns 502 RUNNER_START_FAILED on host_not_running', async () => {
    const managedBeforeReap = makeRunnerStatus({
      managedByOsmat: true,
      hostNotRunning: true,
      pid: 9876,
      lastError: 'custom managed host error',
    });
    const managedAfterReap = makeRunnerStatus({
      managedByOsmat: false,
      hostNotRunning: false,
      pid: null,
      lastError: null,
    });
    const callOrder: string[] = [];
    let refreshCount = 0;

    const result = await waitForStartingRunner({
      timeoutMs: 3_000,
      pollIntervalMs: 15,
      probe: async () => makeProbe({ hostNotRunning: true }),
      refreshStatus: async () => {
        refreshCount += 1;
        callOrder.push(`refresh:${refreshCount}`);
        return refreshCount === 1 ? managedBeforeReap : managedAfterReap;
      },
      isCancelled: () => false,
      onCancelled: async () => ({
        ok: false,
        statusCode: 409,
        status: managedAfterReap,
        error: 'RUNNER_START_CANCELLED',
      }),
      onTimeout: async () => {
        callOrder.push('onTimeout');
      },
      onLastError: (msg) => {
        callOrder.push(`onLastError:${msg}`);
      },
    });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(502);
    expect(result.error).toBe('RUNNER_START_FAILED');
    expect(result.message).toBe('custom managed host error');
    expect(result.status.lastError).toBe('custom managed host error');
    expect(result.status.pid).toBeNull();
    expect(callOrder).toEqual([
      'refresh:1',
      'onTimeout',
      'refresh:2',
      'onLastError:custom managed host error',
    ]);
  });

  it('falls back to HOST_NOT_RUNNING_ERROR when managed runner lastError is null and no onTimeout is supplied', async () => {
    const managedNoLastError = makeRunnerStatus({
      managedByOsmat: true,
      hostNotRunning: true,
      pid: 4321,
      lastError: null,
    });
    const onLastError = vi.fn();

    const result = await waitForStartingRunner({
      timeoutMs: 3_000,
      pollIntervalMs: 15,
      probe: async () => makeProbe({ hostNotRunning: true }),
      refreshStatus: async () => managedNoLastError,
      isCancelled: () => false,
      onCancelled: async () => ({
        ok: false,
        statusCode: 409,
        status: managedNoLastError,
        error: 'RUNNER_START_CANCELLED',
      }),
      onLastError,
    });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(502);
    expect(result.error).toBe('RUNNER_START_FAILED');
    expect(result.message).toBe(HOST_NOT_RUNNING_MSG);
    expect(result.status.lastError).toBe(HOST_NOT_RUNNING_MSG);
    expect(onLastError).toHaveBeenCalledWith(HOST_NOT_RUNNING_MSG);
  });

  it('sidecar.start() fails fast with 409 EXTERNAL_RUNNER_PROTECTED when external daemon_starting degrades to host_not_running', async () => {
    const root = makeTmp('osmat-start-hnr-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });

    let probeCalls = 0;
    const fetchMock = vi.fn(async () => {
      probeCalls += 1;
      if (probeCalls === 1) {
        return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
      }
      return Response.json({ type: 'error', result: { code: 'host_not_running' } });
    });

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14251,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      startupTimeoutMs: 3_000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const startedAt = Date.now();
    const res = await sidecar.start();
    const elapsedMs = Date.now() - startedAt;

    expect(res.ok).toBe(false);
    expect(res.statusCode).toBe(409);
    expect(res.error).toBe('EXTERNAL_RUNNER_PROTECTED');
    expect(res.status.hostNotRunning).toBe(true);
    expect(res.status.lastError).toBe(HOST_NOT_RUNNING_MSG);
    expect(elapsedMs).toBeLessThan(500);
  });
});

describe('waitForHostSupervisedRunner host_not_running fail-fast guard', () => {
  it('returns immediately with 0 polls when initialStatus.hostNotRunning is already true', async () => {
    const initial = makeRunnerStatus({
      supervisedBy: 'tauri-host',
      running: false,
      hostNotRunning: true,
      lastError: HOST_NOT_RUNNING_MSG,
    });
    const refreshStatus = vi.fn(async () => initial);

    const startedAt = Date.now();
    const result = await waitForHostSupervisedRunner(initial, refreshStatus, 5_000, 50);
    const elapsedMs = Date.now() - startedAt;

    expect(result).toBe(initial);
    expect(refreshStatus).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(100);
  });

  it('breaks on poll 1 when refreshed status reports hostNotRunning: true', async () => {
    const initial = makeRunnerStatus({
      supervisedBy: 'tauri-host',
      running: false,
      runnerStarting: true,
      hostNotRunning: false,
    });
    const degraded = makeRunnerStatus({
      supervisedBy: 'tauri-host',
      running: false,
      runnerStarting: false,
      hostNotRunning: true,
      lastError: HOST_NOT_RUNNING_MSG,
    });
    const refreshStatus = vi.fn(async () => degraded);

    const startedAt = Date.now();
    const result = await waitForHostSupervisedRunner(initial, refreshStatus, 5_000, 20);
    const elapsedMs = Date.now() - startedAt;

    expect(result).toBe(degraded);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    expect(elapsedMs).toBeLessThan(250);
  });

  it('autoBindToGateway in tauri-host mode exits on first host_not_running poll with 409 RUNNER_NOT_RUNNING', async () => {
    const root = makeTmp('osmat-tauri-hnr-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    let statusCalls = 0;
    const fetchMock = vi.fn(async () => {
      statusCalls += 1;
      if (statusCalls === 1) {
        return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
      }
      return Response.json({ type: 'error', result: { code: 'host_not_running' } });
    });

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14252,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      hostSupervisedWaitMs: 5_000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const startedAt = Date.now();
    const outcome = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-1');
    const elapsedMs = Date.now() - startedAt;

    expect(outcome.ok).toBe(false);
    expect(outcome.statusCode).toBe(409);
    expect(outcome.error).toBe('RUNNER_NOT_RUNNING');
    expect(outcome.message).toBe(HOST_NOT_RUNNING_MSG);
    expect(statusCalls).toBe(2);
    expect(elapsedMs).toBeLessThan(700);
  });
});

describe('resolveAutoBindPreflightFailure external host_not_running guard', () => {
  it('rejects external host_not_running in osmat-server mode while keeping managed and tauri-host contracts intact', () => {
    const externalServer = makeRunnerStatus({
      supervisedBy: 'osmat-server',
      managedByOsmat: false,
      hostNotRunning: true,
      lastError: HOST_NOT_RUNNING_MSG,
    });
    expect(resolveAutoBindPreflightFailure(externalServer)).toMatchObject({
      ok: false,
      statusCode: 409,
      error: 'EXTERNAL_RUNNER_PROTECTED',
    });

    const managedServer = makeRunnerStatus({
      supervisedBy: 'osmat-server',
      managedByOsmat: true,
      hostNotRunning: true,
      pid: 7777,
    });
    expect(resolveAutoBindPreflightFailure(managedServer)).toBeNull();

    const tauriHost = makeRunnerStatus({
      supervisedBy: 'tauri-host',
      managedByOsmat: false,
      running: false,
      hostNotRunning: true,
    });
    expect(resolveAutoBindPreflightFailure(tauriHost)).toMatchObject({
      ok: false,
      statusCode: 409,
      error: 'RUNNER_NOT_RUNNING',
      message: HOST_NOT_RUNNING_MSG,
    });
  });

  it('blocks handleDesktopRunnerAutoBindRoute and tryAutoBindRunnerAfterLogin before createDeviceBindingCode(300)', async () => {
    const root = makeTmp('osmat-preflight-hnr-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });

    const fetchMock = vi.fn(async () =>
      Response.json({ type: 'error', result: { code: 'host_not_running' } }),
    );
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14253,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const createDeviceBindingCode = vi.fn(async () => ({
      ok: true,
      status: 200,
      bindingCode: 'SHOULD-NOT-BE-CREATED',
      baseUrl: 'https://hub.example.test',
    }));

    const ctx = {
      workspaceBrowser: {} as never,
      productStore: {} as never,
      runnerSidecar: sidecar,
      agentHubClient: {
        loginGeneration: 1,
        getStatusSummary: () => ({
          configured: true,
          hasAuth: true,
          baseUrl: 'https://hub.example.test',
          authFingerprint: 'fp-user-hnr',
        }),
        createDeviceBindingCode,
      } as never,
    };

    const httpSrv = createHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, ctx);
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const addr = httpSrv.address();
    if (!addr || typeof addr === 'string') throw new Error('missing http listener');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const routeRes = await fetch(`${base}/v1/desktop/osmat-runner/auto-bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const routeBody = (await routeRes.json()) as Record<string, unknown>;
      expect(routeRes.status).toBe(409);
      expect(routeBody.error).toBe('EXTERNAL_RUNNER_PROTECTED');
      expect(createDeviceBindingCode).not.toHaveBeenCalled();

      const outcomeBody: Record<string, unknown> = {};
      await tryAutoBindRunnerAfterLogin(
        ctx,
        outcomeBody,
        'https://hub.example.test',
        'fp-user-hnr',
        () => true,
      );
      expect(outcomeBody.runnerBinding).toEqual({
        attempted: false,
        bound: false,
        reason: 'EXTERNAL_RUNNER_PROTECTED',
      });
      expect(createDeviceBindingCode).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });
});

/**
 * Regression tests for osmat-runner port-conflict fail-fast & duplicate-spawn prevention.
 * Extracted from `osmat-runner-and-presence.test.ts` to keep test files within the 800-line gate.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { probeLocalRunnerStatus, resolveAutoBindPreflightFailure } from '../src/runner-status-probe.js';
import { handleEmbeddedAgentHubRoute } from '../src/routes-agenthub-v3.js';

const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('@osmat/server osmat-runner port-conflict fail-fast & duplicate-spawn guards', () => {
  it('fails fast with 409 RUNNER_PORT_CONFLICT on decoy port and 409 RUNNER_NOT_RUNNING when host-supervised stopped without minting binding codes or polling', async () => {
    const root = makeTmp('osmat-autobind-fastfail-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    let mode: 'decoy' | 'stopped' = 'decoy';
    const probeSpy = vi.fn(async () => {
      if (mode === 'stopped') throw new Error('ECONNREFUSED');
      return new Response('<html>decoy</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    });
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14212,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      hostSupervisedWaitMs: 9_000,
      fetchImpl: probeSpy as unknown as typeof fetch,
    });

    // 1) Direct autoBindToGateway on decoy server returns 409 RUNNER_PORT_CONFLICT on first probe (0 retries)
    const direct = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-FAST');
    expect(direct.ok).toBe(false);
    expect(direct.statusCode).toBe(409);
    expect(direct.error).toBe('RUNNER_PORT_CONFLICT');
    expect(direct.status.portOccupiedByOther).toBe(true);
    expect(probeSpy).toHaveBeenCalledTimes(1);

    // 2) POST /v1/desktop/osmat-runner/auto-bind returns 409 before minting any cloud binding code
    const createDeviceBindingCode = vi.fn();
    const httpSrv = createHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, {
        workspaceBrowser: {} as never,
        productStore: {} as never,
        runnerSidecar: sidecar,
        agentHubClient: {
          getStatusSummary: () => ({ configured: true, hasAuth: true, baseUrl: 'https://hub.example.test', authFingerprint: 'fp-1' }),
          createDeviceBindingCode,
        } as never,
      });
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const addr = httpSrv.address();
    if (!addr || typeof addr === 'string') throw new Error('missing http listener');
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      probeSpy.mockClear();
      const conflictRes = await fetch(`${base}/v1/desktop/osmat-runner/auto-bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const conflictJson = (await conflictRes.json()) as { ok: boolean; error?: string; status?: { portOccupiedByOther?: boolean } };
      expect(conflictRes.status).toBe(409);
      expect(conflictJson.ok).toBe(false);
      expect(conflictJson.error).toBe('RUNNER_PORT_CONFLICT');
      expect(conflictJson.status?.portOccupiedByOther).toBe(true);
      expect(probeSpy).toHaveBeenCalledTimes(1);
      expect(createDeviceBindingCode).not.toHaveBeenCalled();

      mode = 'stopped';
      probeSpy.mockClear();
      const stoppedRes = await fetch(`${base}/v1/desktop/osmat-runner/auto-bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const stoppedJson = (await stoppedRes.json()) as { ok: boolean; error?: string };
      expect(stoppedRes.status).toBe(409);
      expect(stoppedJson.ok).toBe(false);
      expect(stoppedJson.error).toBe('RUNNER_NOT_RUNNING');
      expect(probeSpy).toHaveBeenCalledTimes(1);
      expect(createDeviceBindingCode).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });

  it('never spawns a duplicate child process on port conflict across autoStartIfAvailable, start, and autoBindToGateway', async () => {
    const wsDir = makeTmp('osmat-runner-port-nospawn-');
    const pidFile = join(wsDir, 'spawned.log');
    writeFileSync(
      join(wsDir, 'web'),
      `require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    const probeSpy = vi.fn(
      async () => new Response('<html>decoy-service</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    );
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14213,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      fetchImpl: probeSpy as unknown as typeof fetch,
    });

    // 1) autoStartIfAvailable short-circuits on port conflict without invoking start() or spawning
    const autoStartStatus = await sidecar.autoStartIfAvailable(wsDir);
    expect(autoStartStatus.running).toBe(false);
    expect(autoStartStatus.portOccupiedByOther).toBe(true);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(pidFile)).toBe(false);

    // 2) Explicit start() fails fast with 409 RUNNER_PORT_CONFLICT and never spawns
    probeSpy.mockClear();
    const startRes = await sidecar.start(wsDir);
    expect(startRes).toMatchObject({ ok: false, statusCode: 409, error: 'RUNNER_PORT_CONFLICT' });
    expect(startRes.status.portOccupiedByOther).toBe(true);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(pidFile)).toBe(false);

    // 3) autoBindToGateway() fails fast with 409 RUNNER_PORT_CONFLICT on first probe and never spawns
    probeSpy.mockClear();
    const bindRes = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-NOSPAWN');
    expect(bindRes).toMatchObject({ ok: false, statusCode: 409, error: 'RUNNER_PORT_CONFLICT' });
    expect(bindRes.status.portOccupiedByOther).toBe(true);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(pidFile)).toBe(false);
  });

  it('reports an expired host as unavailable, protects the external process and recovers', async () => {
    const root = makeTmp('osmat-expired-host-');
    let expired = true;
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      runnerBinPath: process.execPath,
      osmatRunnerDir: join(root, 'runner'),
      agentHubHomeDir: join(root, '.agenthub'),
      hostSupervisedWaitMs: 0,
      fetchImpl: async () => Response.json(expired
        ? { type: 'error', result: { code: 'host_not_running', remote_transport: 'relay' } }
        : { type: 'status', result: { host_generation: 'after-recovery' } }),
    });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');
    const stale = await sidecar.getStatus(true);
    expect(resolveAutoBindPreflightFailure(stale)?.error).toBe('RUNNER_NOT_RUNNING');
    const result = await sidecar.autoBindToGateway('https://hub.example.test', 'EXPIRED');
    expect(result).toMatchObject({
      ok: false, error: 'RUNNER_NOT_RUNNING',
      status: { running: false, portOccupiedByOther: false, hostGeneration: null },
    });

    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');
    expect(await sidecar.start()).toMatchObject({ ok: false, error: 'EXTERNAL_RUNNER_PROTECTED' });
    expect(await sidecar.stop()).toMatchObject({ ok: false, error: 'EXTERNAL_RUNNER_PROTECTED' });
    expired = false;
    const recovered = await sidecar.getStatus(true);
    expect(resolveAutoBindPreflightFailure(recovered)).toBeNull();
    expect(recovered).toMatchObject({
      running: true, state: 'external_running', lastError: null, hostGeneration: 'after-recovery',
    });
  });

  it('classifies daemon_starting as starting rather than port conflict while rejecting unrelated errors and generic ok', async () => {
    const startingProbe = await probeLocalRunnerStatus(
      14214,
      [],
      (async () =>
        Response.json({
          type: 'error',
          result: { code: 'daemon_starting', remote_transport: 'relay' },
        })) as unknown as typeof fetch,
    );
    expect(startingProbe).toMatchObject({ reachable: false, portOccupiedByOther: false, starting: true });

    const expired = await probeLocalRunnerStatus(14214, [], async () =>
      Response.json({ type: 'error', result: { code: 'host_not_running' } }));
    expect(expired).toMatchObject({ reachable: false, portOccupiedByOther: false, starting: false });

    const otherErrorProbe = await probeLocalRunnerStatus(
      14214,
      [],
      (async () => Response.json({ type: 'error', result: { code: 'other_error' } })) as unknown as typeof fetch,
    );
    expect(otherErrorProbe).toMatchObject({ reachable: false, portOccupiedByOther: true, starting: false });

    const genericOkProbe = await probeLocalRunnerStatus(
      14214,
      [],
      (async () => Response.json({ ok: true })) as unknown as typeof fetch,
    );
    expect(genericOkProbe).toMatchObject({ reachable: false, portOccupiedByOther: true, starting: false });
  });

  it('waits for a daemon_starting runner to become ready without returning 409 or spawning a duplicate child', async () => {
    const wsDir = makeTmp('osmat-runner-starting-ready-');
    const pidFile = join(wsDir, 'spawned.log');
    writeFileSync(
      join(wsDir, 'web'),
      `require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    let calls = 0;
    const probeSpy = vi.fn(async () => {
      calls += 1;
      if (calls <= 2) {
        return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
      }
      return Response.json({ type: 'status', result: { host_generation: 'gen-ready' } });
    });

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14215,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 1_500,
      fetchImpl: probeSpy as unknown as typeof fetch,
    });

    const initial = await sidecar.getStatus(true);
    expect(initial.running).toBe(false);
    expect(initial.portOccupiedByOther).toBe(false);
    expect(initial.lastError).toBeNull();

    const started = await sidecar.start(wsDir);
    expect(started.ok).toBe(true);
    expect(started.statusCode).toBe(200);
    expect(started.status.state).toBe('external_running');
    expect(started.status.hostGeneration).toBe('gen-ready');
    expect(existsSync(pidFile)).toBe(false);
    expect(started.status.pid).toBeNull();
  });

  it('exits cleanly with 502 RUNNER_START_FAILED and zero spawned processes if daemon_starting never becomes ready', async () => {
    const wsDir = makeTmp('osmat-runner-starting-timeout-');
    const pidFile = join(wsDir, 'spawned.log');
    writeFileSync(
      join(wsDir, 'web'),
      `require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    const probeSpy = vi.fn(async () => Response.json({ type: 'error', result: { code: 'daemon_starting' } }));
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14216,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 180,
      fetchImpl: probeSpy as unknown as typeof fetch,
    });

    const res = await sidecar.start(wsDir);
    expect(res.ok).toBe(false);
    expect(res.statusCode).toBe(502);
    expect(res.error).toBe('RUNNER_START_FAILED');
    expect(res.status.portOccupiedByOther).toBe(false);
    expect(existsSync(pidFile)).toBe(false);
    expect(res.status.pid).toBeNull();
  });
});

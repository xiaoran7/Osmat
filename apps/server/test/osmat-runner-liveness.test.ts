/**
 * Regression tests for managed `osmat-runner` HTTP liveness classification,
 * hung-child reaping on restart/stop, startup grace, and `external_running` protection.
 * Author: Tanner
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

const reapSim = vi.hoisted(() => ({ emitExitCodeBeforeKill: null as number | null }));

vi.mock('../src/process-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/process-tree.js')>();
  return {
    ...actual,
    killProcessTreeSafe: async (pid: number | null, child?: ChildProcess | null) => {
      if (reapSim.emitExitCodeBeforeKill !== null && child) {
        child.emit('exit', reapSim.emitExitCodeBeforeKill, null);
      }
      return actual.killProcessTreeSafe(pid, child);
    },
  };
});

import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import {
  buildManagedRunnerRunningResult,
  classifyManagedRunnerStatus,
  formatRunnerPortConflictMessage,
  isValidRunnerIdentityFile,
  MANAGED_RUNNER_UNRESPONSIVE_ERROR,
  waitForStartingRunner,
  type DesktopRunnerStatus,
} from '../src/runner-status-probe.js';

const tmpDirs: string[] = [];
const sidecars: AgentHubRunnerSidecarManager[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

afterEach(async () => {
  reapSim.emitExitCodeBeforeKill = null;
  while (sidecars.length > 0) {
    const s = sidecars.pop();
    if (s) await s.shutdown().catch(() => undefined);
  }
  vi.unstubAllEnvs();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('@osmat/server managed runner HTTP liveness & hung-child recovery', () => {
  it('classifies healthy, hung, daemon_starting, external_running, conflict, and binary_missing states', () => {
    const port = 14230;
    const healthy = classifyManagedRunnerStatus({
      managedAlive: true,
      liveProbe: { reachable: true, portOccupiedByOther: false, starting: false },
      binaryFound: true,
      port,
      prevLastError: MANAGED_RUNNER_UNRESPONSIVE_ERROR,
    });
    expect(healthy).toEqual({
      state: 'managed_running',
      running: true,
      managedByOsmat: true,
      portConflict: false,
      runnerStarting: false,
      lastError: null,
    });

    const hung = classifyManagedRunnerStatus({
      managedAlive: true,
      liveProbe: { reachable: false, portOccupiedByOther: false, starting: false },
      binaryFound: true,
      port,
      prevLastError: null,
    });
    expect(hung).toEqual({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      portConflict: false,
      runnerStarting: false,
      lastError: MANAGED_RUNNER_UNRESPONSIVE_ERROR,
    });

    const starting = classifyManagedRunnerStatus({
      managedAlive: true,
      liveProbe: { reachable: false, portOccupiedByOther: false, starting: true },
      binaryFound: true,
      port,
      prevLastError: MANAGED_RUNNER_UNRESPONSIVE_ERROR,
    });
    expect(starting).toEqual({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      portConflict: false,
      runnerStarting: true,
      lastError: null,
    });

    const external = classifyManagedRunnerStatus({
      managedAlive: false,
      liveProbe: { reachable: true, portOccupiedByOther: false, starting: false },
      binaryFound: true,
      port,
      prevLastError: null,
    });
    expect(external).toEqual({
      state: 'external_running',
      running: true,
      managedByOsmat: false,
      portConflict: false,
      runnerStarting: false,
      lastError: null,
    });

    const conflict = classifyManagedRunnerStatus({
      managedAlive: false,
      liveProbe: { reachable: false, portOccupiedByOther: true, starting: false },
      binaryFound: true,
      port,
      prevLastError: null,
    });
    expect(conflict).toEqual({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      portConflict: true,
      runnerStarting: false,
      lastError: formatRunnerPortConflictMessage(port),
    });

    const missing = classifyManagedRunnerStatus({
      managedAlive: false,
      liveProbe: { reachable: false, portOccupiedByOther: false, starting: false },
      binaryFound: false,
      port,
      prevLastError: null,
    });
    expect(missing.state).toBe('binary_missing');
    expect(missing.running).toBe(false);
  });

  it('reports a hung managed child as stopped with unresponsive lastError and reaps it on autoStartIfAvailable', async () => {
    const wsDir = makeTmp('osmat-runner-hung-recover-');
    const pidLog = join(wsDir, 'spawned-pids.log');
    writeFileSync(
      join(wsDir, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    let probeMode: 'down' | 'healthy' = 'down';
    let spawnedCount = 0;
    const probeSpy = vi.fn(async () => {
      if (probeMode === 'healthy') {
        return Response.json({ type: 'status', result: { host_generation: `gen-${spawnedCount}` } });
      }
      throw new Error('ECONNREFUSED');
    });

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14231,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        try {
          const lines = readFileSync(pidLog, 'utf8').trim().split('\n').filter(Boolean);
          if (lines.length > spawnedCount) {
            spawnedCount = lines.length;
            probeMode = 'healthy';
          }
        } catch {
          // pidLog does not exist yet
        }
        return probeSpy(input, init);
      }) as typeof fetch,
    });
    sidecars.push(sidecar);

    // 1) Initial start spawns child #1 and becomes managed_running
    const firstStart = await sidecar.start(wsDir);
    expect(firstStart.ok).toBe(true);
    expect(firstStart.status.state).toBe('managed_running');
    expect(firstStart.status.running).toBe(true);
    const firstPid = firstStart.status.pid;
    expect(typeof firstPid).toBe('number');

    // 2) Simulate child #1 hanging (process stays alive, HTTP /api/status stops responding)
    probeMode = 'down';
    const hungStatus = await sidecar.getStatus(true);
    expect(hungStatus.state).toBe('stopped');
    expect(hungStatus.running).toBe(false);
    expect(hungStatus.managedByOsmat).toBe(true);
    expect(hungStatus.pid).toBe(firstPid);
    expect(hungStatus.lastError).toBe(MANAGED_RUNNER_UNRESPONSIVE_ERROR);

    // 3) autoStartIfAvailable detects running: false, reaps hung child #1, and starts child #2
    const recovered = await sidecar.autoStartIfAvailable(wsDir);
    expect(recovered.state).toBe('managed_running');
    expect(recovered.running).toBe(true);
    expect(recovered.lastError).toBeNull();
    expect(recovered.pid).not.toBe(firstPid);
    expect(await waitForPidExit(firstPid!)).toBe(true);
  });

  it('reaps a hung managed child on stop() while protecting external_running runners', async () => {
    const wsDir = makeTmp('osmat-runner-hung-stop-');
    const pidLog = join(wsDir, 'spawned-pids.log');
    writeFileSync(
      join(wsDir, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    let probeMode: 'down' | 'healthy' = 'down';
    let spawned = false;
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14232,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async () => {
        if (!spawned) {
          try {
            if (readFileSync(pidLog, 'utf8').trim()) {
              spawned = true;
              probeMode = 'healthy';
            }
          } catch {
            // not spawned yet
          }
        }
        if (probeMode === 'healthy') {
          return Response.json({ type: 'status', result: { host_generation: 'gen-1' } });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(sidecar);

    const started = await sidecar.start(wsDir);
    expect(started.ok).toBe(true);
    const hungPid = started.status.pid!;

    // Hang the managed child, then stop() must reap it even when auto-start is not used
    probeMode = 'down';
    const hungBeforeStop = await sidecar.getStatus(true);
    expect(hungBeforeStop.state).toBe('stopped');
    expect(hungBeforeStop.running).toBe(false);
    expect(hungBeforeStop.managedByOsmat).toBe(true);
    expect(hungBeforeStop.pid).toBe(hungPid);
    const stopped = await sidecar.stop();
    expect(stopped.ok).toBe(true);
    expect(stopped.status.managedByOsmat).toBe(false);
    expect(stopped.status.pid).toBeNull();
    expect(stopped.status.lastError).toBeNull();
    expect(await waitForPidExit(hungPid)).toBe(true);

    // With no managed child and HTTP reachable, stop() must protect external_running
    probeMode = 'healthy';
    const extStatus = await sidecar.getStatus(true);
    expect(extStatus.state).toBe('external_running');
    const extStop = await sidecar.stop();
    expect(extStop.ok).toBe(false);
    expect(extStop.statusCode).toBe(409);
    expect(extStop.error).toBe('EXTERNAL_RUNNER_PROTECTED');
  });

  it('does not record spurious lastError when stop() reaps a child that exits with code 1 (Windows TerminateProcess)', async () => {
    const wsDir = makeTmp('osmat-runner-win-exit1-');
    const pidLog = join(wsDir, 'spawned-pids.log');
    writeFileSync(
      join(wsDir, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    let probeMode: 'down' | 'healthy' = 'down';
    let spawned = false;
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14233,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async () => {
        if (!spawned) {
          try {
            if (readFileSync(pidLog, 'utf8').trim()) {
              spawned = true;
              probeMode = 'healthy';
            }
          } catch {
            // not spawned yet
          }
        }
        if (probeMode === 'healthy') {
          return Response.json({ type: 'status', result: { host_generation: 'gen-1' } });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(sidecar);

    const started = await sidecar.start(wsDir);
    expect(started.ok).toBe(true);
    const managedPid = started.status.pid!;

    probeMode = 'down';
    const hung = await sidecar.getStatus(true);
    expect(hung.lastError).toBe(MANAGED_RUNNER_UNRESPONSIVE_ERROR);

    // Simulate Windows TerminateProcess exit(code=1, signal=null) during intentional reap
    reapSim.emitExitCodeBeforeKill = 1;
    const stopped = await sidecar.stop();
    expect(stopped.ok).toBe(true);
    expect(stopped.status.managedByOsmat).toBe(false);
    expect(stopped.status.pid).toBeNull();
    expect(stopped.status.lastError).toBeNull();
    expect(await waitForPidExit(managedPid)).toBe(true);
  });

  it('preserves 409 EXTERNAL_RUNNER_PROTECTED when stop() races an in-flight start() on external_running, and reaps if a managed child was spawned', async () => {
    const extWs = makeTmp('osmat-runner-stop-race-ext-');
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    const extSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: extWs,
      runnerBinPath: join(extWs, 'missing-bin'),
      port: 14234,
      osmatRunnerDir: join(extWs, '.Osmat', 'runner'),
      agentHubHomeDir: join(extWs, '.agenthub'),
      startupTimeoutMs: 1_000,
      fetchImpl: (async () => {
        await new Promise((r) => setTimeout(r, 35));
        return Response.json({ type: 'status', result: { host_generation: 'ext-race-1' } });
      }) as typeof fetch,
    });
    sidecars.push(extSidecar);

    const extStartPromise = extSidecar.start(extWs);
    await new Promise((r) => setTimeout(r, 5));
    const extStop = await extSidecar.stop();
    await extStartPromise;

    expect(extStop.ok).toBe(false);
    expect(extStop.statusCode).toBe(409);
    expect(extStop.error).toBe('EXTERNAL_RUNNER_PROTECTED');
    expect(extStop.status.state).toBe('external_running');

    // Conversely, if a concurrent start() actually spawned a managed child, stop() must reap it and return 200 ok: true
    const managedWs = makeTmp('osmat-runner-stop-race-managed-');
    const pidLog = join(managedWs, 'spawned-pids.log');
    writeFileSync(
      join(managedWs, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );

    const managedSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: managedWs,
      runnerBinPath: process.execPath,
      port: 14235,
      osmatRunnerDir: join(managedWs, '.Osmat', 'runner'),
      agentHubHomeDir: join(managedWs, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(managedSidecar);

    const managedStartPromise = managedSidecar.start(managedWs);
    const waitSpawnDeadline = Date.now() + 2_000;
    let spawnedPid = 0;
    while (Date.now() < waitSpawnDeadline) {
      if (existsSync(pidLog)) {
        const raw = readFileSync(pidLog, 'utf8').trim();
        if (raw) {
          spawnedPid = Number(raw.split('\n')[0]);
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(spawnedPid).toBeGreaterThan(0);

    const managedStop = await managedSidecar.stop();
    await managedStartPromise;
    expect(managedStop.ok).toBe(true);
    expect(managedStop.statusCode).toBe(200);
    expect(managedStop.status.managedByOsmat).toBe(false);
    expect(await waitForPidExit(spawnedPid)).toBe(true);
  });

  it('surfaces missing-binary start() failure immediately via default getStatus() without waiting for the 3s cache TTL', async () => {
    const wsDir = makeTmp('osmat-runner-immediate-err-');
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');
    vi.stubEnv('PATH', '');

    const missingBinSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: join(wsDir, 'nonexistent-runner'),
      port: 14236,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 500,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(missingBinSidecar);

    const missingStart = await missingBinSidecar.start(wsDir);
    expect(missingStart.ok).toBe(false);
    expect(missingStart.error).toBe('RUNNER_BINARY_NOT_FOUND');

    const immediateStatus = await missingBinSidecar.getStatus();
    expect(immediateStatus.lastError).toBe(missingStart.message);
  });

  it('surfaces startup timeout failure immediately via default getStatus() without waiting for the 3s cache TTL', async () => {
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    const timeoutWs = makeTmp('osmat-runner-timeout-err-');
    const pidLog = join(timeoutWs, 'spawned-pids.log');
    writeFileSync(
      join(timeoutWs, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const timeoutSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: timeoutWs,
      runnerBinPath: process.execPath,
      port: 14237,
      osmatRunnerDir: join(timeoutWs, '.Osmat', 'runner'),
      agentHubHomeDir: join(timeoutWs, '.agenthub'),
      startupTimeoutMs: 180,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(timeoutSidecar);

    const timeoutStart = await timeoutSidecar.start(timeoutWs);
    expect(timeoutStart.ok).toBe(false);
    expect(timeoutStart.statusCode).toBe(502);
    const immediateTimeoutStatus = await timeoutSidecar.getStatus();
    expect(immediateTimeoutStatus.lastError).toBe(timeoutStart.message);
  });

  it('reports managed_running in waitForStartingRunner and invokes onTimeout to reap timed-out managed children', async () => {
    const baseStatus: DesktopRunnerStatus = {
      state: 'managed_running',
      running: true,
      managedByOsmat: true,
      supervisedBy: 'osmat-server',
      binaryFound: true,
      binaryName: 'osmat-runner',
      binaryPath: '/fake/osmat-runner',
      port: 14238,
      consoleUrl: 'http://127.0.0.1:14238',
      deviceId: null,
      deviceName: null,
      boundGateway: null,
      configDir: '/tmp',
      configSource: 'none',
      unifiedHomeActive: false,
      legacyMigrationAvailable: false,
      pid: 4242,
      lastError: null,
    };

    const managedRes = await waitForStartingRunner({
      timeoutMs: 300,
      pollIntervalMs: 20,
      probe: async () => ({
        reachable: true,
        portOccupiedByOther: false,
        starting: false,
        remoteConnected: null,
        remoteTransport: null,
        remoteEndpoint: null,
        hostGeneration: 'managed-gen',
      }),
      refreshStatus: async () => baseStatus,
      isCancelled: () => false,
      onCancelled: async () => ({ ok: false, statusCode: 409, status: baseStatus, error: 'RUNNER_START_CANCELLED' }),
      onLastError: () => undefined,
    });
    expect(managedRes).toEqual(buildManagedRunnerRunningResult(baseStatus));

    const callOrder: string[] = [];
    const timeoutRes = await waitForStartingRunner({
      timeoutMs: 60,
      pollIntervalMs: 20,
      probe: async () => ({
        reachable: false,
        portOccupiedByOther: false,
        starting: true,
        remoteConnected: null,
        remoteTransport: null,
        remoteEndpoint: null,
        hostGeneration: null,
      }),
      refreshStatus: async () => {
        callOrder.push('refreshStatus');
        return { ...baseStatus, state: 'stopped', running: false, managedByOsmat: false, pid: null };
      },
      isCancelled: () => false,
      onCancelled: async () => ({ ok: false, statusCode: 409, status: baseStatus, error: 'RUNNER_START_CANCELLED' }),
      onLastError: () => {
        callOrder.push('onLastError');
      },
      onTimeout: async () => {
        callOrder.push('onTimeout');
      },
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.statusCode).toBe(502);
    expect(callOrder).toEqual(['onTimeout', 'refreshStatus', 'onLastError']);

    // Integration: live managed child transitioning to daemon_starting and timing out gets reaped
    const wsDir = makeTmp('osmat-runner-starting-timeout-');
    const pidLog = join(wsDir, 'spawned-pids.log');
    writeFileSync(
      join(wsDir, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    let mode: 'down' | 'healthy' | 'starting' = 'down';
    let spawned = false;
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14239,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 220,
      fetchImpl: (async () => {
        if (!spawned && existsSync(pidLog) && readFileSync(pidLog, 'utf8').trim()) {
          spawned = true;
          mode = 'healthy';
        }
        if (mode === 'healthy') {
          return Response.json({ type: 'status', result: { host_generation: 'gen-1' } });
        }
        if (mode === 'starting') {
          return Response.json({ type: 'error', result: { code: 'daemon_starting' } });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(sidecar);

    const first = await sidecar.start(wsDir);
    expect(first.ok).toBe(true);
    const managedPid = first.status.pid!;

    mode = 'starting';
    const timedOut = await sidecar.start(wsDir);
    expect(timedOut.ok).toBe(false);
    expect(timedOut.statusCode).toBe(502);
    expect(await waitForPidExit(managedPid)).toBe(true);
    expect((await sidecar.getStatus()).lastError).toBe(timedOut.message);
  });

  it('validates identity.json against Runner contract, backs up invalid files, and strips inherited AGENT_PLATFORM_IDENTITY on fallback', async () => {
    const tmp = makeTmp('osmat-runner-identity-');
    const validIdentity = makeSyntheticRunnerIdentity();
    const otherIdentity = makeSyntheticRunnerIdentity();
    const writeJson = (name: string, content: string | Record<string, unknown>) => {
      const p = join(tmp, name);
      writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
      return p;
    };

    expect(isValidRunnerIdentityFile(join(tmp, 'missing.json'))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('corrupt.json', '{not-json'))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('array.json', '[]'))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('partial.json', { device_id: 'dev-1' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-ver.json', { ...validIdentity, version: 2 }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-hex.json', { ...validIdentity, private_key: 'zz' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('pub-mismatch.json', { ...validIdentity, public_key: otherIdentity.public_key }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('id-mismatch.json', { ...validIdentity, device_id: otherIdentity.device_id }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-ts.json', { ...validIdentity, created_at: 'not-a-timestamp' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-cal-feb30.json', { ...validIdentity, created_at: '2026-02-30T12:00:00Z' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-cal-nonleap.json', { ...validIdentity, created_at: '2026-02-29T12:00:00Z' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-cal-apr31.json', { ...validIdentity, created_at: '2026-04-31T12:00:00Z' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-hour24.json', { ...validIdentity, created_at: '2026-01-01T24:00:00Z' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('bad-tz.json', { ...validIdentity, created_at: '2026-01-01T12:00:00+24:00' }))).toBe(false);
    expect(isValidRunnerIdentityFile(writeJson('valid-leap.json', { ...validIdentity, created_at: '2024-02-29T12:00:00Z' }))).toBe(true);
    expect(isValidRunnerIdentityFile(writeJson('valid-offset.json', { ...validIdentity, created_at: '2026-01-01T12:00:00+08:00' }))).toBe(true);
    expect(isValidRunnerIdentityFile(writeJson('valid.json', validIdentity))).toBe(true);

    if (process.platform === 'win32') return;

    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    // Case 1: incomplete JSON identity.json is backed up (not destroyed), re-initialized with valid synthetic identity, and exported
    const okWs = makeTmp('osmat-runner-id-recover-');
    const okRunnerDir = join(okWs, '.Osmat', 'runner');
    mkdirSync(okRunnerDir, { recursive: true });
    const okIdPath = join(okRunnerDir, 'identity.json');
    const brokenPayload = '{"device_id":"dev-incomplete"}';
    writeFileSync(okIdPath, brokenPayload, 'utf8');
    const okInitLog = join(okWs, 'init.log');
    const okEnvLog = join(okWs, 'env.log');
    const okBin = join(okWs, 'osmat-runner');
    const recoveredIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(
      okBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'device' && args[1] === 'init') {
  const out = args[args.indexOf('--identity') + 1];
  fs.appendFileSync(${JSON.stringify(okInitLog)}, (fs.existsSync(out) ? 'exists' : 'backed-up') + '\\n');
  fs.writeFileSync(out, ${JSON.stringify(JSON.stringify(recoveredIdentity))}, 'utf8');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(okEnvLog)}, JSON.stringify({ hasKey: 'AGENT_PLATFORM_IDENTITY' in process.env, identity: process.env.AGENT_PLATFORM_IDENTITY ?? null }), 'utf8');
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    chmodSync(okBin, 0o755);

    const okSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: okWs,
      runnerBinPath: okBin,
      port: 14240,
      osmatRunnerDir: okRunnerDir,
      agentHubHomeDir: join(okWs, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async () => {
        if (existsSync(okEnvLog)) {
          return Response.json({ type: 'status', result: { host_generation: 'id-ok' } });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(okSidecar);

    const okStart = await okSidecar.start(okWs);
    expect(okStart.ok).toBe(true);
    expect(readFileSync(okInitLog, 'utf8').trim()).toBe('backed-up');
    const okBackups = readdirSync(okRunnerDir).filter((f) => f.startsWith('identity.json.corrupt-') && f.endsWith('.bak'));
    expect(okBackups).toHaveLength(1);
    expect(readFileSync(join(okRunnerDir, okBackups[0]!), 'utf8')).toBe(brokenPayload);
    expect(isValidRunnerIdentityFile(okIdPath)).toBe(true);
    expect(JSON.parse(readFileSync(okEnvLog, 'utf8'))).toEqual({ hasKey: true, identity: okIdPath });

    // Case 2: pre-set inherited AGENT_PLATFORM_IDENTITY + local device init failure -> child env must NOT contain AGENT_PLATFORM_IDENTITY
    vi.stubEnv('AGENT_PLATFORM_IDENTITY', '/tmp/inherited-foreign-identity.json');
    const failWs = makeTmp('osmat-runner-id-fail-');
    const failRunnerDir = join(failWs, '.Osmat', 'runner');
    mkdirSync(failRunnerDir, { recursive: true });
    const failIdPath = join(failRunnerDir, 'identity.json');
    writeFileSync(failIdPath, '{corrupt', 'utf8');
    const failInitEnvLog = join(failWs, 'init-env.log');
    const failEnvLog = join(failWs, 'env.log');
    const failBin = join(failWs, 'osmat-runner');
    writeFileSync(
      failBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'device' && args[1] === 'init') {
  fs.writeFileSync(${JSON.stringify(failInitEnvLog)}, JSON.stringify({ hasKey: 'AGENT_PLATFORM_IDENTITY' in process.env }), 'utf8');
  process.exit(1);
}
fs.writeFileSync(${JSON.stringify(failEnvLog)}, JSON.stringify({ hasKey: 'AGENT_PLATFORM_IDENTITY' in process.env, identity: process.env.AGENT_PLATFORM_IDENTITY ?? null }), 'utf8');
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    chmodSync(failBin, 0o755);

    const failSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: failWs,
      runnerBinPath: failBin,
      port: 14241,
      osmatRunnerDir: failRunnerDir,
      agentHubHomeDir: join(failWs, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async () => {
        if (existsSync(failEnvLog)) {
          return Response.json({ type: 'status', result: { host_generation: 'id-fallback' } });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(failSidecar);

    const failStart = await failSidecar.start(failWs);
    expect(failStart.ok).toBe(true);
    expect(existsSync(failIdPath)).toBe(false);
    const failBackups = readdirSync(failRunnerDir).filter((f) => f.startsWith('identity.json.corrupt-') && f.endsWith('.bak'));
    expect(failBackups).toHaveLength(1);
    expect(JSON.parse(readFileSync(failInitEnvLog, 'utf8'))).toEqual({ hasKey: false });
    expect(JSON.parse(readFileSync(failEnvLog, 'utf8'))).toEqual({ hasKey: false, identity: null });
  });
});

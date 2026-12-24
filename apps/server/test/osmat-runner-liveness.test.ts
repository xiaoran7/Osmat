/**
 * Regression tests for managed `osmat-runner` HTTP liveness classification,
 * hung-child reaping on restart/stop, startup grace, and `external_running` protection.
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';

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
  classifyManagedRunnerStatus,
  formatRunnerPortConflictMessage,
  MANAGED_RUNNER_UNRESPONSIVE_ERROR,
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
});

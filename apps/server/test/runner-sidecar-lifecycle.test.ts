/**
 * Regression tests for `AgentHubRunnerSidecarManager` statusEpoch fencing,
 * signal-aware exit invalidation (`SIGKILL`/`SIGTERM`), and clean-exit immediate recovery.
 * Author: Tanner
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import {
  buildDesktopRunnerStatus,
  formatManagedRunnerExitError,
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
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return predicate();
}

afterEach(async () => {
  while (sidecars.length > 0) {
    const s = sidecars.pop();
    if (s) await s.shutdown().catch(() => undefined);
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('@osmat/server runner sidecar statusEpoch & signal-aware exit invalidation', () => {
  it('formats exit diagnostics cleanly for clean exits, non-zero codes, signals, and stderr details', () => {
    expect(formatManagedRunnerExitError(0, null, '')).toBeNull();
    expect(formatManagedRunnerExitError(0, null, 'non-fatal warning')).toBeNull();
    expect(formatManagedRunnerExitError(null, null, '')).toBeNull();
    expect(formatManagedRunnerExitError(1, null, '')).toBe('osmat-runner exited with code 1');
    expect(formatManagedRunnerExitError(2, null, '  bind failed  \n')).toBe('bind failed');
    expect(formatManagedRunnerExitError(null, 'SIGKILL', '')).toBe('osmat-runner terminated by signal SIGKILL');
    expect(formatManagedRunnerExitError(null, 'SIGTERM', '')).toBe('osmat-runner terminated by signal SIGTERM');
    expect(formatManagedRunnerExitError(null, 'SIGTERM', 'fatal panic on shutdown')).toBe('fatal panic on shutdown');

    const built = buildDesktopRunnerStatus({
      classified: {
        state: 'managed_running',
        running: true,
        managedByOsmat: true,
        portConflict: false,
        runnerStarting: false,
        lastError: null,
      },
      binaryPath: '/opt/osmat/osmat-runner',
      port: 14250,
      meta: {
        deviceId: 'dev-1',
        deviceName: 'Desk',
        boundGateway: 'https://hub.example.test',
        configDir: '/tmp/runner',
        configSource: 'osmat-home',
        unifiedHomeActive: true,
        legacyMigrationAvailable: false,
      },
      liveProbe: {
        reachable: true,
        portOccupiedByOther: false,
        starting: false,
        remoteConnected: true,
        remoteTransport: 'ws',
        remoteEndpoint: 'wss://hub.example.test',
        hostGeneration: 'gen-1',
      },
      pid: 9001,
      lastError: null,
    });
    expect(built.binaryName).toBe('osmat-runner');
    expect(built.consoleUrl).toBe('http://127.0.0.1:14250');
    expect(built.pid).toBe(9001);
    expect(built.hostGeneration).toBe('gen-1');
  });

  it('invalidates cachedStatus immediately on clean exit (code 0) so autoStartIfAvailable() restarts without waiting 3s', async () => {
    const wsDir = makeTmp('osmat-runner-clean-exit-');
    const pidLog = join(wsDir, 'pids.log');
    const exitFlag = join(wsDir, 'exit-now.flag');
    writeFileSync(
      join(wsDir, 'web'),
      `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');
const t = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(exitFlag)})) {
    fs.unlinkSync(${JSON.stringify(exitFlag)});
    clearInterval(t);
    process.exit(0);
  }
}, 20);
`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    let activePid = 0;
    const readLatestPid = (): number => {
      if (!existsSync(pidLog)) return 0;
      const lines = readFileSync(pidLog, 'utf8').trim().split('\n').filter(Boolean);
      return lines.length > 0 ? Number(lines[lines.length - 1]) : 0;
    };

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14251,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async () => {
        activePid = readLatestPid();
        if (activePid > 0 && isPidAlive(activePid)) {
          return Response.json({ type: 'status', result: { host_generation: `pid-${activePid}` } });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(sidecar);

    const started = await sidecar.start(wsDir);
    expect(started.ok).toBe(true);
    expect(started.status.state).toBe('managed_running');
    const firstPid = started.status.pid!;
    expect(firstPid).toBeGreaterThan(0);

    // Trigger clean exit (code 0) while the 3,000 ms status cache is still warm
    writeFileSync(exitFlag, '1', 'utf8');
    expect(await waitForPidExit(firstPid)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));

    // Default non-forced getStatus(false) must immediately report stopped, not stale managed_running
    const afterExit = await sidecar.getStatus(false);
    expect(afterExit.state).toBe('stopped');
    expect(afterExit.running).toBe(false);
    expect(afterExit.managedByOsmat).toBe(false);
    expect(afterExit.pid).toBeNull();
    expect(afterExit.lastError).toBeNull();

    // autoStartIfAvailable() must immediately restart instead of skipping due to stale cache
    const restarted = await sidecar.autoStartIfAvailable(wsDir);
    expect(restarted.state).toBe('managed_running');
    expect(restarted.running).toBe(true);
    expect(restarted.pid).not.toBeNull();
    expect(restarted.pid).not.toBe(firstPid);
  });

  it('invalidates cachedStatus and records signal diagnostics on unexpected SIGKILL and SIGTERM exits (post-start and during start)', async () => {
    if (process.platform === 'win32') return;
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    // 1) Post-start SIGKILL and SIGTERM exits invalidate cache and record signal in lastError
    for (const sig of ['SIGKILL', 'SIGTERM'] as const) {
      const wsDir = makeTmp(`osmat-runner-sig-${sig.toLowerCase()}-`);
      const pidLog = join(wsDir, 'pids.log');
      writeFileSync(
        join(wsDir, 'web'),
        `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');
setInterval(() => {}, 1000);
`,
        'utf8',
      );

      const readLatestPid = (): number => {
        if (!existsSync(pidLog)) return 0;
        const lines = readFileSync(pidLog, 'utf8').trim().split('\n').filter(Boolean);
        return lines.length > 0 ? Number(lines[lines.length - 1]) : 0;
      };

      const sidecar = new AgentHubRunnerSidecarManager({
        defaultWorkspaceRoot: wsDir,
        runnerBinPath: process.execPath,
        port: sig === 'SIGKILL' ? 14252 : 14253,
        osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
        agentHubHomeDir: join(wsDir, '.agenthub'),
        startupTimeoutMs: 2_000,
        fetchImpl: (async () => {
          const pid = readLatestPid();
          if (pid > 0 && isPidAlive(pid)) {
            return Response.json({ type: 'status', result: { host_generation: `sig-${pid}` } });
          }
          throw new Error('ECONNREFUSED');
        }) as typeof fetch,
      });
      sidecars.push(sidecar);

      const started = await sidecar.start(wsDir);
      expect(started.ok).toBe(true);
      const pid = started.status.pid!;

      process.kill(pid, sig);
      expect(await waitForPidExit(pid)).toBe(true);
      await new Promise((r) => setTimeout(r, 30));

      const afterCrash = await sidecar.getStatus(false);
      expect(afterCrash.state).toBe('stopped');
      expect(afterCrash.running).toBe(false);
      expect(afterCrash.managedByOsmat).toBe(false);
      expect(afterCrash.pid).toBeNull();
      expect(afterCrash.lastError).toContain(sig);

      const recovered = await sidecar.autoStartIfAvailable(wsDir);
      expect(recovered.state).toBe('managed_running');
      expect(recovered.lastError).toBeNull();
    }

    // 2) Signal crash during start() surfaces signal error instead of generic readiness timeout
    const crashWs = makeTmp('osmat-runner-start-sigkill-');
    const crashPidFile = join(crashWs, 'pid.txt');
    writeFileSync(
      join(crashWs, 'web'),
      `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(crashPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    const crashSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: crashWs,
      runnerBinPath: process.execPath,
      port: 14254,
      osmatRunnerDir: join(crashWs, '.Osmat', 'runner'),
      agentHubHomeDir: join(crashWs, '.agenthub'),
      startupTimeoutMs: 3_000,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(crashSidecar);

    const startPromise = crashSidecar.start(crashWs);
    expect(await waitUntil(() => existsSync(crashPidFile))).toBe(true);
    const dyingPid = Number(readFileSync(crashPidFile, 'utf8').trim());
    process.kill(dyingPid, 'SIGKILL');

    const failedStart = await startPromise;
    expect(failedStart.ok).toBe(false);
    expect(failedStart.statusCode).toBe(502);
    expect(failedStart.message).toContain('SIGKILL');
    expect(failedStart.status.lastError).toContain('SIGKILL');
    expect((await crashSidecar.getStatus(false)).lastError).toContain('SIGKILL');
  });

  it('rejects stale in-flight getStatus() commits via statusEpoch when stop() or getStatus(true) runs concurrently', async () => {
    const wsDir = makeTmp('osmat-runner-epoch-stop-');
    const pidLog = join(wsDir, 'pids.log');
    writeFileSync(
      join(wsDir, 'web'),
      `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '0');

    let gateFirstProbe = false;
    let releaseStaleProbe!: () => void;
    let staleProbeStarted!: () => void;
    const staleProbeStartedPromise = new Promise<void>((r) => {
      staleProbeStarted = r;
    });
    const staleProbeReleasePromise = new Promise<void>((r) => {
      releaseStaleProbe = r;
    });
    let liveHealthy = true;

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 14255,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      startupTimeoutMs: 2_000,
      fetchImpl: (async () => {
        if (gateFirstProbe) {
          gateFirstProbe = false;
          staleProbeStarted();
          await staleProbeReleasePromise;
          throw new Error('ECONNREFUSED');
        }
        if (liveHealthy && existsSync(pidLog) && readFileSync(pidLog, 'utf8').trim()) {
          return Response.json({ type: 'status', result: { host_generation: 'epoch-live' } });
        }
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    sidecars.push(sidecar);

    const started = await sidecar.start(wsDir);
    expect(started.ok).toBe(true);
    const managedPid = started.status.pid!;

    // Expire cache by invalidating, then launch an in-flight getStatus(false) while child is alive
    sidecar.invalidateStatusCache();
    gateFirstProbe = true;
    const staleStatusPromise = sidecar.getStatus(false);
    await staleProbeStartedPromise;

    // Concurrent stop() reaps the managed child and finishes its own forced status check
    liveHealthy = false;
    const stopped = await sidecar.stop();
    expect(stopped.ok).toBe(true);
    expect(stopped.status.state).toBe('stopped');
    expect(stopped.status.managedByOsmat).toBe(false);
    expect(stopped.status.pid).toBeNull();
    expect(stopped.status.lastError).toBeNull();
    expect(await waitForPidExit(managedPid)).toBe(true);

    // Release the older in-flight probe (which saw managedAlive=true before stop() and reachable=false after)
    releaseStaleProbe();
    const staleReturned = await staleStatusPromise;
    expect(staleReturned.state).toBe('stopped');
    expect(staleReturned.managedByOsmat).toBe(false);
    expect(staleReturned.pid).toBeNull();
    expect(staleReturned.lastError).toBeNull();
    expect(staleReturned.lastError).not.toBe(MANAGED_RUNNER_UNRESPONSIVE_ERROR);

    // Cached status and shared lastError must remain completely clean
    const finalStatus = await sidecar.getStatus(false);
    expect(finalStatus.state).toBe('stopped');
    expect(finalStatus.running).toBe(false);
    expect(finalStatus.managedByOsmat).toBe(false);
    expect(finalStatus.pid).toBeNull();
    expect(finalStatus.lastError).toBeNull();

    // Also verify forceRefresh supersedes an older non-forced probe
    let releaseOldNonForced!: () => void;
    let oldNonForcedStarted!: () => void;
    const oldStarted = new Promise<void>((r) => {
      oldNonForcedStarted = r;
    });
    const oldRelease = new Promise<void>((r) => {
      releaseOldNonForced = r;
    });
    let callCount = 0;
    const forceSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: join(wsDir, 'missing-bin'),
      port: 14256,
      osmatRunnerDir: join(wsDir, '.Osmat', 'runner'),
      agentHubHomeDir: join(wsDir, '.agenthub'),
      fetchImpl: (async () => {
        callCount += 1;
        if (callCount === 1) {
          oldNonForcedStarted();
          await oldRelease;
          return Response.json({ type: 'status', result: { host_generation: 'stale-gen' } });
        }
        return Response.json({ type: 'status', result: { host_generation: 'fresh-gen' } });
      }) as typeof fetch,
    });
    sidecars.push(forceSidecar);

    const slowNonForced = forceSidecar.getStatus(false);
    await oldStarted;
    const forced = await forceSidecar.getStatus(true);
    expect(forced.hostGeneration).toBe('fresh-gen');

    releaseOldNonForced();
    const slowResolved = await slowNonForced;
    expect(slowResolved.hostGeneration).toBe('fresh-gen');
    expect((await forceSidecar.getStatus(false)).hostGeneration).toBe('fresh-gen');
  });
});

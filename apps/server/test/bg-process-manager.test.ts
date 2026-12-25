/**
 * Regression tests for `BackgroundProcessManager` (`bg-process-manager.ts`).
 * Covers POSIX launcher-shell grandchild cleanup, history retention while groups are alive,
 * idempotent stops, and confined `cwd` validation in Unicode/space workspaces.
 *
 * Author: Tanner
 */
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundProcessManager, buildBgProcessToolsRuntime } from '../src/bg-process-manager.js';

const tempDirs: string[] = [];

function makeUnicodeTempDir(prefix = 'osmat-bg-工作区 测试-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function buildLauncherCommand(pidFile: string): string {
  const sq = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${sq(process.execPath)} -e 'setInterval(() => {}, 1000)' </dev/null >/dev/null 2>&1 & echo $! > ${sq(pidFile)}`;
}

async function waitForPidFile(pidFile: string): Promise<number> {
  let parsed = 0;
  await expect
    .poll(
      () => {
        try {
          const raw = readFileSync(pidFile, 'utf8').trim();
          const n = Number(raw);
          if (Number.isInteger(n) && n > 0) {
            parsed = n;
            return true;
          }
          return false;
        } catch {
          return false;
        }
      },
      { timeout: 4000 },
    )
    .toBe(true);
  return parsed;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('BackgroundProcessManager cwd validation & Chinese/space workspaces', () => {
  it('rejects regular files, broken symlinks, and missing paths with structured errors without throwing', async () => {
    const ws = makeUnicodeTempDir();
    const regularFile = join(ws, 'readme-说明.txt');
    writeFileSync(regularFile, 'hello', 'utf8');
    const brokenLink = join(ws, '悬空 链接');
    let hasBrokenLink = false;
    try {
      symlinkSync(join(ws, '不存在的目标'), brokenLink);
      hasBrokenLink = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    }
    const validSubdir = join(ws, '子目录 空间');
    mkdirSync(validSubdir);

    const mgr = new BackgroundProcessManager();
    const runtime = buildBgProcessToolsRuntime({ workspaceRoot: ws, manager: mgr });
    try {
      const fileRes = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: 'readme-说明.txt' });
      expect(fileRes.ok).toBe(false);
      if (!fileRes.ok) expect(fileRes.error).toMatch(/not a directory/i);

      const nestedUnderFile = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: 'readme-说明.txt/sub' });
      expect(nestedUnderFile.ok).toBe(false);
      if (!nestedUnderFile.ok) {
        expect(nestedUnderFile.error).toMatch(
          process.platform === 'win32' ? /not a directory|does not exist/i : /not a directory/i,
        );
      }

      if (hasBrokenLink) {
        const brokenRes = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: '悬空 链接' });
        expect(brokenRes.ok).toBe(false);
        if (!brokenRes.ok) expect(brokenRes.error).toMatch(/does not exist/i);
      }

      const missingRes = mgr.startTask({ workspaceRoot: ws, command: 'echo ok', cwd: 'missing-目录' });
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) expect(missingRes.error).toMatch(/does not exist/i);

      const toolFileRes = await runtime.execute({
        name: 'bg_process',
        input: { action: 'start', command: 'echo ok', cwd: 'readme-说明.txt' },
      });
      expect(toolFileRes?.ok).toBe(false);
      expect(toolFileRes?.isError).toBe(true);
      const parsed = JSON.parse(toolFileRes!.content) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toMatch(/not a directory/i);

      const okCommand =
        process.platform === 'win32'
          ? `& '${process.execPath.replaceAll("'", "''")}' -e "console.log('UNICODE_CWD_OK')"`
          : `${JSON.stringify(process.execPath)} -e "console.log('UNICODE_CWD_OK')"`;
      const okRes = mgr.startTask({
        workspaceRoot: ws,
        command: okCommand,
        cwd: '子目录 空间',
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        await expect
          .poll(() => {
            const logs = mgr.getLogs(okRes.task.taskId, 4000, ws);
            return logs.ok ? logs.logs : '';
          }, { timeout: 8000 })
          .toContain('UNICODE_CWD_OK');
      }
    } finally {
      await mgr.stopAll();
    }
  });
});

describe.skipIf(process.platform === 'win32')('BackgroundProcessManager POSIX process-group cleanup', () => {
  async function startLauncherAndAwaitExit(mgr: BackgroundProcessManager, ws: string, pidFile: string) {
    const started = mgr.startTask({
      workspaceRoot: ws,
      label: 'launcher-worker',
      command: buildLauncherCommand(pidFile),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);

    const grandchildPid = await waitForPidFile(pidFile);
    await expect
      .poll(() => mgr.listTasks(ws).find((t) => t.taskId === started.task.taskId)?.status, { timeout: 4000 })
      .toBe('exited');
    expect(isPidAlive(grandchildPid)).toBe(true);
    return { taskId: started.task.taskId, shellPid: started.task.pid!, grandchildPid };
  }

  it('reaps launcher-shell grandchildren on stopTask and keeps repeated stops idempotent', async () => {
    const ws = makeUnicodeTempDir();
    const mgr = new BackgroundProcessManager();
    let grandchildPid = 0;
    try {
      const launched = await startLauncherAndAwaitExit(mgr, ws, join(ws, 'grandchild-stopTask.pid'));
      grandchildPid = launched.grandchildPid;

      const firstStop = await mgr.stopTask(launched.taskId, ws);
      expect(firstStop.ok).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(false);

      const killSpy = vi.spyOn(process, 'kill');
      const secondStop = await mgr.stopTask(launched.taskId, ws);
      expect(secondStop.ok).toBe(true);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await mgr.stopAll();
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  });

  it('reaps launcher-shell grandchildren only for the target workspace on stopTasksForWorkspace', async () => {
    const wsA = makeUnicodeTempDir('osmat-bg-工作区A ');
    const wsB = makeUnicodeTempDir('osmat-bg-工作区B ');
    const mgr = new BackgroundProcessManager();
    let pidA = 0;
    let pidB = 0;
    try {
      const taskA = await startLauncherAndAwaitExit(mgr, wsA, join(wsA, 'gc-a.pid'));
      const taskB = await startLauncherAndAwaitExit(mgr, wsB, join(wsB, 'gc-b.pid'));
      pidA = taskA.grandchildPid;
      pidB = taskB.grandchildPid;

      await mgr.stopTasksForWorkspace(wsA);
      expect(isPidAlive(pidA)).toBe(false);
      expect(isPidAlive(pidB)).toBe(true);

      await mgr.stopTasksForWorkspace(wsB);
      expect(isPidAlive(pidB)).toBe(false);
    } finally {
      await mgr.stopAll();
      for (const pid of [pidA, pidB]) {
        if (pid > 0 && isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
    }
  });

  it('reaps launcher-shell grandchildren on stopAll even after history pruning threshold is exceeded', async () => {
    const ws = makeUnicodeTempDir('osmat-bg-清理 测试-');
    const mgr = new BackgroundProcessManager();
    let grandchildPid = 0;
    try {
      const launched = await startLauncherAndAwaitExit(mgr, ws, join(ws, 'gc-prune.pid'));
      grandchildPid = launched.grandchildPid;

      // Start and finish > 24 short tasks to trigger pruneHistory().
      for (let i = 0; i < 26; i += 1) {
        const res = mgr.startTask({ workspaceRoot: ws, command: 'true' });
        expect(res.ok).toBe(true);
        if (res.ok) {
          await expect
            .poll(() => mgr.listTasks(ws).find((t) => t.taskId === res.task.taskId)?.status, { timeout: 3000 })
            .toBe('exited');
        }
      }

      // Launcher task must still be retained while its process group is alive.
      expect(mgr.listTasks(ws).some((t) => t.taskId === launched.taskId)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      await mgr.stopAll();
      expect(isPidAlive(grandchildPid)).toBe(false);
    } finally {
      await mgr.stopAll();
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  });
});

describe('BackgroundProcessManager POSIX process-group ownership (pure mock)', () => {
  it('does not send any termination signal after parent exit, natural descendant exit, and PGID reuse', async () => {
    const ws = makeUnicodeTempDir('osmat-bg-mock-');
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    try {
      const reusedPid = 42424;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const statusPipe = new PassThrough();
      const fakeGuardian = Object.assign(new EventEmitter(), {
        pid: reusedPid,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin,
        stdout,
        stderr,
        stdio: [stdin, stdout, stderr, statusPipe],
      }) as unknown as ChildProcess;

      const mockSpawn = vi.fn(() => fakeGuardian) as unknown as typeof spawn;
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

      const mgr = new BackgroundProcessManager({ spawnProcess: mockSpawn });
      const started = mgr.startTask({ workspaceRoot: ws, command: 'worker &', label: 'mock-launcher' });
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error(started.error);
      expect(started.task.pid).toBe(reusedPid);

      // 1. Parent launcher shell exits while descendants are still alive (guardian stays alive).
      statusPipe.write('0\n');
      const afterParentExit = mgr.listTasks(ws).find((t) => t.taskId === started.task.taskId);
      expect(afterParentExit?.status).toBe('exited');
      expect(afterParentExit?.exitCode).toBe(0);

      // 2. Descendants exit naturally -> sentinel pipe closes -> guardian exits and releases ownership.
      (fakeGuardian as unknown as { exitCode: number | null }).exitCode = 0;
      statusPipe.end();
      fakeGuardian.emit('exit', 0, null);
      fakeGuardian.emit('close', 0, null);

      // 3. OS reuses numeric PID/PGID 42424 for an unrelated live process (killSpy returns true for -42424 / 42424).
      killSpy.mockClear();

      // 4. Stopping the old task (via stopTask and stopAll) must NOT send any signal to the reused PGID.
      const stopRes = await mgr.stopTask(started.task.taskId, ws);
      expect(stopRes.ok).toBe(true);
      await mgr.stopAll();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });
});

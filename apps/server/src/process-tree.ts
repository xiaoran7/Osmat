/**
 * Cross-platform process-tree termination helper (`process-tree.ts`).
 * Reaps Windows child trees via `taskkill /PID <pid> /T /F` and POSIX process groups via `-pid`.
 * Author: Tanner
 */
import { execFile, type ChildProcess } from 'node:child_process';

const POSIX_KILL_WAIT_MS = 2_500;
const POSIX_POLL_INTERVAL_MS = 20;

function execQuick(bin: string, args: string[], timeout = 2_500): Promise<void> {
  return new Promise((done) => {
    execFile(bin, args, { windowsHide: true, timeout, maxBuffer: 256 * 1024 }, () => {
      done();
    });
  });
}

function isProcessAlive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ESRCH' || code === 'EPERM') return false;
    return false;
  }
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      child.off('exit', done);
      child.off('error', done);
      resolve();
    };
    child.once('exit', done);
    child.once('error', done);
    timer = setTimeout(done, timeoutMs);
    timer.unref();
  });
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export async function killProcessTreeSafe(
  pid: number | null,
  child?: ChildProcess | null,
): Promise<void> {
  try {
    child?.stdin?.end();
  } catch {
    // ignore
  }
  const targetPid = pid && pid > 0 ? pid : (child?.pid && child.pid > 0 ? child.pid : null);
  if (process.platform === 'win32') {
    if (targetPid) {
      await execQuick('taskkill.exe', ['/PID', String(targetPid), '/T', '/F'], 2_500);
    }
    try {
      child?.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }

  const deadline = Date.now() + POSIX_KILL_WAIT_MS;
  const exitWait =
    targetPid && child && child.exitCode === null && child.signalCode === null
      ? waitForChildExit(child, POSIX_KILL_WAIT_MS)
      : null;

  if (targetPid) {
    try {
      process.kill(-targetPid, 'SIGKILL');
    } catch {
      // ignore
    }
    try {
      process.kill(targetPid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
  try {
    child?.kill('SIGKILL');
  } catch {
    // ignore
  }

  if (exitWait) {
    await exitWait;
  }
  if (targetPid) {
    while ((isProcessAlive(targetPid) || isProcessAlive(-targetPid)) && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepUnref(Math.min(POSIX_POLL_INTERVAL_MS, remaining));
    }
  }
}

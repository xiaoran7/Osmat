/**
 * Cross-platform process-tree termination helper (`process-tree.ts`).
 * Reaps Windows child trees via `taskkill /PID <pid> /T /F` and POSIX process groups via `-pid`.
 * Author: Tanner
 */
import { execFile, type ChildProcess } from 'node:child_process';

function execQuick(bin: string, args: string[], timeout = 2_500): Promise<void> {
  return new Promise((done) => {
    execFile(bin, args, { windowsHide: true, timeout, maxBuffer: 256 * 1024 }, () => {
      done();
    });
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
  if (pid && pid > 0) {
    if (process.platform === 'win32') {
      await execQuick('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 2_500);
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // ignore
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }
  try {
    child?.kill('SIGKILL');
  } catch {
    // ignore
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        child.off('exit', onDone);
        done();
      }, 500);
      timer.unref?.();
      const onDone = () => {
        clearTimeout(timer);
        done();
      };
      child.once('exit', onDone);
    });
  }
}

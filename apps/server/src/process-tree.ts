/**
 * Cross-platform process-tree termination helper (`process-tree.ts`).
 * Reaps Windows child trees via `taskkill /PID <pid> /T /F` and POSIX process groups via `-pid`.
 * Author: Tanner
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 as win32Path } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const taskkill = promisify(execFile);

export function resolveWindowsTaskkillPath(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (filePath: string) => boolean = existsSync,
): string {
  const systemRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || 'C:\\Windows';
  const candidate = win32Path.join(systemRoot, 'System32', 'taskkill.exe');
  return fileExists(candidate) ? candidate : 'taskkill.exe';
}

function signalProcess(target: number, signal: 0 | 'SIGKILL'): boolean {
  try {
    return process.kill(target, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

export async function killProcessTreeSafe(pid: number | null, child?: ChildProcess | null): Promise<void> {
  const target = pid ?? child?.pid;
  if (!target || target <= 0) return;
  const windows = process.platform === 'win32';
  const exited = () => child && (child.exitCode !== null || child.signalCode !== null);
  if (windows) {
    if (exited()) return;
    try {
      await taskkill(resolveWindowsTaskkillPath(), ['/PID', String(target), '/T', '/F'], { windowsHide: true, timeout: 10_000 });
    } catch (err) {
      if (signalProcess(target, 0)) throw err;
    }
  } else {
    // A detached shell may exit before the last process in its group.
    if (!signalProcess(-target, 'SIGKILL') && !exited()) signalProcess(target, 'SIGKILL');
  }

  const deadline = Date.now() + 2_500;
  while (signalProcess(target, 0) || (!windows && signalProcess(-target, 0)) || (child && !exited())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for process tree ${target} to exit.`);
    await delay(20);
  }
}

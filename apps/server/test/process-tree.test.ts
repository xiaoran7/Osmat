import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { killProcessTreeSafe } from '../src/process-tree.js';

function readErrnoCode(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN';
  }
}

async function waitForFilePid(filePath: string, timeoutMs = 2_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(filePath, 'utf8').trim();
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    } catch {
      // file not written yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for pid file ${filePath}`);
}

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('killProcessTreeSafe (POSIX)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('waits for POSIX child exit so process.kill(pid, 0) immediately throws ESRCH', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      detached: true,
    });
    const pid = child.pid!;
    expect(pid).toBeGreaterThan(0);

    await killProcessTreeSafe(pid, child);

    expect(readErrnoCode(() => process.kill(pid, 0))).toBe('ESRCH');
  });

  it('kills detached child and grandchild processes in the same process group', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-proc-tree-'));
    tempDirs.push(dir);
    const grandchildPidFile = join(dir, 'grandchild.pid');
    const script = [
      `const { spawn } = require('node:child_process');`,
      `const { writeFileSync } = require('node:fs');`,
      `const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
      `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), 'utf8');`,
      `setInterval(() => {}, 1000);`,
    ].join('\n');

    const child = spawn(process.execPath, ['-e', script], {
      stdio: 'ignore',
      detached: true,
    });
    const childPid = child.pid!;
    const grandchildPid = await waitForFilePid(grandchildPidFile);
    expect(readErrnoCode(() => process.kill(grandchildPid, 0))).toBeNull();

    await killProcessTreeSafe(childPid, child);

    expect(readErrnoCode(() => process.kill(childPid, 0))).toBe('ESRCH');
    expect(readErrnoCode(() => process.kill(grandchildPid, 0))).toBe('ESRCH');
  });

  it('polls until ESRCH when called with pid only (no ChildProcess handle)', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      detached: true,
    });
    const pid = child.pid!;
    expect(pid).toBeGreaterThan(0);

    await killProcessTreeSafe(pid, null);

    expect(readErrnoCode(() => process.kill(pid, 0))).toBe('ESRCH');
  });

  it('returns promptly without waiting for timeout when child already exited', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      stdio: 'ignore',
      detached: true,
    });
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));

    const startedAt = Date.now();
    await killProcessTreeSafe(child.pid ?? null, child);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
  });
});

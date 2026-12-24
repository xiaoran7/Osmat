/**
 * Osmat — POST /v1/terminal/exec AbortSignal & Process-Tree Cleanup Regression Suite.
 * Author: Tanner
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TerminalExecResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const jsonHeaders = { 'Content-Type': 'application/json' };

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return await predicate();
}

describe('@osmat/server POST /v1/terminal/exec abort propagation', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('completes normal POST /v1/terminal/exec without premature abort after body consumption', async () => {
    const dataDir = await makeDir('osmat-term-ok-data-');
    const workspaceDir = await makeDir('osmat-term-工作区 ok-');
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/terminal/exec`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ engine: 'host-shell', command: 'echo hello-terminal', sessionId: 'term-ok' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TerminalExecResult;
    expect(body.ok).toBe(true);
    expect(body.exitCode).toBe(0);
    expect(body.stdout).toContain('hello-terminal');
    expect(body.cwd).toBe(workspaceDir);
  });

  it.skipIf(process.platform === 'win32')(
    'terminates child and grandchild processes with 0 residual processes when client aborts POST /v1/terminal/exec',
    async () => {
      const dataDir = await makeDir('osmat-term-abort-data-');
      const workspaceDir = await makeDir('osmat-term-工作区 abort-');
      const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
      activeServers.push(srv);
      const { url } = await srv.start(0, '127.0.0.1');

      const pidFile = join(workspaceDir, 'pids.txt');
      const ac = new AbortController();
      const command = `echo $$ > "${pidFile}"; (sleep 20 & echo $! >> "${pidFile}"; wait) & echo $! >> "${pidFile}"; wait`;
      const reqPromise = fetch(`${url}/v1/terminal/exec`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ engine: 'host-shell', command, timeoutMs: 10_000, sessionId: 'term-abort' }),
        signal: ac.signal,
      }).catch((err: unknown) => err);

      let pids: number[] = [];
      const spawned = await waitFor(async () => {
        try {
          const raw = await readFile(pidFile, 'utf8');
          pids = raw.trim().split(/\s+/).map((v) => Number.parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0);
          return pids.length >= 3;
        } catch {
          return false;
        }
      }, 3_000);
      expect(spawned).toBe(true);
      expect(pids.length).toBeGreaterThanOrEqual(3);

      ac.abort();
      await reqPromise;

      const allExited = await waitFor(() => pids.every((pid) => !isPidAlive(pid)), 2_000);
      const survivors = pids.filter((pid) => isPidAlive(pid));
      for (const pid of survivors) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
      expect(allExited).toBe(true);
      expect(survivors).toEqual([]);
    },
  );
});

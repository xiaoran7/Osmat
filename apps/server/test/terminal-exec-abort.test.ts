/**
 * Osmat — POST /v1/terminal/exec AbortSignal & Process-Tree Cleanup Regression Suite.
 * Author: Tanner
 */
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalExecResult } from '@osmat/protocol';

type KillHook = (
  pid: number | null,
  child: ChildProcess | null | undefined,
  realKill: (pid: number | null, child?: ChildProcess | null) => Promise<void>,
) => Promise<void>;

const killControl = vi.hoisted(() => ({
  hook: null as KillHook | null,
  realKill: null as ((pid: number | null, child?: ChildProcess | null) => Promise<void>) | null,
  children: [] as ChildProcess[],
}));

vi.mock('../src/process-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/process-tree.js')>();
  killControl.realKill = actual.killProcessTreeSafe;
  return {
    ...actual,
    killProcessTreeSafe: async (pid: number | null, child?: ChildProcess | null) => {
      if (child) killControl.children.push(child);
      if (killControl.hook) return killControl.hook(pid, child, actual.killProcessTreeSafe);
      return actual.killProcessTreeSafe(pid, child);
    },
  };
});

import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { executeInteractiveTerminal } from '../src/production-executors.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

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

  it('does not restore a previous workspace when an in-flight shell finishes after its CWD is cleared', async () => {
    const root = await realpath(await makeDir('osmat-cwd-switch-'));
    const child = join(root, 'child');
    await mkdir(child);
    const sessionCwds = new Map<string, string>();
    const command = process.platform === 'win32' ? '(Get-Location).Path' : 'pwd';
    const request = { sessionId: 'one', engine: 'host-shell', command } as const;
    const running = executeInteractiveTerminal(request, {
      workspace: new NodeWorkspaceOperations(child), sessionCwds,
    });
    sessionCwds.delete('one');
    expect((await running).cwd).toBe(child);
    const next = await executeInteractiveTerminal(request, {
      workspace: new NodeWorkspaceOperations(root), sessionCwds,
    });
    expect(next.cwd).toBe(root);
    expect(next.stdout).toBe(root);
  });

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

  it('resets cached session CWD on workspace switch (child -> parent) and clear, while preserving CWD on unrelated, same-workspace, or rejected PATCH', async () => {
    const dataDir = await makeDir('osmat-term-ws-data-');
    const parentDir = await realpath(await makeDir('osmat-父工作区 dir-'));
    const childDir = join(parentDir, '子工作区 sub');
    const nestedDir = join(parentDir, '嵌套目录 nested');
    const unregisteredDir = await realpath(await makeDir('osmat-未注册工作区-'));
    await mkdir(childDir, { recursive: true });
    await mkdir(nestedDir, { recursive: true });

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: parentDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Register parent and child workspaces
    const regParent = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ path: parentDir }),
    });
    expect(regParent.status).toBe(200);
    const regChild = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ path: childDir }),
    });
    expect(regChild.status).toBe(200);

    // Create a session bound to childDir
    const createRes = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'ws-switch-test', workspacePath: childDir }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { ok: boolean; session: { sessionId: string } };
    const sid = created.session.sessionId;
    const pwdCmd = process.platform === 'win32' ? '(Get-Location).Path' : 'pwd';

    const execTerm = async (command: string): Promise<TerminalExecResult> => {
      const r = await fetch(`${url}/v1/terminal/exec`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ engine: 'host-shell', command, sessionId: sid }),
      });
      expect(r.status).toBe(200);
      return (await r.json()) as TerminalExecResult;
    };

    // 1) Initial command in childDir caches childDir in sessionCwds
    const inChild = await execTerm(pwdCmd);
    expect(inChild.ok).toBe(true);
    expect(inChild.cwd).toBe(childDir);

    // 2) Switching session workspace from childDir to parentDir must reset cached CWD to parentDir
    const patchToParent = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ workspacePath: parentDir }),
    });
    expect(patchToParent.status).toBe(200);

    const afterSwitch = await execTerm(pwdCmd);
    expect(afterSwitch.ok).toBe(true);
    expect(afterSwitch.cwd).toBe(parentDir);

    // 3) cd into nestedDir inside parentDir, then verify unrelated / same-workspace / rejected PATCHes preserve nestedDir
    const moved = await execTerm(process.platform === 'win32'
      ? `Set-Location -LiteralPath '${nestedDir.replaceAll("'", "''")}'`
      : `cd "${nestedDir}" && ${pwdCmd}`);
    expect(moved.ok).toBe(true);
    expect(moved.cwd).toBe(nestedDir);

    const patchTitle = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'renamed-session', pinned: true }),
    });
    expect(patchTitle.status).toBe(200);
    expect((await execTerm(pwdCmd)).cwd).toBe(nestedDir);

    const patchSameWs = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ workspacePath: parentDir }),
    });
    expect(patchSameWs.status).toBe(200);
    expect((await execTerm(pwdCmd)).cwd).toBe(nestedDir);

    const patchRejected = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ workspacePath: unregisteredDir }),
    });
    expect(patchRejected.status).toBe(403);
    expect((await execTerm(pwdCmd)).cwd).toBe(nestedDir);

    // 4) Clearing workspacePath must reset cached CWD back to default workspaceDir (parentDir)
    const patchClear = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ workspacePath: '' }),
    });
    expect(patchClear.status).toBe(200);
    expect((await execTerm(pwdCmd)).cwd).toBe(parentDir);
  });
});

describe('terminal & execShell teardown failure pipe cleanup and exit codes', () => {
  const tempDirs: string[] = [];
  const sleepCmd = process.platform === 'win32' ? 'Start-Sleep -Seconds 20' : 'sleep 20';

  afterEach(async () => {
    killControl.hook = null;
    while (killControl.children.length > 0) {
      const child = killControl.children.pop()!;
      if (killControl.realKill) {
        await killControl.realKill(child.pid ?? null, child).catch(() => undefined);
      }
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function makeWorkspace(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it.each([
    { trigger: 'timeout' as const, expectedCode: 124, expectedTimedOut: true, expectedReason: /timed out/i },
    { trigger: 'abort' as const, expectedCode: 130, expectedTimedOut: false, expectedReason: /aborted/i },
  ])(
    'executeInteractiveTerminal preserves exitCode $expectedCode, destroys pipes, and surfaces error when killProcessTreeSafe rejects on $trigger',
    async ({ trigger, expectedCode, expectedTimedOut, expectedReason }) => {
      const workspaceDir = await makeWorkspace(`osmat-term-reject-${trigger}-`);
      const killErr = 'EPERM: simulated process tree teardown failure';
      let capturedChild: ChildProcess | null = null;
      killControl.hook = async (_pid, child) => {
        capturedChild = child ?? null;
        throw new Error(killErr);
      };

      const ac = new AbortController();
      const abortTimer = trigger === 'abort' ? setTimeout(() => ac.abort(), 40) : null;
      const result = await executeInteractiveTerminal(
        {
          engine: 'host-shell',
          command: sleepCmd,
          timeoutMs: trigger === 'timeout' ? 50 : 10_000,
          sessionId: `reject-${trigger}`,
        },
        {
          workspace: { rootDir: workspaceDir },
          sessionCwds: new Map(),
          signal: ac.signal,
        },
      );
      if (abortTimer) clearTimeout(abortTimer);

      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(expectedCode);
      expect(result.timedOut).toBe(expectedTimedOut);
      expect(result.stderr).toMatch(expectedReason);
      expect(result.stderr).toContain(killErr);
      expect(capturedChild).not.toBeNull();
      expect(capturedChild!.stdout?.destroyed).toBe(true);
      expect(capturedChild!.stderr?.destroyed).toBe(true);
    },
  );

  it.each([
    { trigger: 'timeout' as const, expectedCode: 124, expectedTimedOut: true, expectedReason: /timed out/i },
    { trigger: 'abort' as const, expectedCode: 130, expectedTimedOut: false, expectedReason: /aborted/i },
  ])(
    'NodeWorkspaceOperations.execShell preserves exitCode $expectedCode, sets treeKilled=false, destroys pipes, and surfaces error when killProcessTreeSafe rejects on $trigger',
    async ({ trigger, expectedCode, expectedTimedOut, expectedReason }) => {
      const workspaceDir = await makeWorkspace(`osmat-shell-reject-${trigger}-`);
      const ops = new NodeWorkspaceOperations(workspaceDir);
      const killErr = 'EPERM: simulated execShell teardown failure';
      let capturedChild: ChildProcess | null = null;
      killControl.hook = async (_pid, child) => {
        capturedChild = child ?? null;
        throw new Error(killErr);
      };

      const ac = new AbortController();
      const abortTimer = trigger === 'abort' ? setTimeout(() => ac.abort(), 40) : null;
      const result = await ops.execShell({
        command: sleepCmd,
        timeoutMs: trigger === 'timeout' ? 50 : 10_000,
        signal: ac.signal,
      });
      if (abortTimer) clearTimeout(abortTimer);

      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(expectedCode);
      expect(result.timedOut).toBe(expectedTimedOut);
      expect(result.treeKilled).toBe(false);
      expect(result.error).toMatch(expectedReason);
      expect(result.error).toContain(killErr);
      expect(capturedChild).not.toBeNull();
      expect(capturedChild!.stdout?.destroyed).toBe(true);
      expect(capturedChild!.stderr?.destroyed).toBe(true);
    },
  );

  it.each([
    { trigger: 'timeout' as const, expectedCode: 124, expectedTimedOut: true },
    { trigger: 'abort' as const, expectedCode: 130, expectedTimedOut: false },
  ])(
    'NodeWorkspaceOperations.execShell sets treeKilled=true and destroys pipes when killProcessTreeSafe resolves on $trigger',
    async ({ trigger, expectedCode, expectedTimedOut }) => {
      const workspaceDir = await makeWorkspace(`osmat-shell-resolve-${trigger}-`);
      const ops = new NodeWorkspaceOperations(workspaceDir);
      let capturedChild: ChildProcess | null = null;
      killControl.hook = async (pid, child, realKill) => {
        capturedChild = child ?? null;
        return realKill(pid, child);
      };

      const ac = new AbortController();
      const abortTimer = trigger === 'abort' ? setTimeout(() => ac.abort(), 40) : null;
      const result = await ops.execShell({
        command: sleepCmd,
        timeoutMs: trigger === 'timeout' ? 50 : 10_000,
        signal: ac.signal,
      });
      if (abortTimer) clearTimeout(abortTimer);

      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(expectedCode);
      expect(result.timedOut).toBe(expectedTimedOut);
      expect(result.treeKilled).toBe(true);
      expect(capturedChild).not.toBeNull();
      expect(capturedChild!.stdout?.destroyed).toBe(true);
      expect(capturedChild!.stderr?.destroyed).toBe(true);
    },
  );

  it('NodeWorkspaceOperations.execShell prevents a late close event from racing with killProcessTreeSafe rejection', async () => {
    const workspaceDir = await makeWorkspace('osmat-shell-close-race-');
    const ops = new NodeWorkspaceOperations(workspaceDir);
    const killErr = 'Timed out waiting for process tree to exit.';
    let capturedChild: ChildProcess | null = null;
    killControl.hook = async (_pid, child) => {
      capturedChild = child ?? null;
      child?.emit('close', 0, null);
      await new Promise((r) => setTimeout(r, 15));
      throw new Error(killErr);
    };

    const result = await ops.execShell({ command: sleepCmd, timeoutMs: 50 });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(124);
    expect(result.timedOut).toBe(true);
    expect(result.treeKilled).toBe(false);
    expect(result.error).toContain(killErr);
    expect(capturedChild).not.toBeNull();
    expect(capturedChild!.stdout?.destroyed).toBe(true);
    expect(capturedChild!.stderr?.destroyed).toBe(true);
  });
});

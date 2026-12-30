import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_SHELL_DIR_EXPANSION_FILES, normalizeShellCwd } from '../src/arbiter-shell-helpers.js';
import { ArbiterWorkspaceOps } from '../src/arbiter-workspace-ops.js';
import { BackgroundProcessManager, buildBgProcessToolsRuntime } from '../src/bg-process-manager.js';
import { createOsmatServer } from '../src/index.js';
import { createServerHostToolHandlers, executeInteractiveTerminal } from '../src/production-executors.js';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const arbiters: RepoArbiter[] = [];
const bgManagers: BackgroundProcessManager[] = [];

function createTempGitEnv() {
  const root = mkdtempSync(join(tmpdir(), 'osmat-shell-parity-'));
  tempDirs.push(root);
  const workspaceDir = join(root, 'repo');
  const dataDir = join(root, 'data');
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(join(workspaceDir, 'packages', 'harness'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(join(workspaceDir, 'src', 'shared.ts'), 'export const shared = "v1";\n');
  writeFileSync(join(workspaceDir, 'src', 'temp.ts'), 'export const temp = 1;\n');
  writeFileSync(join(workspaceDir, 'src', 'user-dirty.ts'), 'export const dirty = "committed";\n');
  writeFileSync(join(workspaceDir, 'packages', 'harness', 'index.ts'), 'export const h = 1;\n');

  const git = (args: string[]) => execFileSync('git', args, { cwd: workspaceDir, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'test@osmat.dev']);
  git(['config', 'user.name', 'Osmat Test']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  const arbiter = new RepoArbiter(dataDir);
  arbiters.push(arbiter);
  const repoKey = resolveCanonicalRepoIdentity(workspaceDir).repoKey;
  const inner = new NodeWorkspaceOperations(workspaceDir, { dataDir });
  return { root, workspaceDir, dataDir, repoKey, arbiter, inner };
}

function makeOrdinaryOps(env: ReturnType<typeof createTempGitEnv>, runId: string, sessionId: string) {
  const lease = env.arbiter.acquireLease({
    runId,
    sessionId,
    repoKey: env.repoKey,
    workspacePath: env.workspaceDir,
    mode: 'scoped_shared',
    implicit: true,
    agentLabel: runId,
    taskTitle: `Ordinary ${runId}`,
    intentSummary: `Ordinary session ${runId}`,
    writeScope: { allowGlobs: ['**'] },
  });
  expect(lease.ok).toBe(true);
  return new ArbiterWorkspaceOps(env.inner, {
    arbiter: env.arbiter,
    runId,
    sessionId,
    repoKey: env.repoKey,
    authorLabel: runId,
    taskTitle: `Ordinary ${runId}`,
    intentSummary: `Ordinary session ${runId}`,
  });
}

afterEach(async () => {
  for (const mgr of bgManagers.splice(0)) await mgr.stopAll();
  for (const arbiter of arbiters.splice(0)) arbiter.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('unified async shell preflight parity across bg_process, termux_exec, and /v1/arbiter/shell', () => {
  it('blocks bg_process start on stale peer writes, unread Git dirty files, and over-cap directory wipes', async () => {
    const env = createTempGitEnv();
    const mgr = new BackgroundProcessManager();
    bgManagers.push(mgr);

    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');
    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');

    expect((await sessionB.readFile({ path: 'src/shared.ts' })).ok).toBe(true);
    const readA = await sessionA.readFile({ path: 'src/shared.ts' });
    expect(readA.ok).toBe(true);
    expect(
      (await sessionA.writeFile({
        path: 'src/shared.ts',
        content: 'export const shared = "from-a";\n',
        readToken: readA.readToken,
      })).ok,
    ).toBe(true);

    // Uncommitted local user edit in src/user-dirty.ts
    writeFileSync(join(env.workspaceDir, 'src', 'user-dirty.ts'), 'export const dirty = "local-user-edit";\n');

    // Over-cap directory
    const bulkDir = join(env.workspaceDir, 'bulk');
    mkdirSync(bulkDir, { recursive: true });
    for (let i = 0; i <= MAX_SHELL_DIR_EXPANSION_FILES; i += 1) {
      writeFileSync(join(bulkDir, `f-${i}.txt`), `f-${i}\n`);
    }

    const bgB = buildBgProcessToolsRuntime({
      workspaceRoot: env.workspaceDir,
      manager: mgr,
      sessionId: 'sess-b',
      shellError: sessionB.shellError,
    });

    const staleRes = JSON.parse(
      (await bgB.execute({ name: 'bg_process', input: { action: 'start', command: 'echo "clobber" > src/shared.ts' } }))!.content,
    );
    expect(staleRes.ok).toBe(false);
    expect(staleRes.error).toContain('STALE_READ_CONFLICT');
    expect(readFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'utf8')).toBe('export const shared = "from-a";\n');

    const dirtyRes = JSON.parse(
      (await bgB.execute({ name: 'bg_process', input: { action: 'start', command: 'echo "clobber" > src/user-dirty.ts' } }))!.content,
    );
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.error).toContain('STALE_READ_CONFLICT');
    expect(readFileSync(join(env.workspaceDir, 'src', 'user-dirty.ts'), 'utf8')).toBe('export const dirty = "local-user-edit";\n');

    const wipeRes = JSON.parse(
      (await bgB.execute({ name: 'bg_process', input: { action: 'start', command: 'rm -rf bulk' } }))!.content,
    );
    expect(wipeRes.ok).toBe(false);
    expect(wipeRes.error).toContain('SHELL_DIR_TARGET_TOO_LARGE');
    expect(existsSync(join(bulkDir, 'f-0.txt'))).toBe(true);
    expect(mgr.listTasks(env.workspaceDir)).toEqual([]);
  });

  it('awaits async shellError on bg_process write_stdin and stop', async () => {
    const env = createTempGitEnv();
    const mgr = new BackgroundProcessManager();
    bgManagers.push(mgr);

    let blockStop = false;
    const rt = buildBgProcessToolsRuntime({
      workspaceRoot: env.workspaceDir,
      manager: mgr,
      sessionId: 'sess-async',
      shellError: async (command) => {
        await Promise.resolve();
        if (command.includes('forbidden-stdin')) return 'BLOCKED (STALE_READ_CONFLICT): async stdin guard';
        if (blockStop && command.includes('process.stdin')) return 'BLOCKED (STALE_READ_CONFLICT): async stop guard';
        return undefined;
      },
    });

    const started = JSON.parse(
      (await rt.execute({
        name: 'bg_process',
        input: {
          action: 'start',
          command: `node -e "process.stdin.on('data', () => {}); setTimeout(() => process.exit(), 30000)"`,
        },
      }))!.content,
    );
    expect(started.ok).toBe(true);
    const taskId = started.task.taskId as string;

    const stdinBlocked = JSON.parse(
      (await rt.execute({ name: 'bg_process', input: { action: 'write_stdin', taskId, input: 'forbidden-stdin' } }))!.content,
    );
    expect(stdinBlocked.ok).toBe(false);
    expect(stdinBlocked.error).toContain('async stdin guard');

    blockStop = true;
    const stopBlocked = JSON.parse(
      (await rt.execute({ name: 'bg_process', input: { action: 'stop', taskId } }))!.content,
    );
    expect(stopBlocked.ok).toBe(false);
    expect(stopBlocked.error).toContain('async stop guard');
  });

  it('enforces async preflight, sorted locking, and post-execution ledger recording on termux_exec', async () => {
    const env = createTempGitEnv();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');
    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');

    const handlersA = createServerHostToolHandlers({
      workspace: sessionA,
      shellError: sessionA.shellError,
      sessionId: 'sess-a',
      skipAdbProbe: true,
    });
    const handlersB = createServerHostToolHandlers({
      workspace: sessionB,
      shellError: sessionB.shellError,
      sessionId: 'sess-b',
      skipAdbProbe: true,
    });

    // Stale peer write blocked
    const readB = await sessionB.readFile({ path: 'src/shared.ts' });
    expect(readB.ok).toBe(true);
    const readA = await sessionA.readFile({ path: 'src/shared.ts' });
    expect(readA.ok).toBe(true);
    expect(
      (await sessionA.writeFile({
        path: 'src/shared.ts',
        content: 'export const shared = "from-a";\n',
        readToken: readA.readToken,
      })).ok,
    ).toBe(true);

    const staleTermux = await handlersB.execTermux!({ engine: 'host-shell', command: 'echo "clobber" > src/shared.ts' });
    expect(staleTermux.ok).toBe(false);
    expect(staleTermux.exitCode).toBe(126);
    expect(staleTermux.stderr).toContain('STALE_READ_CONFLICT');
    expect(readFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'utf8')).toBe('export const shared = "from-a";\n');

    // Unread Git dirty file blocked
    writeFileSync(join(env.workspaceDir, 'src', 'user-dirty.ts'), 'export const dirty = "local-user-edit";\n');
    const dirtyTermux = await handlersB.execTermux!({ engine: 'builtin-shell', command: 'echo "clobber" > src/user-dirty.ts' });
    expect(dirtyTermux.ok).toBe(false);
    expect(dirtyTermux.exitCode).toBe(126);
    expect(dirtyTermux.stderr).toContain('STALE_READ_CONFLICT');
    expect(readFileSync(join(env.workspaceDir, 'src', 'user-dirty.ts'), 'utf8')).toBe('export const dirty = "local-user-edit";\n');

    // Over-cap directory wipe blocked
    const bulkDir = join(env.workspaceDir, 'bulk');
    mkdirSync(bulkDir, { recursive: true });
    for (let i = 0; i <= MAX_SHELL_DIR_EXPANSION_FILES; i += 1) {
      writeFileSync(join(bulkDir, `f-${i}.txt`), `f-${i}\n`);
    }
    const wipeTermux = await handlersB.execTermux!({ engine: 'host-shell', command: 'rm -rf bulk' });
    expect(wipeTermux.ok).toBe(false);
    expect(wipeTermux.exitCode).toBe(126);
    expect(wipeTermux.stderr).toContain('SHELL_DIR_TARGET_TOO_LARGE');
    expect(existsSync(join(bulkDir, 'f-0.txt'))).toBe(true);

    // Allowed termux_exec write records in file_change_ledger so sibling session B detects STALE_READ_CONFLICT
    const freshReadB = await sessionB.readFile({ path: 'src/shared.ts' });
    expect(freshReadB.ok).toBe(true);
    const termuxWriteA = await handlersA.execTermux!({
      engine: 'host-shell',
      command: 'printf \'export const shared = "from-termux-a";\\n\' > src/shared.ts',
    });
    expect(termuxWriteA.ok).toBe(true);
    const ledgerAfterWrite = env.arbiter.listRecentChanges(env.repoKey, 'src/shared.ts', 5, env.workspaceDir);
    expect(ledgerAfterWrite[0]?.authorRunId).toBe('run-a');
    expect(ledgerAfterWrite[0]?.changedSummary).toBe('modified via shell');

    const staleWriteB = await sessionB.writeFile({
      path: 'src/shared.ts',
      content: 'export const shared = "stale-b";\n',
      readToken: freshReadB.readToken,
    });
    expect(staleWriteB.ok).toBe(false);
    expect(staleWriteB.error).toContain('STALE_READ_CONFLICT');

    // Allowed termux_exec deletion records DELETED in ledger
    expect((await sessionA.readFile({ path: 'src/temp.ts' })).ok).toBe(true);
    const termuxDelA = await handlersA.execTermux!({ engine: 'host-shell', command: 'rm src/temp.ts' });
    expect(termuxDelA.ok).toBe(true);
    const ledgerAfterDel = env.arbiter.listRecentChanges(env.repoKey, 'src/temp.ts', 5, env.workspaceDir);
    expect(ledgerAfterDel[0]?.nextHash).toBe('DELETED');

    // Concurrent writeFile + termux_exec on the same file serialize with zero silent overwrites
    writeFileSync(join(env.workspaceDir, 'src', 'race.ts'), 'export const race = "v0";\n');
    const raceReadA = await sessionA.readFile({ path: 'src/race.ts' });
    expect(raceReadA.ok).toBe(true);
    expect((await sessionB.readFile({ path: 'src/race.ts' })).ok).toBe(true);

    const [wfRes, txRes] = await Promise.all([
      sessionA.writeFile({
        path: 'src/race.ts',
        content: 'export const race = "from-writeFile";\n',
        readToken: raceReadA.readToken,
      }),
      executeInteractiveTerminal(
        {
          engine: 'host-shell',
          command: 'sleep 0.02 && printf \'export const race = "from-termux";\\n\' > src/race.ts',
          sessionId: 'sess-b',
        },
        { workspace: sessionB, shellError: sessionB.shellError, sessionCwds: new Map() },
      ),
    ]);
    expect(wfRes.ok !== txRes.ok).toBe(true);
    if (!wfRes.ok) {
      expect(wfRes.error).toContain('STALE_READ_CONFLICT');
    } else {
      expect(txRes.exitCode).toBe(126);
      expect(txRes.stderr).toContain('STALE_READ_CONFLICT');
    }
  });

  it('upgrades POST /v1/arbiter/shell with absolute cwd normalization, Intent-CAS, dirty guard, and directory checks', async () => {
    const env = createTempGitEnv();
    const server = createOsmatServer({
      port: 0,
      workspaceDir: env.workspaceDir,
      dataDir: env.dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    const { url } = await server.start(0, '127.0.0.1');

    const postShell = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${url}/v1/arbiter/shell`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: env.workspaceDir, ...payload }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    try {
      const repoKey = resolveCanonicalRepoIdentity(env.workspaceDir).repoKey;
      server.collab.arbiter.acquireLease({
        runId: 'run-a',
        sessionId: 'sess-a',
        repoKey,
        workspacePath: env.workspaceDir,
        mode: 'scoped_shared',
        implicit: true,
        agentLabel: 'agent-a',
        taskTitle: 'Task A',
        intentSummary: 'Edit shared',
        writeScope: { allowGlobs: ['**'] },
      });
      server.collab.arbiter.acquireLease({
        runId: 'run-b',
        sessionId: 'sess-b',
        repoKey,
        workspacePath: env.workspaceDir,
        mode: 'scoped_shared',
        implicit: true,
        agentLabel: 'agent-b',
        taskTitle: 'Task B',
        intentSummary: 'Edit shared',
        writeScope: { allowGlobs: ['**'] },
      });
      server.collab.arbiter.acquireLease({
        runId: 'run-scoped',
        sessionId: 'sess-scoped',
        repoKey,
        workspacePath: env.workspaceDir,
        mode: 'scoped_shared',
        agentLabel: 'agent-scoped',
        taskTitle: 'Harness only',
        intentSummary: 'Edit harness',
        writeScope: { allowGlobs: ['packages/harness/**'] },
      });

      // Absolute in-scope cwd normalization (workspace root & subdirectory)
      expect(normalizeShellCwd(env.workspaceDir, env.workspaceDir)).toBeUndefined();
      expect(normalizeShellCwd(env.workspaceDir, join(env.workspaceDir, 'packages', 'harness'))).toBe('packages/harness');
      expect(normalizeShellCwd(env.workspaceDir, env.root)).toBe('..');

      const absInScope = await postShell({
        runId: 'run-scoped',
        sessionId: 'sess-scoped',
        cwd: join(env.workspaceDir, 'packages', 'harness'),
        command: 'echo "ok" > index.ts',
      });
      expect(absInScope.status).toBe(200);
      expect(absInScope.body.ok).toBe(true);

      // Absolute out-of-scope cwd rejected with 409 OUT_OF_SCOPE
      const absOutScope = await postShell({
        runId: 'run-scoped',
        sessionId: 'sess-scoped',
        cwd: env.root,
        command: 'echo "bad" > outside.ts',
      });
      expect(absOutScope.status).toBe(409);
      expect(absOutScope.body.code).toBe('OUT_OF_SCOPE');

      // Session A records a change to src/shared.ts; Session B stale write returns 409 STALE_READ_CONFLICT
      const readBRes = await fetch(`${url}/v1/arbiter/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: env.workspaceDir, runId: 'run-b', sessionId: 'sess-b', relPath: 'src/shared.ts' }),
      });
      const readBJson = (await readBRes.json()) as { readHash: string };
      expect(readBRes.status).toBe(200);

      writeFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'export const shared = "from-a-http";\n');
      await fetch(`${url}/v1/arbiter/record`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspacePath: env.workspaceDir,
          authorRunId: 'run-a',
          authorSessionId: 'sess-a',
          relPath: 'src/shared.ts',
          prevHash: readBJson.readHash,
        }),
      });

      const staleHttp = await postShell({
        runId: 'run-b',
        sessionId: 'sess-b',
        cwd: env.workspaceDir,
        expectedReadHash: readBJson.readHash,
        command: 'echo "stale" > src/shared.ts',
      });
      expect(staleHttp.status).toBe(409);
      expect(staleHttp.body.code).toBe('STALE_READ_CONFLICT');

      // Unread Git dirty file returns 409 STALE_READ_CONFLICT
      writeFileSync(join(env.workspaceDir, 'src', 'user-dirty.ts'), 'export const dirty = "uncommitted-user";\n');
      const dirtyHttp = await postShell({
        runId: 'run-b',
        sessionId: 'sess-b',
        cwd: env.workspaceDir,
        command: 'echo "clobber" > src/user-dirty.ts',
      });
      expect(dirtyHttp.status).toBe(409);
      expect(dirtyHttp.body.code).toBe('STALE_READ_CONFLICT');

      // Over-cap directory wipe returns 409 SHELL_DIR_TARGET_TOO_LARGE
      const bulkDir = join(env.workspaceDir, 'bulk');
      mkdirSync(bulkDir, { recursive: true });
      for (let i = 0; i <= MAX_SHELL_DIR_EXPANSION_FILES; i += 1) {
        writeFileSync(join(bulkDir, `f-${i}.txt`), `f-${i}\n`);
      }
      const tooLargeHttp = await postShell({
        runId: 'run-b',
        sessionId: 'sess-b',
        cwd: env.workspaceDir,
        command: 'rm -rf bulk',
      });
      expect(tooLargeHttp.status).toBe(409);
      expect(tooLargeHttp.body.code).toBe('SHELL_DIR_TARGET_TOO_LARGE');

      // Symlink escaping workspace inside directory returns 409 WORKSPACE_BOUNDARY_VIOLATION
      const outsideDir = mkdtempSync(join(tmpdir(), 'osmat-outside-'));
      tempDirs.push(outsideDir);
      writeFileSync(join(outsideDir, 'secret.txt'), 'secret\n');
      const linkDir = join(env.workspaceDir, 'linked');
      mkdirSync(linkDir, { recursive: true });
      symlinkSync(join(outsideDir, 'secret.txt'), join(linkDir, 'escape.txt'));
      const escapeHttp = await postShell({
        runId: 'run-b',
        sessionId: 'sess-b',
        cwd: env.workspaceDir,
        command: 'rm -rf linked',
      });
      expect(escapeHttp.status).toBe(409);
      expect(escapeHttp.body.code).toBe('WORKSPACE_BOUNDARY_VIOLATION');
    } finally {
      await server.shutdown();
    }
  });
});

/**
 * Behavioral regression tests for RepoArbiter & CollabRuntime process liveness pruning,
 * in-process active-run verification, token-guarded lease release, heartbeat renewal,
 * legacy DB migration, and graceful shutdown cleanup (`v276-collab-lease-liveness.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { CollabRuntime } from '../src/routes-collab.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const tempDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(): string {
  const repo = makeTempDir('osmat-liveness-git-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Tanner']);
  git(['config', 'user.email', 'tanner@osmat.local']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
  writeFileSync(join(repo, 'src', 'auth.ts'), 'export const auth = 1;\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'chore: init']);
  return repo;
}

function inspectRawDb(dataDir: string): {
  leases: Array<Record<string, unknown>>;
  locks: Array<Record<string, unknown>>;
  snapshots: Array<Record<string, unknown>>;
} {
  const sqlite = tryLoadNodeSqlite();
  if (!sqlite) throw new Error('node:sqlite unavailable');
  const db = new sqlite.DatabaseSync(join(dataDir, 'osmat-collab.db'));
  try {
    return {
      leases: db.prepare('SELECT * FROM write_leases').all(),
      locks: db.prepare('SELECT * FROM resource_locks').all(),
      snapshots: db.prepare('SELECT * FROM run_read_snapshots').all(),
    };
  } finally {
    db.close();
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown();
  }
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('RepoArbiter & CollabRuntime Lease Liveness and Token-Guarded Release', () => {
  it('prunes dead-PID leases, read snapshots, and resource locks on startup and pruneExpired()', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-liveness-dead-pid-');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);

    // Simulate crashed process (PID 999991) leaving behind lease, read snapshot, and vitest lock
    const crashed = new RepoArbiter(dataDir, { ownerPid: 999991, isPidAlive: () => true });
    const acq = crashed.acquireLease({
      runId: 'run-crashed',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-Crash',
      taskTitle: 'Crashed Work',
      writeScope: { allowGlobs: ['src/**'] },
      ownerInstanceId: crashed.ownerInstanceId,
    });
    expect(acq.ok).toBe(true);
    crashed.recordReadSnapshot({ runId: 'run-crashed', repoKey, workspacePath: repo, relPath: 'src/auth.ts', readHash: 'h1' });
    const lock = crashed.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'run-crashed', holderLabel: 'Agent-Crash' });
    expect(lock.ok).toBe(true);
    crashed.close();

    // Restarted arbiter in another PID sees 999991 is dead -> prunes immediately in constructor
    const deadPids = new Set<number>([999991]);
    const restarted = new RepoArbiter(dataDir, {
      ownerPid: 999992,
      isPidAlive: (pid) => !deadPids.has(pid),
    });
    activeClosables.push(restarted);

    expect(restarted.listActiveLeases(repoKey)).toEqual([]);
    expect(restarted.listResourceLocks(repoKey)).toEqual([]);
    expect(inspectRawDb(dataDir).snapshots).toEqual([]);

    // New scoped_shared run, solo hotspot edit to package.json, and vitest lock acquire cleanly
    const ws = new NodeWorkspaceOperations(repo, { dataDir });
    const restartedCollab = new CollabRuntime({ dataDir, workspace: ws });
    activeClosables.push(restartedCollab);
    const soloPrep = restartedCollab.prepareRunWorkspace({
      runId: 'run-solo-hotspot',
      sessionId: 'sess-solo',
      workspaceRoot: repo,
      baseWorkspace: ws,
      agentLabel: 'osmat',
      taskTitle: 'Solo hotspot edit',
    });
    expect(soloPrep.ok).toBe(true);
    await soloPrep.workspace.readFile({ path: 'package.json' });
    const hotspotEdit = await soloPrep.workspace.editFile({
      path: 'package.json',
      oldText: '"1.0.0"',
      newText: '"1.0.1"',
    });
    expect(hotspotEdit.ok).toBe(true);
    soloPrep.release();

    const fresh = restarted.acquireLease({
      runId: 'run-fresh',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-Fresh',
      taskTitle: 'Fresh Work',
      writeScope: { allowGlobs: ['src/**'] },
    });
    expect(fresh.ok).toBe(true);
    expect(restarted.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'run-fresh' }).ok).toBe(true);

    // Also verify dynamic pruneExpired() when another sibling PID dies later
    const sibling = new RepoArbiter(dataDir, { ownerPid: 999993, isPidAlive: (pid) => !deadPids.has(pid) });
    activeClosables.push(sibling);
    sibling.acquireLease({
      runId: 'run-sib',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-Sib',
      taskTitle: 'Sibling Work',
      writeScope: { allowGlobs: ['docs/**'] },
    });
    sibling.recordReadSnapshot({ runId: 'run-sib', repoKey, workspacePath: repo, relPath: 'docs/a.md', readHash: 'h2' });
    expect(restarted.getLease('run-sib')).not.toBeNull();

    deadPids.add(999993);
    restarted.pruneExpired();
    expect(restarted.getLease('run-sib')).toBeNull();
    expect(restarted.getReadSnapshot('run-sib', repoKey, 'docs/a.md', repo)).toBeNull();
  });

  it('preserves live sibling process leases including EPERM and prunes ESRCH via process.kill(pid, 0)', () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-liveness-eperm-');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);

    const alivePid = 777001;
    const epermPid = 777002;
    const deadPid = 777003;

    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (signal !== 0) return true;
      if (pid === alivePid) return true;
      if (pid === epermPid) {
        const err = Object.assign(new Error('EPERM'), { code: 'EPERM' });
        throw err;
      }
      const err = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      throw err;
    });

    const seed = new RepoArbiter(dataDir, { ownerPid: alivePid });
    seed.acquireLease({ runId: 'run-alive', repoKey, workspacePath: repo, mode: 'scoped_shared', agentLabel: 'ACP-1', taskTitle: 'Live', writeScope: { allowGlobs: ['src/**'] }, ownerPid: alivePid });
    seed.acquireLease({ runId: 'run-eperm', repoKey, workspacePath: repo, mode: 'scoped_shared', agentLabel: 'ACP-2', taskTitle: 'EPERM', writeScope: { allowGlobs: ['docs/**'] }, ownerPid: epermPid });
    seed.acquireLease({ runId: 'run-dead', repoKey, workspacePath: repo, mode: 'scoped_shared', agentLabel: 'Dead', taskTitle: 'Dead', writeScope: { allowGlobs: ['tests/**'] }, ownerPid: deadPid });
    seed.acquireResourceLock({ repoKey, resourceName: 'acp-lock', holderRunId: 'run-eperm', ownerPid: epermPid });
    seed.acquireResourceLock({ repoKey, resourceName: 'dead-lock', holderRunId: 'run-dead', ownerPid: deadPid });
    seed.close();

    // New hub instance with defaultIsPidAlive
    const hub = new RepoArbiter(dataDir, { ownerPid: 777999 });
    activeClosables.push(hub);

    expect(hub.getLease('run-alive')).not.toBeNull();
    expect(hub.getLease('run-eperm')).not.toBeNull();
    expect(hub.getLease('run-dead')).toBeNull();
    expect(hub.listResourceLocks(repoKey).map((l) => l.resourceName)).toEqual(['acp-lock']);
    expect(killSpy).toHaveBeenCalledWith(epermPid, 0);
    expect(killSpy).toHaveBeenCalledWith(deadPid, 0);
  });

  it('prunes dead in-process runs via isRunActive while preserving external HTTP CLI leases', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-liveness-inproc-');
    const server = createOsmatServer({ dataDir, workspaceDir: repo, port: 0, host: '127.0.0.1' });
    activeServers.push(server);
    const { port } = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const { repoKey } = resolveCanonicalRepoIdentity(repo);

    // 1. External CLI acquires lease and resource lock over HTTP (owner_instance_id = NULL)
    const extLeaseRes = await fetch(`${baseUrl}/v1/collab/leases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'ext-cli-run',
        workspacePath: repo,
        mode: 'scoped_shared',
        agentLabel: 'Codex-CLI',
        taskTitle: 'External CLI Task',
        writeScope: { allowGlobs: ['docs/**'] },
      }),
    });
    expect(extLeaseRes.status).toBe(200);

    const extLockRes = await fetch(`${baseUrl}/v1/collab/resources/acquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspacePath: repo,
        resourceName: 'build-cache',
        holderRunId: 'ext-cli-run',
        holderLabel: 'Codex-CLI',
      }),
    });
    expect(extLockRes.status).toBe(200);

    // 2. In-process run registered in ProductStore, then finishes/aborts without calling release()
    const ctrl = server.productStore.registerRun('inproc-run', 'sess-inproc');
    const prep = server.collab.prepareRunWorkspace({
      runId: ctrl.runId,
      sessionId: 'sess-inproc',
      workspaceRoot: repo,
      baseWorkspace: server.workspace,
      agentLabel: 'osmat',
      taskTitle: 'In-process run',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['src/**'] },
    });
    expect(prep.ok).toBe(true);
    expect(server.collab.arbiter.getLease('inproc-run')).not.toBeNull();
    expect(server.collab.arbiter.getLease('ext-cli-run')).not.toBeNull();

    // Mark in-process run finished without invoking prep.release()
    server.productStore.finishRun(ctrl.runId, ctrl);
    server.collab.arbiter.pruneExpired();

    // Dead in-process run is pruned, while external CLI lease & resource lock remain intact
    expect(server.collab.arbiter.getLease('inproc-run')).toBeNull();
    expect(server.collab.arbiter.getLease('ext-cli-run')).not.toBeNull();
    expect(server.collab.arbiter.listResourceLocks(repoKey).map((l) => l.resourceName)).toEqual(['build-cache']);
  });

  it('guards releaseLease with fresh leaseId so a superseded run cannot delete its replacement lease or resources', () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-liveness-supersede-');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const ws = new NodeWorkspaceOperations(repo, { dataDir });
    const collab = new CollabRuntime({ dataDir, workspace: ws });
    activeClosables.push(collab);

    const first = collab.prepareRunWorkspace({
      runId: 'shared-run-id',
      sessionId: 'sess-1',
      workspaceRoot: repo,
      baseWorkspace: ws,
      agentLabel: 'Agent-Old',
      taskTitle: 'Old Run',
    });
    expect(first.ok).toBe(true);
    const firstLease = collab.arbiter.getLease('shared-run-id')!;

    // Replacement run supersedes with the same runId -> receives a fresh leaseId
    const second = collab.prepareRunWorkspace({
      runId: 'shared-run-id',
      sessionId: 'sess-1',
      workspaceRoot: repo,
      baseWorkspace: ws,
      agentLabel: 'Agent-Replacement',
      taskTitle: 'Replacement Run',
    });
    expect(second.ok).toBe(true);
    const secondLease = collab.arbiter.getLease('shared-run-id')!;
    expect(secondLease.leaseId).not.toBe(firstLease.leaseId);

    collab.arbiter.recordReadSnapshot({ runId: 'shared-run-id', repoKey, workspacePath: repo, relPath: 'src/auth.ts', readHash: 'new-hash' });
    collab.arbiter.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'shared-run-id', holderLabel: 'Agent-Replacement' });

    // Delayed finally from superseded run executes -> MUST NOT delete replacement lease, snapshot, or resource lock
    first.release();
    expect(collab.arbiter.getLease('shared-run-id')?.leaseId).toBe(secondLease.leaseId);
    expect(collab.arbiter.getReadSnapshot('shared-run-id', repoKey, 'src/auth.ts', repo)).toBe('new-hash');
    expect(collab.arbiter.listResourceLocks(repoKey).map((l) => l.resourceName)).toEqual(['vitest']);

    // Direct mismatched releaseLease returns false
    expect(collab.arbiter.releaseLease('shared-run-id', firstLease.leaseId)).toBe(false);

    // Replacement release succeeds and cleans up snapshots and resource locks
    second.release();
    expect(collab.arbiter.getLease('shared-run-id')).toBeNull();
    expect(collab.arbiter.getReadSnapshot('shared-run-id', repoKey, 'src/auth.ts', repo)).toBeNull();
    expect(collab.arbiter.listResourceLocks(repoKey)).toEqual([]);
  });

  it('migrates legacy osmat-collab.db without liveness columns and keeps NULL owner_pid rows governed by TTL', () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-liveness-legacy-');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite unavailable');

    const legacyDb = new sqlite.DatabaseSync(join(dataDir, 'osmat-collab.db'));
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const nowIso = new Date().toISOString();
    legacyDb.exec(`
      CREATE TABLE write_leases (
        run_id TEXT PRIMARY KEY,
        lease_id TEXT NOT NULL,
        session_id TEXT,
        repo_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        slot_id TEXT,
        mode TEXT NOT NULL,
        agent_label TEXT NOT NULL,
        task_title TEXT NOT NULL,
        intent_summary TEXT NOT NULL,
        write_scope_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE resource_locks (
        lock_key TEXT PRIMARY KEY,
        repo_key TEXT NOT NULL,
        resource_name TEXT NOT NULL,
        holder_run_id TEXT NOT NULL,
        holder_label TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);
    legacyDb.prepare(`
      INSERT INTO write_leases VALUES (?, ?, NULL, ?, ?, NULL, 'scoped_shared', 'Legacy', 'Old', 'Old', '{"allowGlobs":["src/**"]}', ?, ?, ?)
    `).run('legacy-run', 'lease_legacy', repoKey, repo, nowIso, nowIso, futureIso);
    legacyDb.prepare(`
      INSERT INTO resource_locks VALUES (?, ?, 'vitest', 'legacy-run', 'Legacy', ?, ?)
    `).run(`${repoKey}::vitest`, repoKey, nowIso, futureIso);
    legacyDb.close();

    // Open with new RepoArbiter -> migrates columns, preserves NULL owner_pid rows before TTL
    const arbiter = new RepoArbiter(dataDir, { isRunActive: () => false });
    activeClosables.push(arbiter);
    expect(arbiter.getLease('legacy-run')).not.toBeNull();
    expect(arbiter.listResourceLocks(repoKey)).toHaveLength(1);

    // Once TTL passes, pruneExpired removes them
    arbiter.pruneExpired(new Date(Date.now() + 120_000).toISOString());
    expect(arbiter.getLease('legacy-run')).toBeNull();
    expect(arbiter.listResourceLocks(repoKey)).toEqual([]);
  });

  it('supports renewLease and renewResourceLock heartbeats and uses 3-minute default resource lock TTL with caller override', () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-liveness-renew-');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);

    const acq = arbiter.acquireLease({
      runId: 'run-hb',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-HB',
      taskTitle: 'Heartbeat',
      ttlMs: 30_000,
    });
    expect(acq.ok && acq.lease).toBeTruthy();

    // Wrong leaseId fails to renew
    expect(arbiter.renewLease('run-hb', 'lease_wrong', 120_000)).toBeNull();

    // Matching leaseId extends expiresAt and updates heartbeat_at
    const renewedLease = arbiter.renewLease('run-hb', acq.lease!.leaseId, 120_000);
    expect(renewedLease).not.toBeNull();
    expect(Date.parse(renewedLease!.expiresAt)).toBeGreaterThan(Date.parse(acq.lease!.expiresAt));

    // Default resource lock TTL is ~3 minutes (180_000ms)
    const defaultLock = arbiter.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'run-hb' });
    expect(defaultLock.ok && defaultLock.lock).toBeTruthy();
    const defaultDurationMs = Date.parse(defaultLock.lock!.expiresAt) - Date.parse(defaultLock.lock!.acquiredAt);
    expect(defaultDurationMs).toBe(3 * 60 * 1000);

    // Explicit ttlMs override is respected
    const customLock = arbiter.acquireResourceLock({ repoKey, resourceName: 'cargo', holderRunId: 'run-hb', ttlMs: 15_000 });
    expect(customLock.ok && customLock.lock).toBeTruthy();
    const customDurationMs = Date.parse(customLock.lock!.expiresAt) - Date.parse(customLock.lock!.acquiredAt);
    expect(customDurationMs).toBe(15_000);

    // Wrong holderRunId fails to renew resource lock; matching holder succeeds
    expect(arbiter.renewResourceLock({ repoKey, resourceName: 'cargo', holderRunId: 'other-run', ttlMs: 90_000 })).toBeNull();
    const renewedLock = arbiter.renewResourceLock({ repoKey, resourceName: 'cargo', holderRunId: 'run-hb', ttlMs: 90_000 });
    expect(renewedLock).not.toBeNull();
    expect(Date.parse(renewedLock!.expiresAt)).toBeGreaterThan(Date.parse(customLock.lock!.expiresAt));

    const raw = inspectRawDb(dataDir);
    expect(typeof raw.leases[0]?.heartbeat_at).toBe('string');
    expect(typeof raw.locks[0]?.heartbeat_at).toBe('string');
  });

  it('releases instance-owned leases, snapshots, and resource locks on CollabRuntime.close() without touching sibling processes', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-liveness-close-');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const ws = new NodeWorkspaceOperations(repo, { dataDir });

    const hub = new CollabRuntime({ dataDir, workspace: ws });
    const acpSibling = new RepoArbiter(dataDir, { ownerPid: 888001, isPidAlive: () => true });
    activeClosables.push(acpSibling);

    // Hub owns a run lease + snapshot + resource lock
    const prep = hub.prepareRunWorkspace({
      runId: 'hub-run-1',
      sessionId: 'sess-hub',
      workspaceRoot: repo,
      baseWorkspace: ws,
      agentLabel: 'osmat',
      taskTitle: 'Hub Run',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['src/**'] },
    });
    expect(prep.ok).toBe(true);
    hub.arbiter.recordReadSnapshot({ runId: 'hub-run-1', repoKey, workspacePath: repo, relPath: 'src/auth.ts', readHash: 'h-hub' });
    hub.arbiter.acquireResourceLock({ repoKey, resourceName: 'vitest', holderRunId: 'hub-run-1', holderLabel: 'osmat' });

    // Sibling ACP process owns its own lease + resource lock
    acpSibling.acquireLease({
      runId: 'acp-run-1',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'ACP',
      taskTitle: 'ACP Run',
      writeScope: { allowGlobs: ['docs/**'] },
      ownerInstanceId: acpSibling.ownerInstanceId,
    });
    acpSibling.acquireResourceLock({
      repoKey,
      resourceName: 'acp-build',
      holderRunId: 'acp-run-1',
      holderLabel: 'ACP',
      ownerInstanceId: acpSibling.ownerInstanceId,
    });

    // Graceful hub shutdown releases hub-owned rows only
    hub.close();

    expect(acpSibling.getLease('hub-run-1')).toBeNull();
    expect(acpSibling.getReadSnapshot('hub-run-1', repoKey, 'src/auth.ts', repo)).toBeNull();
    expect(acpSibling.getLease('acp-run-1')).not.toBeNull();
    expect(acpSibling.listResourceLocks(repoKey).map((l) => l.resourceName)).toEqual(['acp-build']);

    // Next hub startup can immediately edit package.json in solo mode if no sibling holds a lease, or acquire src/**
    const hub2 = new CollabRuntime({ dataDir, workspace: ws });
    activeClosables.push(hub2);
    const nextPrep = hub2.prepareRunWorkspace({
      runId: 'hub-run-2',
      sessionId: 'sess-hub-2',
      workspaceRoot: repo,
      baseWorkspace: ws,
      agentLabel: 'osmat',
      taskTitle: 'Post-restart Run',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['src/**'] },
    });
    expect(nextPrep.ok).toBe(true);
    nextPrep.release();
  });
});

/**
 * Regression tests for RepoArbiter monotonic liveness-prune cooldown throttling,
 * read-only `expires_at > ?` SQL filtering, CollabRuntime.getOverview single-prune behavior,
 * conflict-triggered dead-PID reclamation, and batched single-transaction cleanup
 * (`repo-arbiter-liveness-throttle.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tryLoadNodeSqlite, type SqliteDatabaseLike } from '../src/product-sqlite-schema.js';
import { pruneCollabLiveness, runInImmediateTransaction } from '../src/repo-arbiter-schema.js';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { CollabRuntime } from '../src/routes-collab.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openRawDb(dataDir: string): SqliteDatabaseLike {
  const sqlite = tryLoadNodeSqlite();
  if (!sqlite) throw new Error('node:sqlite unavailable');
  const db = new sqlite.DatabaseSync(join(dataDir, 'osmat-collab.db'));
  activeClosables.push(db);
  return db;
}

function explainDetails(db: SqliteDatabaseLike, sql: string, ...params: unknown[]): string[] {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => String(row.detail ?? ''));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('RepoArbiter liveness-prune throttling, read-only TTL filtering, and batched cleanup', () => {
  it('throttles automatic liveness pruning behind the 2,000ms monotonic cooldown across hot gates', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));

    const dataDir = makeTempDir('osmat-throttle-cooldown-');
    const workspace = makeTempDir('osmat-throttle-ws-');
    const { repoKey } = resolveCanonicalRepoIdentity(workspace);
    const deadPids = new Set<number>();
    const isPidAlive = vi.fn((pid: number) => !deadPids.has(pid));

    const arbiter = new RepoArbiter(dataDir, {
      ownerPid: 40001,
      isPidAlive,
    });
    activeClosables.push(arbiter);

    expect(
      arbiter.acquireLease({
        runId: 'run-foreign',
        repoKey,
        workspacePath: workspace,
        mode: 'scoped_shared',
        agentLabel: 'Foreign',
        taskTitle: 'Foreign Task',
        writeScope: { allowGlobs: ['src/**'] },
        ownerPid: 40002,
        ttlMs: 60_000,
      }).ok,
    ).toBe(true);
    expect(
      arbiter.acquireResourceLock({
        repoKey,
        resourceName: 'vitest',
        holderRunId: 'run-foreign',
        holderLabel: 'Foreign',
        ownerPid: 40002,
        ttlMs: 60_000,
      }).ok,
    ).toBe(true);

    // First gate after cooldown window is elapsed runs one prune; reset spy right after
    arbiter.pruneExpired();
    isPidAlive.mockClear();

    // Mark foreign PID dead while inside the 2,000ms cooldown
    deadPids.add(40002);
    vi.advanceTimersByTime(1_500);

    expect(arbiter.getLease('run-foreign')).not.toBeNull();
    expect(arbiter.listActiveLeases(repoKey)).toHaveLength(1);
    expect(arbiter.listResourceLocks(repoKey)).toHaveLength(1);
    expect(
      arbiter.checkWriteAllowed({
        runId: 'run-foreign',
        repoKey,
        workspacePath: workspace,
        relPath: 'src/index.ts',
      }).allowed,
    ).toBe(true);
    expect(
      arbiter.checkShellCommand({
        runId: 'run-foreign',
        repoKey,
        command: 'echo hi',
        workspacePath: workspace,
      }).allowed,
    ).toBe(true);
    expect(isPidAlive).not.toHaveBeenCalled();

    // Once monotonic cooldown reaches 2,000ms, the next gate prunes the dead foreign PID
    vi.advanceTimersByTime(500);
    expect(arbiter.listActiveLeases(repoKey)).toEqual([]);
    expect(arbiter.listResourceLocks(repoKey)).toEqual([]);
    expect(isPidAlive).toHaveBeenCalledWith(40002);
  });

  it('keeps explicit pruneExpired(nowIso?) unthrottled and honors custom pruneCooldownMs', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));

    const dataDir = makeTempDir('osmat-throttle-explicit-');
    const workspace = makeTempDir('osmat-throttle-explicit-ws-');
    const { repoKey } = resolveCanonicalRepoIdentity(workspace);
    let foreignAlive = true;
    const isPidAlive = vi.fn(() => foreignAlive);

    const arbiter = new RepoArbiter(dataDir, {
      ownerPid: 41001,
      isPidAlive,
      pruneCooldownMs: 5_000,
    });
    activeClosables.push(arbiter);

    expect(
      arbiter.acquireLease({
        runId: 'run-custom',
        repoKey,
        workspacePath: workspace,
        mode: 'scoped_shared',
        agentLabel: 'Custom',
        taskTitle: 'Custom',
        writeScope: { allowGlobs: ['src/**'] },
        ownerPid: 41002,
        ttlMs: 60_000,
      }).ok,
    ).toBe(true);

    arbiter.pruneExpired();
    isPidAlive.mockClear();

    // Still throttled at 4,000ms under custom 5,000ms cooldown
    foreignAlive = false;
    vi.advanceTimersByTime(4_000);
    expect(arbiter.getLease('run-custom')).not.toBeNull();
    expect(isPidAlive).not.toHaveBeenCalled();

    // Explicit pruneExpired() runs immediately without waiting for the remaining 1,000ms
    arbiter.pruneExpired();
    expect(isPidAlive).toHaveBeenCalledTimes(1);
    expect(arbiter.getLease('run-custom')).toBeNull();
  });

  it('triggers at most one liveness prune per cooldown window in CollabRuntime.getOverview', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));

    const dataDir = makeTempDir('osmat-throttle-overview-data-');
    const workspace = makeTempDir('osmat-throttle-overview-ws-');
    const { repoKey } = resolveCanonicalRepoIdentity(workspace);
    const ws = new NodeWorkspaceOperations(workspace, { dataDir });
    const collab = new CollabRuntime({ dataDir, workspace: ws });
    activeClosables.push(collab);

    const isPidAlive = vi.fn(() => true);
    const seed = new RepoArbiter(dataDir, { ownerPid: 42002, isPidAlive: () => true });
    seed.acquireLease({
      runId: 'run-ov-1',
      repoKey,
      workspacePath: workspace,
      mode: 'scoped_shared',
      agentLabel: 'Agent-OV',
      taskTitle: 'Overview',
      writeScope: { allowGlobs: ['src/**'] },
      ownerPid: 42002,
      ttlMs: 60_000,
    });
    seed.acquireResourceLock({
      repoKey,
      resourceName: 'build',
      holderRunId: 'run-ov-1',
      ownerPid: 42002,
      ttlMs: 60_000,
    });
    seed.close();

    // Replace arbiter with an instrumented instance sharing the same DB
    collab.arbiter.close();
    const instrumented = new RepoArbiter(dataDir, { ownerPid: 42001, isPidAlive });
    activeClosables.push(instrumented);
    (collab as unknown as { arbiter: RepoArbiter }).arbiter = instrumented;
    (collab.slots as unknown as { arbiter: RepoArbiter }).arbiter = instrumented;
    isPidAlive.mockClear();

    // First getOverview calls scanOverlapRadar -> listActiveLeases, listActiveLeases, listResourceLocks:
    // only the first call should execute pruneCollabLiveness (1 PID check, not 3).
    const first = await collab.getOverview(workspace);
    expect(first.ok).toBe(true);
    expect(first.overview?.leases).toHaveLength(1);
    expect(first.overview?.resourceLocks).toHaveLength(1);
    expect(isPidAlive).toHaveBeenCalledTimes(1);

    // Second getOverview inside the cooldown window performs zero additional liveness prunes
    vi.advanceTimersByTime(1_000);
    const second = await collab.getOverview(workspace);
    expect(second.ok).toBe(true);
    expect(isPidAlive).toHaveBeenCalledTimes(1);
  });

  it('filters expired rows in read and renew SQL queries during cooldown without writing to SQLite', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-29T00:00:00.000Z');
    vi.setSystemTime(baseMs);

    const dataDir = makeTempDir('osmat-throttle-ttl-');
    const workspace = makeTempDir('osmat-throttle-ttl-ws-');
    const { repoKey } = resolveCanonicalRepoIdentity(workspace);
    const isPidAlive = vi.fn(() => true);

    const arbiter = new RepoArbiter(dataDir, {
      ownerPid: 43001,
      isPidAlive,
      pruneCooldownMs: 60_000,
    });
    activeClosables.push(arbiter);

    const acq = arbiter.acquireLease({
      runId: 'run-expiring',
      repoKey,
      workspacePath: workspace,
      mode: 'scoped_shared',
      agentLabel: 'Expiring',
      taskTitle: 'Expiring',
      writeScope: { allowGlobs: ['src/**'] },
      ownerPid: 43002,
      ttlMs: 10_000,
    });
    expect(acq.ok && acq.lease).toBeTruthy();
    expect(
      arbiter.acquireResourceLock({
        repoKey,
        resourceName: 'lint',
        holderRunId: 'run-expiring',
        ownerPid: 43002,
        ttlMs: 10_000,
      }).ok,
    ).toBe(true);

    // Prime cooldown then jump wall clock past expires_at while staying inside the 60s monotonic cooldown
    arbiter.pruneExpired();
    isPidAlive.mockClear();
    vi.setSystemTime(baseMs + 20_000);

    // All read and renew paths ignore expired rows without invoking pruneCollabLiveness
    expect(arbiter.getLease('run-expiring')).toBeNull();
    expect(arbiter.listActiveLeases(repoKey)).toEqual([]);
    expect(arbiter.listResourceLocks(repoKey)).toEqual([]);
    expect(arbiter.renewLease('run-expiring', acq.lease!.leaseId, 30_000)).toBeNull();
    expect(arbiter.renewResourceLock({ repoKey, resourceName: 'lint', holderRunId: 'run-expiring', ttlMs: 30_000 })).toBeNull();
    expect(
      arbiter.checkWriteAllowed({
        runId: 'run-other',
        repoKey,
        workspacePath: workspace,
        relPath: 'src/app.ts',
      }).allowed,
    ).toBe(true);
    expect(
      arbiter.checkShellCommand({
        runId: 'run-expiring',
        repoKey,
        command: 'git reset --hard',
        workspacePath: workspace,
      }).allowed,
    ).toBe(true);
    expect(isPidAlive).not.toHaveBeenCalled();

    // Verify the expired rows are still physically present until a prune runs, and indexes back the filtered queries
    const db = openRawDb(dataDir);
    expect(Number(db.prepare('SELECT COUNT(*) AS cnt FROM write_leases').get()?.cnt ?? 0)).toBe(1);
    expect(Number(db.prepare('SELECT COUNT(*) AS cnt FROM resource_locks').get()?.cnt ?? 0)).toBe(1);

    const nowIso = new Date(baseMs + 20_000).toISOString();
    expect(
      explainDetails(db, 'SELECT * FROM write_leases WHERE repo_key = ? AND expires_at > ? ORDER BY created_at DESC', repoKey, nowIso)
        .some((d) => d.includes('idx_write_leases_repo')),
    ).toBe(true);
    expect(
      explainDetails(db, 'SELECT * FROM write_leases WHERE expires_at > ? ORDER BY created_at DESC', nowIso)
        .some((d) => d.includes('idx_write_leases_expires')),
    ).toBe(true);
    expect(
      explainDetails(db, 'SELECT * FROM resource_locks WHERE repo_key = ? AND expires_at > ? ORDER BY acquired_at DESC', repoKey, nowIso)
        .some((d) => d.includes('idx_resource_locks_repo')),
    ).toBe(true);
  });

  it('forces liveness pruning on acquireLease and acquireResourceLock conflicts during cooldown and rolls back cleanly on error', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));

    const dataDir = makeTempDir('osmat-throttle-conflict-');
    const workspace = makeTempDir('osmat-throttle-conflict-ws-');
    const { repoKey } = resolveCanonicalRepoIdentity(workspace);
    const deadPids = new Set<number>();
    let throwForPid: number | null = null;
    const isPidAlive = vi.fn((pid: number) => {
      if (throwForPid === pid) throw new Error('conflict liveness probe failed');
      return !deadPids.has(pid);
    });

    const arbiter = new RepoArbiter(dataDir, {
      ownerPid: 44001,
      isPidAlive,
      pruneCooldownMs: 60_000,
    });
    activeClosables.push(arbiter);

    // Seed foreign-PID lease and lock
    expect(
      arbiter.acquireLease({
        runId: 'run-holder',
        repoKey,
        workspacePath: workspace,
        mode: 'scoped_shared',
        agentLabel: 'Holder',
        taskTitle: 'Holder',
        writeScope: { allowGlobs: ['src/**'] },
        ownerPid: 44002,
      }).ok,
    ).toBe(true);
    expect(
      arbiter.acquireResourceLock({
        repoKey,
        resourceName: 'cargo',
        holderRunId: 'run-holder',
        holderLabel: 'Holder',
        ownerPid: 44002,
      }).ok,
    ).toBe(true);

    // Prime cooldown so automatic prunes are skipped
    arbiter.pruneExpired();
    isPidAlive.mockClear();

    // 1. Live holder conflict triggers one forced prune and still rejects with conflict
    const liveLeaseConflict = arbiter.acquireLease({
      runId: 'run-challenger',
      repoKey,
      workspacePath: workspace,
      mode: 'scoped_shared',
      agentLabel: 'Challenger',
      taskTitle: 'Challenger',
      writeScope: { allowGlobs: ['src/index.ts'] },
    });
    expect(liveLeaseConflict.ok).toBe(false);
    expect(liveLeaseConflict.code).toBe('LEASE_SCOPE_OVERLAP');
    expect(isPidAlive).toHaveBeenCalledWith(44002);

    isPidAlive.mockClear();
    const liveLockConflict = arbiter.acquireResourceLock({
      repoKey,
      resourceName: 'cargo',
      holderRunId: 'run-challenger',
    });
    expect(liveLockConflict.ok).toBe(false);
    expect(liveLockConflict.code).toBe('RESOURCE_LOCKED');
    expect(isPidAlive).toHaveBeenCalledWith(44002);

    // 2. If forced conflict prune throws inside BEGIN IMMEDIATE, rollback preserves DB and does not advance cooldown
    isPidAlive.mockClear();
    throwForPid = 44002;
    expect(() =>
      arbiter.acquireLease({
        runId: 'run-challenger',
        repoKey,
        workspacePath: workspace,
        mode: 'scoped_shared',
        agentLabel: 'Challenger',
        taskTitle: 'Challenger',
        writeScope: { allowGlobs: ['src/index.ts'] },
      }),
    ).toThrow('conflict liveness probe failed');
    throwForPid = null;

    // 3. Holder crashes while still inside cooldown -> conflict forces prune and immediately reclaims both lease & lock
    deadPids.add(44002);
    isPidAlive.mockClear();
    const reclaimedLease = arbiter.acquireLease({
      runId: 'run-challenger',
      repoKey,
      workspacePath: workspace,
      mode: 'scoped_shared',
      agentLabel: 'Challenger',
      taskTitle: 'Challenger',
      writeScope: { allowGlobs: ['src/index.ts'] },
    });
    expect(reclaimedLease.ok).toBe(true);
    expect(reclaimedLease.lease?.runId).toBe('run-challenger');
    expect(isPidAlive).toHaveBeenCalledWith(44002);

    // Re-seed another dead lock holder and verify conflict-triggered reclamation on acquireResourceLock
    expect(
      arbiter.acquireResourceLock({
        repoKey,
        resourceName: 'deploy',
        holderRunId: 'run-dead-lock',
        holderLabel: 'Dead-Lock',
        ownerPid: 44003,
      }).ok,
    ).toBe(true);
    arbiter.pruneExpired();
    deadPids.add(44003);
    isPidAlive.mockClear();

    const reclaimedLock = arbiter.acquireResourceLock({
      repoKey,
      resourceName: 'deploy',
      holderRunId: 'run-challenger',
      holderLabel: 'Challenger',
    });
    expect(reclaimedLock.ok).toBe(true);
    expect(reclaimedLock.lock?.holderRunId).toBe('run-challenger');
    expect(isPidAlive).toHaveBeenCalledWith(44003);
  });

  it('batches multi-row dead-owner cleanup in one transaction and respects inTransaction flag', () => {
    const dataDir = makeTempDir('osmat-throttle-batch-');
    const workspace = makeTempDir('osmat-throttle-batch-ws-');
    const { repoKey } = resolveCanonicalRepoIdentity(workspace);
    const deadPids = new Set<number>();

    const arbiter = new RepoArbiter(dataDir, {
      ownerPid: 45001,
      isPidAlive: (pid) => !deadPids.has(pid),
    });
    activeClosables.push(arbiter);

    // Seed 25 dead-to-be foreign rows + 1 live foreign row
    for (let i = 0; i < 25; i += 1) {
      const pid = 45100 + i;
      expect(
        arbiter.acquireLease({
          runId: `dead-run-${i}`,
          repoKey,
          workspacePath: workspace,
          mode: 'scoped_shared',
          agentLabel: `Dead-${i}`,
          taskTitle: `Dead-${i}`,
          writeScope: { allowGlobs: [`src/d-${i}/**`] },
          ownerPid: pid,
        }).ok,
      ).toBe(true);
      arbiter.recordReadSnapshot({
        runId: `dead-run-${i}`,
        repoKey,
        workspacePath: workspace,
        relPath: `src/d-${i}/file.ts`,
        readHash: 'h1',
      });
      expect(
        arbiter.acquireResourceLock({
          repoKey,
          resourceName: `dead-lock-${i}`,
          holderRunId: `dead-run-${i}`,
          ownerPid: pid,
        }).ok,
      ).toBe(true);
      deadPids.add(pid);
    }

    expect(
      arbiter.acquireLease({
        runId: 'live-run',
        repoKey,
        workspacePath: workspace,
        mode: 'scoped_shared',
        agentLabel: 'Live',
        taskTitle: 'Live',
        writeScope: { allowGlobs: ['src/live/**'] },
        ownerPid: 45999,
      }).ok,
    ).toBe(true);

    // Standalone batched prune deletes all 25 dead leases, snapshots, and locks while keeping live-run
    arbiter.pruneExpired();
    expect(arbiter.listActiveLeases(repoKey).map((l) => l.runId)).toEqual(['live-run']);
    expect(arbiter.listResourceLocks(repoKey)).toEqual([]);

    const db = openRawDb(dataDir);
    expect(Number(db.prepare('SELECT COUNT(*) AS cnt FROM run_read_snapshots').get()?.cnt ?? 0)).toBe(0);

    // Calling pruneCollabLiveness with inTransaction: true inside BEGIN IMMEDIATE does not nest transactions
    deadPids.add(45999);
    runInImmediateTransaction(db, () => {
      pruneCollabLiveness(db, {
        nowIso: new Date().toISOString(),
        ownerPid: 45001,
        ownerInstanceId: arbiter.ownerInstanceId,
        isPidAlive: (pid) => !deadPids.has(pid),
        inTransaction: true,
      });
    });
    expect(Number(db.prepare('SELECT COUNT(*) AS cnt FROM write_leases').get()?.cnt ?? 0)).toBe(0);
  });
});

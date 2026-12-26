/**
 * Regression tests for RepoArbiter SQLite indexes, prepared-statement caching,
 * single-prune-per-edit deduplication, indexed MAX_LEDGER_PER_REPO trimming,
 * and idempotent legacy database index upgrades (`repo-arbiter-sqlite-perf.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tryLoadNodeSqlite, type SqliteDatabaseLike, type SqliteStatementLike } from '../src/product-sqlite-schema.js';
import { prepareCachedStatement } from '../src/repo-arbiter-schema.js';
import { ArbiterWorkspaceOps, RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openRawCollabDb(dataDir: string): SqliteDatabaseLike {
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

describe('RepoArbiter SQLite indexes, statement cache, and prune deduplication', () => {
  it('uses dedicated SQLite indexes in EXPLAIN QUERY PLAN for liveness pruning and ledger trimming', () => {
    const dataDir = makeTempDir('osmat-arbiter-explain-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);

    const db = openRawCollabDb(dataDir);
    const nowIso = '2026-12-26T00:00:00.000Z';

    const leaseDeletePlan = explainDetails(db, 'DELETE FROM write_leases WHERE expires_at <= ?', nowIso);
    expect(leaseDeletePlan.some((d) => d.includes('idx_write_leases_expires'))).toBe(true);
    expect(leaseDeletePlan.some((d) => /\bSCAN write_leases\b/.test(d))).toBe(false);

    const lockDeletePlan = explainDetails(db, 'DELETE FROM resource_locks WHERE expires_at <= ?', nowIso);
    expect(lockDeletePlan.some((d) => d.includes('idx_resource_locks_expires'))).toBe(true);
    expect(lockDeletePlan.some((d) => /\bSCAN resource_locks\b/.test(d))).toBe(false);

    const snapshotDeletePlan = explainDetails(
      db,
      'DELETE FROM run_read_snapshots WHERE run_id IN (SELECT run_id FROM write_leases WHERE expires_at <= ?)',
      nowIso,
    );
    expect(snapshotDeletePlan.some((d) => d.includes('idx_write_leases_expires'))).toBe(true);

    const cutoffPlan = explainDetails(
      db,
      'SELECT created_at, rowid FROM file_change_ledger WHERE repo_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1 OFFSET ?',
      'repo-demo',
      1000,
    );
    expect(cutoffPlan.some((d) => d.includes('COVERING INDEX idx_change_ledger_repo_created'))).toBe(true);

    const trimDeletePlan = explainDetails(
      db,
      'DELETE FROM file_change_ledger WHERE repo_key = ? AND created_at <= ? AND (created_at < ? OR rowid <= ?)',
      'repo-demo',
      nowIso,
      nowIso,
      5,
    );
    expect(trimDeletePlan.some((d) => d.includes('idx_change_ledger_repo_created'))).toBe(true);

    const recentPlan = explainDetails(
      db,
      'SELECT * FROM file_change_ledger WHERE repo_key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      'repo-demo',
      30,
    );
    expect(recentPlan.some((d) => d.includes('idx_change_ledger_repo_created'))).toBe(true);
  });

  it('caches prepared statements per database instance via WeakMap', () => {
    const makeFakeDb = () => {
      const prepare = vi.fn((_sql: string): SqliteStatementLike => ({
        run: () => ({ changes: 0 }),
        get: () => undefined,
        all: () => [],
      }));
      const db: SqliteDatabaseLike = { exec: () => {}, prepare, close: () => {} };
      return { db, prepare };
    };

    const first = makeFakeDb();
    const second = makeFakeDb();

    const s1 = prepareCachedStatement(first.db, 'SELECT 1');
    const s2 = prepareCachedStatement(first.db, 'SELECT 1');
    const s3 = prepareCachedStatement(first.db, 'SELECT 2');
    const s4 = prepareCachedStatement(second.db, 'SELECT 1');

    expect(s1).toBe(s2);
    expect(s1).not.toBe(s3);
    expect(s1).not.toBe(s4);
    expect(first.prepare).toHaveBeenCalledTimes(2);
    expect(second.prepare).toHaveBeenCalledTimes(1);
  });

  it('runs pruneExpired once per guarded edit cycle while keeping explicit pruneExpired unthrottled', async () => {
    const workspaceDir = makeTempDir('osmat-arbiter-ws-');
    const dataDir = makeTempDir('osmat-arbiter-data-');
    writeFileSync(join(workspaceDir, 'notes.txt'), 'alpha\nbeta\n', 'utf8');

    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(workspaceDir);

    const acq = arbiter.acquireLease({
      runId: 'run-edit-1',
      sessionId: 'sess-edit-1',
      repoKey,
      workspacePath: workspaceDir,
      mode: 'scoped_shared',
      agentLabel: 'Agent-Edit',
      taskTitle: 'Single prune check',
      writeScope: { allowGlobs: ['**'] },
      ttlMs: 60_000,
    });
    expect(acq.ok).toBe(true);
    expect(
      arbiter.acquireResourceLock({
        repoKey,
        resourceName: 'build',
        holderRunId: 'run-edit-1',
        ttlMs: 60_000,
      }).ok,
    ).toBe(true);

    const baseWs = new NodeWorkspaceOperations(workspaceDir, { dataDir });
    const ops = new ArbiterWorkspaceOps(baseWs, {
      arbiter,
      runId: 'run-edit-1',
      sessionId: 'sess-edit-1',
      repoKey,
      authorLabel: 'Agent-Edit',
      taskTitle: 'Single prune check',
    });

    await ops.readFile({ path: 'notes.txt' });

    const pruneSpy = vi.spyOn(arbiter, 'pruneExpired');

    const editRes = await ops.editFile({ path: 'notes.txt', oldText: 'alpha', newText: 'ALPHA' });
    expect(editRes.ok).toBe(true);
    expect(pruneSpy).toHaveBeenCalledTimes(1);

    pruneSpy.mockClear();
    const writeRes = await ops.writeFile({ path: 'notes.txt', content: 'ALPHA\nBETA\n' });
    expect(writeRes.ok).toBe(true);
    expect(pruneSpy).toHaveBeenCalledTimes(1);

    // Explicit pruneExpired(nowIso?) remains unthrottled and executes immediately back-to-back
    const farFuture = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    arbiter.pruneExpired();
    expect(arbiter.getLease('run-edit-1')).not.toBeNull();
    arbiter.pruneExpired(farFuture);
    expect(arbiter.getLease('run-edit-1')).toBeNull();
    expect(arbiter.listResourceLocks(repoKey)).toEqual([]);
  });

  it('enforces exact MAX_LEDGER_PER_REPO = 1000 retention with same-millisecond rowid tie-breaking', () => {
    const dataDir = makeTempDir('osmat-arbiter-trim-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);

    const fixedTime = new Date('2026-12-26T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(fixedTime);

    // Seed an unrelated repo to ensure trimming is strictly scoped by repo_key
    for (let i = 0; i < 3; i += 1) {
      arbiter.recordFileChange({
        repoKey: 'repo-other',
        workspacePath: '/tmp/other',
        relPath: 'keep.ts',
        prevHash: `p${i}`,
        nextHash: `n${i}`,
        authorRunId: 'run-other',
      });
    }

    // Insert 1005 entries for repo-target all within the exact same millisecond
    const insertedIds: string[] = [];
    for (let i = 0; i < 1005; i += 1) {
      const entry = arbiter.recordFileChange({
        repoKey: 'repo-target',
        workspacePath: '/tmp/target',
        relPath: 'same-ms.ts',
        prevHash: `prev-${i}`,
        nextHash: `next-${i}`,
        authorRunId: 'run-target',
      });
      insertedIds.push(entry.id);
    }

    const db = openRawCollabDb(dataDir);
    const targetCount = Number(
      db.prepare('SELECT COUNT(*) AS cnt FROM file_change_ledger WHERE repo_key = ?').get('repo-target')?.cnt ?? 0,
    );
    const otherCount = Number(
      db.prepare('SELECT COUNT(*) AS cnt FROM file_change_ledger WHERE repo_key = ?').get('repo-other')?.cnt ?? 0,
    );
    expect(targetCount).toBe(1000);
    expect(otherCount).toBe(3);

    // The 5 oldest rows (indexes 0..4) must be evicted; index 5 and index 1004 must remain
    const remainingIds = new Set(
      db
        .prepare('SELECT id FROM file_change_ledger WHERE repo_key = ?')
        .all('repo-target')
        .map((r) => String(r.id)),
    );
    for (let i = 0; i < 5; i += 1) {
      expect(remainingIds.has(insertedIds[i]!)).toBe(false);
    }
    expect(remainingIds.has(insertedIds[5]!)).toBe(true);
    expect(remainingIds.has(insertedIds[1004]!)).toBe(true);

    // Insert one more entry at a later timestamp -> still capped at 1000 and evicts index 5
    vi.setSystemTime(new Date('2026-12-26T12:00:01.000Z'));
    const newest = arbiter.recordFileChange({
      repoKey: 'repo-target',
      workspacePath: '/tmp/target',
      relPath: 'same-ms.ts',
      prevHash: 'next-1004',
      nextHash: 'next-1005',
      authorRunId: 'run-target',
    });
    const afterCount = Number(
      db.prepare('SELECT COUNT(*) AS cnt FROM file_change_ledger WHERE repo_key = ?').get('repo-target')?.cnt ?? 0,
    );
    expect(afterCount).toBe(1000);
    expect(
      db.prepare('SELECT id FROM file_change_ledger WHERE id = ?').get(insertedIds[5]!),
    ).toBeUndefined();
    expect(
      db.prepare('SELECT id FROM file_change_ledger WHERE id = ?').get(newest.id),
    ).toBeDefined();
  });

  it('upgrades legacy osmat-collab.db idempotently with all three new indexes while preserving rows', () => {
    const dataDir = makeTempDir('osmat-arbiter-legacy-');
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite unavailable');

    const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const nowIso = new Date().toISOString();
    const legacyDb = new sqlite.DatabaseSync(join(dataDir, 'osmat-collab.db'));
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
      CREATE INDEX idx_write_leases_repo ON write_leases(repo_key, expires_at);

      CREATE TABLE run_read_snapshots (
        run_id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        read_hash TEXT NOT NULL,
        read_at TEXT NOT NULL,
        PRIMARY KEY (run_id, repo_key, rel_path)
      );

      CREATE TABLE file_change_ledger (
        id TEXT PRIMARY KEY,
        repo_key TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        next_hash TEXT NOT NULL,
        author_run_id TEXT NOT NULL,
        author_label TEXT NOT NULL,
        task_title TEXT NOT NULL,
        intent_summary TEXT NOT NULL,
        additions INTEGER NOT NULL DEFAULT 0,
        deletions INTEGER NOT NULL DEFAULT 0,
        changed_summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_change_ledger_lookup ON file_change_ledger(repo_key, rel_path, created_at DESC);

      CREATE TABLE resource_locks (
        lock_key TEXT PRIMARY KEY,
        repo_key TEXT NOT NULL,
        resource_name TEXT NOT NULL,
        holder_run_id TEXT NOT NULL,
        holder_label TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX idx_resource_locks_repo ON resource_locks(repo_key, expires_at);
    `);
    legacyDb
      .prepare(
        `INSERT INTO write_leases (run_id, lease_id, repo_key, workspace_path, mode, agent_label, task_title, intent_summary, write_scope_json, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('run-legacy', 'lease-legacy', 'repo-legacy', '/tmp/legacy', 'scoped_shared', 'legacy', 'Legacy', 'Legacy', '{"allowGlobs":["**"]}', nowIso, nowIso, futureIso);
    legacyDb
      .prepare(
        `INSERT INTO file_change_ledger (id, repo_key, rel_path, prev_hash, next_hash, author_run_id, author_label, task_title, intent_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('chg-legacy', 'repo-legacy', 'a.ts', 'h0', 'h1', 'run-legacy', 'legacy', 'Legacy', 'Legacy', nowIso);
    legacyDb.close();

    // First open upgrades schema and indexes; second open confirms idempotency
    const first = new RepoArbiter(dataDir);
    expect(first.getLease('run-legacy')?.leaseId).toBe('lease-legacy');
    expect(first.listRecentChanges('repo-legacy')).toHaveLength(1);
    first.close();

    const second = new RepoArbiter(dataDir);
    activeClosables.push(second);
    expect(second.getLease('run-legacy')?.leaseId).toBe('lease-legacy');

    const raw = openRawCollabDb(dataDir);
    const indexNames = new Set(
      raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => String(r.name ?? '')),
    );
    expect(indexNames.has('idx_write_leases_expires')).toBe(true);
    expect(indexNames.has('idx_resource_locks_expires')).toBe(true);
    expect(indexNames.has('idx_change_ledger_repo_created')).toBe(true);
  });
});

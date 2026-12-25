import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import {
  getSqliteRecoveryMarkerPath,
  openSqliteWithCorruptRecovery,
  tryLoadNodeSqlite,
  type NodeSqliteModule,
  type SqliteDatabaseLike,
} from '../src/product-sqlite-schema.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

describe('Collab & Worktree SQLite corruption quarantine and recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('quarantines garbage osmat-collab.db with -wal/-shm sidecars and initializes a clean RepoArbiter', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-collab-garbage-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const dbPath = join(dataDir, 'osmat-collab.db');
    const garbage = Buffer.from('not-a-valid-collab-sqlite-database-0123456789');
    writeFileSync(dbPath, garbage);
    writeFileSync(`${dbPath}-wal`, Buffer.from('corrupt-collab-wal'));
    writeFileSync(`${dbPath}-shm`, Buffer.from('corrupt-collab-shm'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const arbiter = new RepoArbiter(dataDir);
    cleanups.push(() => { arbiter.close(); });

    const files = readdirSync(dataDir);
    const dbBackups = files.filter((f) => f.startsWith('osmat-collab.db.corrupt.'));
    const walBackups = files.filter((f) => f.startsWith('osmat-collab.db-wal.corrupt.'));
    const shmBackups = files.filter((f) => f.startsWith('osmat-collab.db-shm.corrupt.'));
    expect(dbBackups).toHaveLength(1);
    expect(walBackups).toHaveLength(1);
    expect(shmBackups).toHaveLength(1);
    const suffix = dbBackups[0]!.slice('osmat-collab.db.corrupt.'.length);
    expect(walBackups[0]).toBe(`osmat-collab.db-wal.corrupt.${suffix}`);
    expect(shmBackups[0]).toBe(`osmat-collab.db-shm.corrupt.${suffix}`);
    expect(readFileSync(join(dataDir, dbBackups[0]!))).toEqual(garbage);
    expect(readFileSync(join(dataDir, walBackups[0]!), 'utf8')).toBe('corrupt-collab-wal');
    expect(existsSync(getSqliteRecoveryMarkerPath(dbPath))).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('[RepoArbiter] Quarantined corrupt SQLite database'));

    const acquired = arbiter.acquireLease({
      runId: 'run_recovered_1',
      repoKey: 'repo_test',
      workspacePath: dataDir,
      mode: 'shared',
      agentLabel: 'coder',
      taskTitle: 'verify recovered collab db',
    });
    expect(acquired.ok).toBe(true);
    expect(arbiter.getLease('run_recovered_1')?.runId).toBe('run_recovered_1');
  });

  it('quarantines truncated osmat-collab.db with -wal/-shm sidecars and recovers cleanly', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-collab-truncated-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const seed = new RepoArbiter(dataDir);
    seed.acquireLease({
      runId: 'run_seed_1',
      repoKey: 'repo_seed',
      workspacePath: dataDir,
      mode: 'shared',
      agentLabel: 'coder',
      taskTitle: 'seed lease',
    });
    seed.close();

    const dbPath = join(dataDir, 'osmat-collab.db');
    const truncated = readFileSync(dbPath).subarray(0, 64);
    writeFileSync(dbPath, truncated);
    writeFileSync(`${dbPath}-wal`, Buffer.from('truncated-collab-wal'));
    writeFileSync(`${dbPath}-shm`, Buffer.from('truncated-collab-shm'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const recovered = new RepoArbiter(dataDir);
    cleanups.push(() => { recovered.close(); });

    const files = readdirSync(dataDir);
    const dbBackups = files.filter((f) => f.startsWith('osmat-collab.db.corrupt.'));
    const walBackups = files.filter((f) => f.startsWith('osmat-collab.db-wal.corrupt.'));
    const shmBackups = files.filter((f) => f.startsWith('osmat-collab.db-shm.corrupt.'));
    expect(dbBackups).toHaveLength(1);
    expect(walBackups).toHaveLength(1);
    expect(shmBackups).toHaveLength(1);
    expect(readFileSync(join(dataDir, dbBackups[0]!))).toEqual(truncated);
    expect(existsSync(getSqliteRecoveryMarkerPath(dbPath))).toBe(false);
    expect(recovered.getLease('run_seed_1')).toBeNull();
  });

  it('quarantines garbage osmat-worktrees.db with -wal/-shm sidecars and initializes a clean WorktreeSlotManager', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-worktrees-garbage-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const arbiter = new RepoArbiter(null);
    cleanups.push(() => { arbiter.close(); });

    const dbPath = join(dataDir, 'osmat-worktrees.db');
    const garbage = Buffer.from('not-a-valid-worktrees-sqlite-database-0123456789');
    writeFileSync(dbPath, garbage);
    writeFileSync(`${dbPath}-wal`, Buffer.from('corrupt-worktrees-wal'));
    writeFileSync(`${dbPath}-shm`, Buffer.from('corrupt-worktrees-shm'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const manager = new WorktreeSlotManager({ dataDir, arbiter });
    cleanups.push(() => { manager.close(); });

    const files = readdirSync(dataDir);
    const dbBackups = files.filter((f) => f.startsWith('osmat-worktrees.db.corrupt.'));
    const walBackups = files.filter((f) => f.startsWith('osmat-worktrees.db-wal.corrupt.'));
    const shmBackups = files.filter((f) => f.startsWith('osmat-worktrees.db-shm.corrupt.'));
    expect(dbBackups).toHaveLength(1);
    expect(walBackups).toHaveLength(1);
    expect(shmBackups).toHaveLength(1);
    const suffix = dbBackups[0]!.slice('osmat-worktrees.db.corrupt.'.length);
    expect(walBackups[0]).toBe(`osmat-worktrees.db-wal.corrupt.${suffix}`);
    expect(shmBackups[0]).toBe(`osmat-worktrees.db-shm.corrupt.${suffix}`);
    expect(readFileSync(join(dataDir, dbBackups[0]!))).toEqual(garbage);
    expect(readFileSync(join(dataDir, walBackups[0]!), 'utf8')).toBe('corrupt-worktrees-wal');
    expect(existsSync(getSqliteRecoveryMarkerPath(dbPath))).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('[WorktreeSlotManager] Quarantined corrupt SQLite database'));
    expect(manager.listSlots()).toEqual([]);
  });

  it('quarantines truncated osmat-worktrees.db with -wal/-shm sidecars and recovers cleanly', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-worktrees-truncated-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const arbiter = new RepoArbiter(null);
    cleanups.push(() => { arbiter.close(); });

    const seed = new WorktreeSlotManager({ dataDir, arbiter });
    seed.close();

    const dbPath = join(dataDir, 'osmat-worktrees.db');
    const truncated = readFileSync(dbPath).subarray(0, 64);
    writeFileSync(dbPath, truncated);
    writeFileSync(`${dbPath}-wal`, Buffer.from('truncated-worktrees-wal'));
    writeFileSync(`${dbPath}-shm`, Buffer.from('truncated-worktrees-shm'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const recovered = new WorktreeSlotManager({ dataDir, arbiter });
    cleanups.push(() => { recovered.close(); });

    const files = readdirSync(dataDir);
    const dbBackups = files.filter((f) => f.startsWith('osmat-worktrees.db.corrupt.'));
    const walBackups = files.filter((f) => f.startsWith('osmat-worktrees.db-wal.corrupt.'));
    const shmBackups = files.filter((f) => f.startsWith('osmat-worktrees.db-shm.corrupt.'));
    expect(dbBackups).toHaveLength(1);
    expect(walBackups).toHaveLength(1);
    expect(shmBackups).toHaveLength(1);
    expect(readFileSync(join(dataDir, dbBackups[0]!))).toEqual(truncated);
    expect(existsSync(getSqliteRecoveryMarkerPath(dbPath))).toBe(false);
    expect(recovered.listSlots()).toEqual([]);
  });

  it('recovers full createOsmatServer startup when both osmat-collab.db and osmat-worktrees.db are corrupt', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-server-collab-corrupt-'));
    const wsDir = join(dataDir, 'ws');
    mkdirSync(wsDir, { recursive: true });
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    writeFileSync(join(dataDir, 'osmat-collab.db'), Buffer.from('corrupt-collab-server-boot'));
    writeFileSync(join(dataDir, 'osmat-collab.db-wal'), Buffer.from('corrupt-collab-wal'));
    writeFileSync(join(dataDir, 'osmat-worktrees.db'), Buffer.from('corrupt-worktrees-server-boot'));
    writeFileSync(join(dataDir, 'osmat-worktrees.db-wal'), Buffer.from('corrupt-worktrees-wal'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const hub = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    cleanups.push(() => hub.shutdown());

    const files = readdirSync(dataDir);
    expect(files.filter((f) => f.startsWith('osmat-collab.db.corrupt.'))).toHaveLength(1);
    expect(files.filter((f) => f.startsWith('osmat-collab.db-wal.corrupt.'))).toHaveLength(1);
    expect(files.filter((f) => f.startsWith('osmat-worktrees.db.corrupt.'))).toHaveLength(1);
    expect(files.filter((f) => f.startsWith('osmat-worktrees.db-wal.corrupt.'))).toHaveLength(1);
    expect(existsSync(getSqliteRecoveryMarkerPath(join(dataDir, 'osmat-collab.db')))).toBe(false);
    expect(existsSync(getSqliteRecoveryMarkerPath(join(dataDir, 'osmat-worktrees.db')))).toBe(false);
  });

  it('opens :memory: databases directly without quarantine and closes handle if init throws', () => {
    if (!tryLoadNodeSqlite()) return;
    const arbiter = new RepoArbiter(null);
    cleanups.push(() => { arbiter.close(); });
    const manager = new WorktreeSlotManager({ dataDir: null, arbiter });
    cleanups.push(() => { manager.close(); });
    expect(arbiter.dbPath).toBe(':memory:');
    expect(manager.dbPath).toBe(':memory:');
    expect(manager.listSlots()).toEqual([]);

    const closeSpy = vi.fn();
    const fakeSqlite: NodeSqliteModule = {
      DatabaseSync: class {
        exec() {}
        prepare() {
          return { run: () => ({}), get: () => undefined, all: () => [] };
        }
        close() {
          closeSpy();
        }
      } as unknown as NodeSqliteModule['DatabaseSync'],
    };

    expect(() =>
      openSqliteWithCorruptRecovery({
        sqlite: fakeSqlite,
        dbPath: ':memory:',
        label: 'MemoryTest',
        init: () => {
          throw new Error('file is not a database');
        },
      }),
    ).toThrow('file is not a database');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['SQLITE_BUSY', Object.assign(new Error('database is locked'), { errcode: 5 })],
    ['SQLITE_LOCKED', Object.assign(new Error('database table is locked'), { errcode: 6 })],
    ['SQLITE_FULL', Object.assign(new Error('database or disk is full'), { errcode: 13 })],
    ['EACCES', Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })],
  ])('closes handle and rethrows non-corrupt %s errors without quarantining user files', async (_name, nonCorruptErr) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-noncorrupt-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const dbPath = join(dataDir, 'osmat-collab.db');
    const original = Buffer.from('user-database-bytes-must-stay-untouched');
    writeFileSync(dbPath, original);

    const closeSpy = vi.fn();
    const fakeSqlite: NodeSqliteModule = {
      DatabaseSync: class {
        exec() {}
        prepare() {
          return { run: () => ({}), get: () => undefined, all: () => [] };
        }
        close() {
          closeSpy();
        }
      } as unknown as NodeSqliteModule['DatabaseSync'],
    };

    expect(() =>
      openSqliteWithCorruptRecovery({
        sqlite: fakeSqlite,
        dbPath,
        label: 'NonCorruptTest',
        init: () => {
          throw nonCorruptErr;
        },
      }),
    ).toThrow(nonCorruptErr.message);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(readFileSync(dbPath)).toEqual(original);
    expect(readdirSync(dataDir).filter((f) => f.includes('.corrupt.'))).toHaveLength(0);
  });

  it('closes handle and propagates error without looping if second open attempt fails after quarantine', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-second-fail-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const dbPath = join(dataDir, 'osmat-collab.db');
    writeFileSync(dbPath, Buffer.from('corrupt-first-attempt'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let opens = 0;
    const closes: number[] = [];
    const fakeSqlite: NodeSqliteModule = {
      DatabaseSync: class implements SqliteDatabaseLike {
        private readonly id: number;
        constructor() {
          opens += 1;
          this.id = opens;
        }
        exec() {}
        prepare() {
          return { run: () => ({}), get: () => undefined, all: () => [] };
        }
        close() {
          closes.push(this.id);
        }
      } as unknown as NodeSqliteModule['DatabaseSync'],
    };

    expect(() =>
      openSqliteWithCorruptRecovery({
        sqlite: fakeSqlite,
        dbPath,
        label: 'SecondAttemptTest',
        init: () => {
          if (opens === 1) {
            throw Object.assign(new Error('file is not a database'), { errcode: 26 });
          }
          throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
        },
      }),
    ).toThrow('database disk image is malformed');

    expect(opens).toBe(2);
    expect(closes).toEqual([1, 2]);
    expect(readdirSync(dataDir).filter((f) => f.startsWith('osmat-collab.db.corrupt.'))).toHaveLength(1);
  });
});

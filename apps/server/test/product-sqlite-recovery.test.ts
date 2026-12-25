import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, closeSync, writeSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsHooks = vi.hoisted(() => ({
  renameSync: null as null | ((oldPath: string, newPath: string, realRenameSync: (a: string, b: string) => void) => void),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrappedRenameSync: typeof actual.renameSync = (oldPath, newPath) => {
    if (fsHooks.renameSync) {
      fsHooks.renameSync(String(oldPath), String(newPath), actual.renameSync);
      return;
    }
    actual.renameSync(oldPath, newPath);
  };
  return {
    ...actual,
    default: { ...actual.default, renameSync: wrappedRenameSync },
    renameSync: wrappedRenameSync,
  };
});

import { createOsmatServer, ProductStore } from '../src/index.js';
import {
  isCorruptSqliteError,
  ProductSqliteEngine,
  tryLoadNodeSqlite,
} from '../src/product-sqlite.js';
import {
  getSqliteRecoveryMarkerPath,
  initProductSqliteSchema,
  quarantineCorruptSqliteFiles,
  type QuarantineFsOps,
  type SqliteDatabaseLike,
} from '../src/product-sqlite-schema.js';

describe('SQLite corruption quarantine and server startup recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    fsHooks.renameSync = null;
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('classifies SQLITE_CORRUPT and SQLITE_NOTADB without matching busy, full, or schema-version errors', () => {
    expect(isCorruptSqliteError({ errcode: 11 })).toBe(true);
    expect(isCorruptSqliteError({ errcode: 11 | (1 << 8) })).toBe(true);
    expect(isCorruptSqliteError({ errcode: 26 })).toBe(true);
    expect(isCorruptSqliteError(new Error('file is not a database'))).toBe(true);
    expect(isCorruptSqliteError(new Error('database disk image is malformed'))).toBe(true);

    expect(isCorruptSqliteError({ errcode: 5, message: 'database is locked' })).toBe(false);
    expect(isCorruptSqliteError({ errcode: 6, message: 'SQLITE_LOCKED' })).toBe(false);
    expect(isCorruptSqliteError({ errcode: 13, message: 'SQLITE_FULL' })).toBe(false);
    expect(isCorruptSqliteError({ code: 'EACCES', message: 'permission denied' })).toBe(false);
    expect(isCorruptSqliteError(new Error('Incompatible Osmat SQLite schema version 99 (supported <= 8)'))).toBe(false);
  });

  it('quarantines garbage osmat-product.db (SQLITE_NOTADB) and initializes a clean database', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-garbage-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const dbPath = join(dataDir, 'osmat-product.db');
    const garbage = Buffer.from('not-a-valid-sqlite-database-payload-0123456789');
    writeFileSync(dbPath, garbage);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(() => { engine.close(); });

    const backups = readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dataDir, backups[0]!))).toEqual(garbage);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(backups[0]!));

    engine.setKvJson('probe', { ok: true });
    engine.flushSync();
    expect(engine.getKvJson<{ ok: boolean }>('probe')).toEqual({ ok: true });
  });

  it('quarantines truncated osmat-product.db (SQLITE_CORRUPT) alongside -wal and -shm sidecars', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-truncated-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    seed.setKvJson('seed', { value: 1 });
    seed.flushSync();
    seed.close();

    const dbPath = join(dataDir, 'osmat-product.db');
    const truncated = readFileSync(dbPath).subarray(0, 64);
    writeFileSync(dbPath, truncated);
    writeFileSync(`${dbPath}-wal`, Buffer.from('corrupt-wal-bytes'));
    writeFileSync(`${dbPath}-shm`, Buffer.from('corrupt-shm-bytes'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const recovered = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(() => { recovered.close(); });

    const files = readdirSync(dataDir);
    const dbBackups = files.filter((f) => f.startsWith('osmat-product.db.corrupt.'));
    const walBackups = files.filter((f) => f.startsWith('osmat-product.db-wal.corrupt.'));
    const shmBackups = files.filter((f) => f.startsWith('osmat-product.db-shm.corrupt.'));
    expect(dbBackups).toHaveLength(1);
    expect(walBackups).toHaveLength(1);
    expect(shmBackups).toHaveLength(1);
    expect(readFileSync(join(dataDir, dbBackups[0]!))).toEqual(truncated);
    expect(readFileSync(join(dataDir, walBackups[0]!), 'utf8')).toBe('corrupt-wal-bytes');
    expect(existsSync(join(dataDir, shmBackups[0]!))).toBe(true);

    recovered.setKvJson('fresh', { recovered: true });
    recovered.flushSync();
    expect(recovered.getKvJson<{ recovered: boolean }>('fresh')).toEqual({ recovered: true });
  });

  it('rolls back partial moves with a pure filesystem mock when stage-2 sidecar or main rename fails, then quarantines as one group on next startup', () => {
    const dbPath = '/mock/data/osmat-product.db';
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    const files = new Map<string, string>([
      [dbPath, 'corrupt-main-bytes'],
      [walPath, 'corrupt-wal-bytes'],
      [shmPath, 'corrupt-shm-bytes'],
    ]);

    let walRenameAttempts = 0;
    let failMainRename = false;
    const mockFs: QuarantineFsOps = {
      existsSync: (p) => files.has(p),
      renameSync: (from, to) => {
        if (from === walPath) {
          walRenameAttempts += 1;
          if (walRenameAttempts === 1) {
            throw Object.assign(new Error('EBUSY: wal locked before close'), { code: 'EBUSY' });
          }
          if (walRenameAttempts === 2) {
            throw Object.assign(new Error('EPERM: wal still locked in stage 2'), { code: 'EPERM' });
          }
        }
        if (failMainRename && from === dbPath) {
          throw Object.assign(new Error('EACCES: main db rename denied'), { code: 'EACCES' });
        }
        const payload = files.get(from);
        if (payload === undefined) {
          throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' });
        }
        files.delete(from);
        files.set(to, payload);
      },
    };

    // Attempt 1: stage-1 -wal EBUSY (ignored), -shm succeeds, handle closes, stage-2 -wal throws EPERM.
    const onBeforeMainRename = vi.fn();
    expect(() => quarantineCorruptSqliteFiles(dbPath, onBeforeMainRename, mockFs)).toThrow(/EPERM: wal still locked in stage 2/);
    expect(onBeforeMainRename).toHaveBeenCalledTimes(1);
    expect([...files.keys()].sort()).toEqual([dbPath, shmPath, walPath].sort());
    expect(files.get(dbPath)).toBe('corrupt-main-bytes');
    expect(files.get(walPath)).toBe('corrupt-wal-bytes');
    expect(files.get(shmPath)).toBe('corrupt-shm-bytes');

    // Attempt 2: both sidecars move cleanly, then main DB rename throws EACCES -> both sidecars roll back.
    failMainRename = true;
    expect(() => quarantineCorruptSqliteFiles(dbPath, onBeforeMainRename, mockFs)).toThrow(/EACCES: main db rename denied/);
    expect([...files.keys()].sort()).toEqual([dbPath, shmPath, walPath].sort());
    expect(files.get(dbPath)).toBe('corrupt-main-bytes');
    expect(files.get(walPath)).toBe('corrupt-wal-bytes');
    expect(files.get(shmPath)).toBe('corrupt-shm-bytes');

    // Attempt 3 (next startup after transient lock clears): all three move together under one backup suffix.
    failMainRename = false;
    const { backupPath, quarantinedFiles } = quarantineCorruptSqliteFiles(dbPath, onBeforeMainRename, mockFs);
    const suffix = backupPath.slice(`${dbPath}.corrupt.`.length);
    expect(suffix.length).toBeGreaterThan(0);
    expect(files.has(dbPath)).toBe(false);
    expect(files.has(walPath)).toBe(false);
    expect(files.has(shmPath)).toBe(false);
    expect(quarantinedFiles.sort()).toEqual([
      `${dbPath}.corrupt.${suffix}`,
      `${walPath}.corrupt.${suffix}`,
      `${shmPath}.corrupt.${suffix}`,
    ].sort());
    expect(files.get(`${dbPath}.corrupt.${suffix}`)).toBe('corrupt-main-bytes');
    expect(files.get(`${walPath}.corrupt.${suffix}`)).toBe('corrupt-wal-bytes');
    expect(files.get(`${shmPath}.corrupt.${suffix}`)).toBe('corrupt-shm-bytes');
  });

  it('keeps corrupt DB and sidecars intact when quarantine rename fails during ProductSqliteEngine startup, preventing empty-DB restart and recovering as one group next boot', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-stage2-fail-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const dbPath = join(dataDir, 'osmat-product.db');
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    const garbage = Buffer.from('not-a-valid-sqlite-database-payload-stage2-fail');
    writeFileSync(dbPath, garbage);
    writeFileSync(walPath, Buffer.from('corrupt-wal-bytes'));
    writeFileSync(shmPath, Buffer.from('corrupt-shm-bytes'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let mainRenameAttempts = 0;
    fsHooks.renameSync = (from, to, realRenameSync) => {
      if (from === dbPath) {
        mainRenameAttempts += 1;
        if (mainRenameAttempts === 1) {
          throw Object.assign(new Error('EPERM: main db locked in stage 2'), { code: 'EPERM' });
        }
      }
      realRenameSync(from, to);
    };

    // First startup: stage-1 moves -wal and -shm, closeDb runs, stage-2 main dbPath rename throws EPERM -> rolls back sidecars.
    expect(() => new ProductSqliteEngine(dataDir, { debounceMs: 0 })).toThrow(/EPERM: main db locked in stage 2/);
    expect(mainRenameAttempts).toBe(1);

    // Original corrupt DB and both sidecars must remain in place with zero split .corrupt.* artifacts or stray recovery markers.
    expect(readFileSync(dbPath)).toEqual(garbage);
    expect(readFileSync(walPath, 'utf8')).toBe('corrupt-wal-bytes');
    expect(existsSync(shmPath)).toBe(true);
    expect(readdirSync(dataDir).filter((f) => f.includes('.corrupt.'))).toHaveLength(0);
    expect(existsSync(getSqliteRecoveryMarkerPath(dbPath))).toBe(false);

    // Next automatic restart (after lock clears): quarantines all three files under one matching backup suffix.
    fsHooks.renameSync = null;
    const recovered = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(() => { recovered.close(); });

    const files = readdirSync(dataDir);
    const dbBackups = files.filter((f) => f.startsWith('osmat-product.db.corrupt.'));
    const walBackups = files.filter((f) => f.startsWith('osmat-product.db-wal.corrupt.'));
    const shmBackups = files.filter((f) => f.startsWith('osmat-product.db-shm.corrupt.'));
    expect(dbBackups).toHaveLength(1);
    expect(walBackups).toHaveLength(1);
    expect(shmBackups).toHaveLength(1);
    const suffix = dbBackups[0]!.slice('osmat-product.db.corrupt.'.length);
    expect(walBackups[0]).toBe(`osmat-product.db-wal.corrupt.${suffix}`);
    expect(shmBackups[0]).toBe(`osmat-product.db-shm.corrupt.${suffix}`);
    expect(readFileSync(join(dataDir, dbBackups[0]!))).toEqual(garbage);
    expect(readFileSync(join(dataDir, walBackups[0]!), 'utf8')).toBe('corrupt-wal-bytes');
    expect(existsSync(join(dataDir, shmBackups[0]!))).toBe(true);

    recovered.setKvJson('afterStage2Recovery', { ok: true });
    recovered.flushSync();
    expect(recovered.getKvJson<{ ok: boolean }>('afterStage2Recovery')).toEqual({ ok: true });
  });

  it('recovers ProductStore when a corrupt B-tree page fails during initial listSessionMeta read', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-store-btree-corrupt-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const seedStore = new ProductStore({ dataDir });
    seedStore.createSession({ title: 'Session on leaf page' });
    await seedStore.flush();
    seedStore.close();

    const dbPath = join(dataDir, 'osmat-product.db');
    const inspectDb = new sqlite.DatabaseSync(dbPath);
    const pageSize = Number(inspectDb.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
    const rootRow = inspectDb
      .prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
      .get();
    const sessionsRootPage = Number(rootRow?.rootpage ?? 0);
    inspectDb.close();
    expect(sessionsRootPage).toBeGreaterThan(1);

    // Corrupt only the sessions table root page so engine open/schema/kv_store succeed
    // and ProductStore hits SQLITE_CORRUPT on listSessionMeta(true).
    const fd = openSync(dbPath, 'r+');
    try {
      writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (sessionsRootPage - 1) * pageSize);
    } finally {
      closeSync(fd);
    }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const recoveredStore = new ProductStore({ dataDir });
    cleanups.push(() => { recoveredStore.close(); });

    expect(recoveredStore.isSqliteEnabled()).toBe(true);
    expect(recoveredStore.listSessions()).toHaveLength(0);
    const backups = readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'));
    expect(backups).toHaveLength(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(backups[0]!));

    const created = recoveredStore.createSession({ title: 'Fresh after quarantine' });
    await recoveredStore.flush();
    expect(recoveredStore.getSession(created.sessionId)?.title).toBe('Fresh after quarantine');
  });

  it('releases a quarantined database without checkpointing its WAL', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-quarantine-wal-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    // Same order as the POSIX quarantine: the WAL is archived first, then the still-open handle is released.
    const archivedWal = `${engine.dbPath}-wal.corrupt.1`;
    renameSync(`${engine.dbPath}-wal`, archivedWal);
    const before = readFileSync(archivedWal);
    expect(before.length).toBeGreaterThan(0);
    engine.closeWithoutCheckpoint();
    expect(readFileSync(archivedWal).equals(before)).toBe(true);
  });

  it('skips stale legacy JSON auto-import after engine-level corruption recovery on a previously migrated DB', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-corrupt-no-remigrate-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const legacySession = {
      sessionId: 'sess_deleted_in_sqlite',
      title: 'Stale Legacy Session',
      pinned: false,
      archived: false,
      workspaceLabel: 'legacy-ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      todos: [],
      entries: [],
    };
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeFileSync(join(dataDir, 'product-sessions.json'), JSON.stringify([legacySession]), 'utf8');
    writeFileSync(join(dataDir, 'sessions', 'sess_deleted_in_sqlite.json'), JSON.stringify(legacySession), 'utf8');
    writeFileSync(
      join(dataDir, 'product-settings.json'),
      JSON.stringify({ startInstruction: 'stale-legacy-instruction', defaultModelId: 'legacy/old-model' }),
      'utf8',
    );
    writeFileSync(
      join(dataDir, 'product-skills.json'),
      JSON.stringify([{ id: 'sk_stale', name: 'Stale Skill', description: 'legacy', content: 'old', builtin: false, source: 'global' }]),
      'utf8',
    );
    writeFileSync(
      join(dataDir, 'product-checkpoints.json'),
      JSON.stringify([{ checkpointId: 'cp_stale', sessionId: 'sess_deleted_in_sqlite', filePath: 'a.txt', existedBefore: false, createdAt: '2026-01-01T00:00:00Z' }]),
      'utf8',
    );

    // 1. Legitimate first-time migration from legacy JSON into SQLite.
    const initial = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    expect(initial.getSessionMeta('sess_deleted_in_sqlite')?.title).toBe('Stale Legacy Session');
    expect(initial.getKvJson<{ startInstruction: string }>('settings')?.startInstruction).toBe('stale-legacy-instruction');
    expect(initial.listCheckpointsMeta().map((c) => c.checkpointId)).toEqual(['cp_stale']);
    expect(existsSync(join(dataDir, 'product-sessions.json'))).toBe(false);
    // Leftover legacy snapshots remain on disk after first migration.
    expect(existsSync(join(dataDir, 'sessions', 'sess_deleted_in_sqlite.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'product-settings.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'product-skills.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'product-checkpoints.json'))).toBe(true);

    // 2. User deletes the migrated session and changes settings in the SQLite era.
    initial.scheduleDeleteSession('sess_deleted_in_sqlite');
    initial.setKvJson('settings', { startInstruction: 'live-sqlite-instruction', defaultModelId: 'live/new-model' });
    initial.flushSync();
    expect(initial.listSessionMeta(true)).toHaveLength(0);
    initial.close();

    // 3. Simulate corruption of osmat-product.db (64-byte truncation).
    const dbPath = join(dataDir, 'osmat-product.db');
    const truncated = readFileSync(dbPath).subarray(0, 64);
    writeFileSync(dbPath, truncated);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // 4. Corruption recovery must quarantine the corrupt DB and open a clean DB without resurrecting stale legacy JSON.
    const recovered = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    const backups = readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dataDir, backups[0]!))).toEqual(truncated);
    expect(recovered.listSessionMeta(true)).toHaveLength(0);
    expect(recovered.getKvJson('settings')).toBeNull();
    expect(recovered.getKvJson('skills')).toBeNull();
    expect(recovered.listCheckpointsMeta()).toHaveLength(0);
    // Leftover legacy files remain untouched on disk for explicit manual recovery if needed.
    expect(existsSync(join(dataDir, 'sessions', 'sess_deleted_in_sqlite.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'product-settings.json'))).toBe(true);
    recovered.close();

    // 5. Subsequent normal restart must also remain clean and not auto-import leftover legacy JSON.
    const restarted = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(() => { restarted.close(); });
    expect(restarted.listSessionMeta(true)).toHaveLength(0);
    expect(restarted.getKvJson('settings')).toBeNull();
    expect(restarted.getKvJson('skills')).toBeNull();
    expect(restarted.listCheckpointsMeta()).toHaveLength(0);
  });

  it('keeps never-imported product-sessions.json on disk across restarts after corruption recovery', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-legacy-keep-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const legacyPath = join(dataDir, 'product-sessions.json');
    const legacyJson = JSON.stringify([{ sessionId: 'sess_never_imported', title: 'Never imported', entries: [] }]);
    writeFileSync(legacyPath, legacyJson, 'utf8');
    writeFileSync(join(dataDir, 'osmat-product.db'), Buffer.alloc(2048, 'x'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    for (let boot = 1; boot <= 3; boot += 1) {
      const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
      expect(engine.listSessionMeta(true)).toHaveLength(0);
      engine.close();
      expect(readFileSync(legacyPath, 'utf8')).toBe(legacyJson);
    }
  });

  it('skips stale legacy JSON auto-import after ProductStore B-tree corruption recovery', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-store-corrupt-no-remigrate-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const legacySession = {
      sessionId: 'sess_deleted_in_store',
      title: 'Stale Store Session',
      pinned: false,
      archived: false,
      workspaceLabel: 'legacy-ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      todos: [],
      entries: [],
    };
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeFileSync(join(dataDir, 'sessions', 'sess_deleted_in_store.json'), JSON.stringify(legacySession), 'utf8');
    writeFileSync(
      join(dataDir, 'product-settings.json'),
      JSON.stringify({ startInstruction: 'stale-store-instruction' }),
      'utf8',
    );
    writeFileSync(
      join(dataDir, 'product-checkpoints.json'),
      JSON.stringify([{ checkpointId: 'cp_store_stale', sessionId: 'sess_deleted_in_store', filePath: 'b.txt', existedBefore: false, createdAt: '2026-01-01T00:00:00Z' }]),
      'utf8',
    );

    const initialStore = new ProductStore({ dataDir });
    expect(initialStore.getSession('sess_deleted_in_store')?.title).toBe('Stale Store Session');
    initialStore.deleteSession('sess_deleted_in_store');
    initialStore.updateSettings({ startInstruction: 'live-store-instruction' });
    initialStore.createSession({ title: 'Live session on leaf page' });
    await initialStore.flush();
    initialStore.close();

    const dbPath = join(dataDir, 'osmat-product.db');
    const inspectDb = new sqlite.DatabaseSync(dbPath);
    const pageSize = Number(inspectDb.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
    const rootRow = inspectDb
      .prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
      .get();
    const sessionsRootPage = Number(rootRow?.rootpage ?? 0);
    inspectDb.close();
    expect(sessionsRootPage).toBeGreaterThan(1);

    const fd = openSync(dbPath, 'r+');
    try {
      writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (sessionsRootPage - 1) * pageSize);
    } finally {
      closeSync(fd);
    }
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const recoveredStore = new ProductStore({ dataDir });
    cleanups.push(() => { recoveredStore.close(); });

    expect(recoveredStore.isSqliteEnabled()).toBe(true);
    expect(recoveredStore.listSessions()).toHaveLength(0);
    expect(recoveredStore.listCheckpoints()).toHaveLength(0);
    expect(recoveredStore.getSettings().startInstruction).not.toBe('stale-store-instruction');
    expect(readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'))).toHaveLength(1);
    expect(existsSync(join(dataDir, 'sessions', 'sess_deleted_in_store.json'))).toBe(true);
  });

  it('persists recovery intent across interrupted initialization after quarantine and refuses stale legacy JSON import on restart', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-interrupted-recovery-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const legacySession = {
      sessionId: 'sess_interrupted_recovery',
      title: 'Stale Interrupted Session',
      pinned: false,
      archived: false,
      workspaceLabel: 'legacy-ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      todos: [],
      entries: [],
    };
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeFileSync(join(dataDir, 'product-sessions.json'), JSON.stringify([legacySession]), 'utf8');
    writeFileSync(join(dataDir, 'sessions', 'sess_interrupted_recovery.json'), JSON.stringify(legacySession), 'utf8');
    writeFileSync(
      join(dataDir, 'product-settings.json'),
      JSON.stringify({ startInstruction: 'stale-interrupted-instruction' }),
      'utf8',
    );
    writeFileSync(
      join(dataDir, 'product-skills.json'),
      JSON.stringify([{ id: 'sk_interrupted', name: 'Stale Skill', description: 'legacy', content: 'old', builtin: false, source: 'global' }]),
      'utf8',
    );
    writeFileSync(
      join(dataDir, 'product-checkpoints.json'),
      JSON.stringify([{ checkpointId: 'cp_interrupted', sessionId: 'sess_interrupted_recovery', filePath: 'c.txt', existedBefore: false, createdAt: '2026-01-01T00:00:00Z' }]),
      'utf8',
    );

    // 1. Legitimate first migration, then delete session and update settings in SQLite.
    const initial = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    initial.scheduleDeleteSession('sess_interrupted_recovery');
    initial.setKvJson('settings', { startInstruction: 'live-instruction' });
    initial.flushSync();
    initial.close();

    // 2. Corrupt osmat-product.db (64-byte truncation).
    const dbPath = join(dataDir, 'osmat-product.db');
    const markerPath = getSqliteRecoveryMarkerPath(dbPath);
    writeFileSync(dbPath, readFileSync(dbPath).subarray(0, 64));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // 3. First recovery quarantines the corrupt DB and creates a fresh DB, then fails with SQLITE_FULL
    //    before legacy_json_migrated can be written.
    const migrateSpy = vi
      .spyOn(ProductSqliteEngine.prototype as unknown as { migrateLegacyJsonIfNeeded: () => void }, 'migrateLegacyJsonIfNeeded')
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
      });

    expect(() => new ProductSqliteEngine(dataDir, { debounceMs: 0 })).toThrow(/database or disk is full/);
    expect(migrateSpy).toHaveBeenCalledTimes(1);
    expect(readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'))).toHaveLength(1);
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(markerPath)).toBe(true);

    // Confirm the newly created DB is readable (will not re-enter corruption branch) and has no legacy_json_migrated row yet.
    const rawCheck = new sqlite.DatabaseSync(dbPath);
    const migratedBeforeRestart = rawCheck.prepare("SELECT v FROM kv_store WHERE k = 'legacy_json_migrated'").get();
    rawCheck.close();
    expect(migratedBeforeRestart).toBeUndefined();

    // 4. Restart after disk space recovers: must detect pending recovery, skip stale legacy JSON,
    //    persist legacy_json_migrated = 'skipped', and clear the recovery-pending marker.
    migrateSpy.mockRestore();
    const recovered = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    expect(readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'))).toHaveLength(1);
    expect(existsSync(markerPath)).toBe(false);
    expect(recovered.listSessionMeta(true)).toHaveLength(0);
    expect(recovered.getKvJson('settings')).toBeNull();
    expect(recovered.getKvJson('skills')).toBeNull();
    expect(recovered.listCheckpointsMeta()).toHaveLength(0);
    expect(existsSync(join(dataDir, 'sessions', 'sess_interrupted_recovery.json'))).toBe(true);
    recovered.close();

    // 5. Subsequent normal restart remains clean.
    const restarted = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(() => { restarted.close(); });
    expect(restarted.listSessionMeta(true)).toHaveLength(0);
    expect(restarted.getKvJson('settings')).toBeNull();
  });

  it('persists recovery intent when ProductStore B-tree quarantine succeeds but reopen fails before persisting migration marker', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-store-interrupted-recovery-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const legacySession = {
      sessionId: 'sess_store_interrupted',
      title: 'Stale Store Interrupted Session',
      pinned: false,
      archived: false,
      workspaceLabel: 'legacy-ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      todos: [],
      entries: [],
    };
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeFileSync(join(dataDir, 'sessions', 'sess_store_interrupted.json'), JSON.stringify(legacySession), 'utf8');
    writeFileSync(
      join(dataDir, 'product-settings.json'),
      JSON.stringify({ startInstruction: 'stale-store-interrupted' }),
      'utf8',
    );

    const seedStore = new ProductStore({ dataDir });
    seedStore.deleteSession('sess_store_interrupted');
    seedStore.createSession({ title: 'Live leaf session' });
    await seedStore.flush();
    seedStore.close();

    const dbPath = join(dataDir, 'osmat-product.db');
    const markerPath = getSqliteRecoveryMarkerPath(dbPath);
    const inspectDb = new sqlite.DatabaseSync(dbPath);
    const pageSize = Number(inspectDb.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
    const sessionsRootPage = Number(
      inspectDb.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()?.rootpage ?? 0,
    );
    inspectDb.close();

    const fd = openSync(dbPath, 'r+');
    try {
      writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (sessionsRootPage - 1) * pageSize);
    } finally {
      closeSync(fd);
    }
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // First ProductSqliteEngine open succeeds (kv_store intact); ProductStore hits B-tree corruption,
    // quarantines DB, and reopen fails with SQLITE_FULL before legacy_json_migrated is written.
    const realMigrate = (ProductSqliteEngine.prototype as unknown as {
      migrateLegacyJsonIfNeeded: (maxCheckpoints: number, skip?: boolean) => void;
    }).migrateLegacyJsonIfNeeded;
    let migrateCalls = 0;
    const migrateSpy = vi
      .spyOn(ProductSqliteEngine.prototype as unknown as {
        migrateLegacyJsonIfNeeded: (maxCheckpoints: number, skip?: boolean) => void;
      }, 'migrateLegacyJsonIfNeeded')
      .mockImplementation(function (this: ProductSqliteEngine, maxCheckpoints: number, skip?: boolean) {
        migrateCalls += 1;
        if (migrateCalls === 2) {
          throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
        }
        return realMigrate.call(this, maxCheckpoints, skip);
      });

    expect(() => new ProductStore({ dataDir })).toThrow(/database or disk is full/);
    expect(readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'))).toHaveLength(1);
    expect(existsSync(markerPath)).toBe(true);

    // Next startup must observe the recovery-pending marker and refuse stale legacy JSON import.
    migrateSpy.mockRestore();
    const recoveredStore = new ProductStore({ dataDir });
    cleanups.push(() => { recoveredStore.close(); });
    expect(existsSync(markerPath)).toBe(false);
    expect(recoveredStore.listSessions()).toHaveLength(0);
    expect(recoveredStore.getSettings().startInstruction).not.toBe('stale-store-interrupted');
    expect(readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'))).toHaveLength(1);
  });

  it('closes sqlite handle without quarantining when ProductStore startup read hits a non-corruption error', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-store-noncorrupt-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const closeSpy = vi.spyOn(ProductSqliteEngine.prototype, 'close');
    vi.spyOn(ProductSqliteEngine.prototype, 'listSessionMeta').mockImplementation(() => {
      throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
    });

    expect(() => new ProductStore({ dataDir })).toThrow(/database or disk is full/);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(readdirSync(dataDir).filter((f) => f.includes('.corrupt.'))).toHaveLength(0);
  });

  it('rejects newer incompatible user_version without quarantining the database', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-future-ver-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const dbPath = join(dataDir, 'osmat-product.db');
    const rawDb = new sqlite.DatabaseSync(dbPath);
    rawDb.exec('PRAGMA user_version = 99;');
    rawDb.close();

    expect(() => new ProductSqliteEngine(dataDir, { debounceMs: 0 })).toThrow(
      /Incompatible Osmat SQLite schema version 99/,
    );
    expect(existsSync(dbPath)).toBe(true);
    expect(readdirSync(dataDir).filter((f) => f.includes('.corrupt.'))).toHaveLength(0);
  });

  it('preserves the original root error when ROLLBACK fails on an auto-aborted transaction', () => {
    const rootError = Object.assign(new Error('disk I/O error during schema DDL'), { errcode: 10 });
    const fakeDb: SqliteDatabaseLike = {
      exec(sql: string) {
        if (sql.includes('CREATE TABLE')) throw rootError;
        if (sql === 'ROLLBACK') throw new Error('cannot rollback - no transaction is active');
      },
      prepare(sql: string) {
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => (sql.includes('PRAGMA user_version') ? { user_version: 0 } : undefined),
          all: () => [],
        };
      },
      close() {},
    };

    expect(() => initProductSqliteSchema(fakeDb)).toThrow('disk I/O error during schema DDL');
  });

  it('shuts down cleanly on EADDRINUSE and exits with code 1 in CLI mode', async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      blocker.once('error', rejectListen);
      blocker.listen(0, '127.0.0.1', () => resolveListen());
    });
    cleanups.push(() => new Promise<void>((res) => blocker.close(() => res())));
    const addr = blocker.address();
    const busyPort = typeof addr === 'object' && addr ? addr.port : 0;
    expect(busyPort).toBeGreaterThan(0);

    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-eaddrinuse-'));
    const wsDir = join(dataDir, 'ws');
    mkdirSync(wsDir, { recursive: true });
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const hub = createOsmatServer({ port: busyPort, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    await expect(hub.start(busyPort, '127.0.0.1')).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await expect(hub.shutdown()).resolves.toBeUndefined();

    // When compiled server dist exists (e.g. during npm run verify after typecheck), also verify CLI exit behavior.
    const distEntry = resolve(process.cwd(), 'apps/server/dist/index.js');
    if (existsSync(distEntry)) {
      const cliDataDir = await mkdtemp(join(tmpdir(), 'osmat-cli-eaddrinuse-'));
      cleanups.push(() => rm(cliDataDir, { recursive: true, force: true }));

      const result = await new Promise<{ code: number | null; stderr: string }>((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, [distEntry], {
          env: {
            ...process.env,
            HOST: '127.0.0.1',
            PORT: String(busyPort),
            OSMAT_DATA_DIR: cliDataDir,
            OSMAT_DISABLE_ACP_PLUGIN_SYNC: '1',
            OSMAT_AUTO_START_RUNNER: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.once('error', rejectRun);
        child.once('exit', (code) => resolveRun({ code, stderr }));
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('[osmat-hub] Failed to start server');
      expect(result.stderr).toContain('EADDRINUSE');
      expect(result.stderr).not.toContain('UnhandledPromiseRejection');
    }
  });
});

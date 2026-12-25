import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, closeSync, writeSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer, ProductStore } from '../src/index.js';
import {
  isCorruptSqliteError,
  ProductSqliteEngine,
  tryLoadNodeSqlite,
} from '../src/product-sqlite.js';
import {
  initProductSqliteSchema,
  type SqliteDatabaseLike,
} from '../src/product-sqlite-schema.js';

describe('SQLite corruption quarantine and server startup recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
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

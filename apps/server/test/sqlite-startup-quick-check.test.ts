/**
 * Regression suite for clean-shutdown gating of SQLite startup `PRAGMA quick_check(1)`.
 * Verifies:
 * 1. Cleanly closed > 2 MiB databases skip `PRAGMA quick_check(1)` on reopen and consume `.clean`.
 * 2. Small (<= 2 MiB), ungracefully closed, WAL-pending, recovery-pending, or externally modified
 *    databases always run `PRAGMA quick_check(1)` and quarantine corruption.
 * 3. `closeSqliteWithWalTruncate` and `ProductSqliteEngine.closeWithoutCheckpoint` clear `.clean`
 *    when WAL truncation fails or is skipped.
 * Author: Tanner
 */
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import {
  closeSqliteWithWalTruncate,
  openSqliteWithCorruptRecovery,
  type NodeSqliteModule,
  type SqliteDatabaseLike,
} from '../src/product-sqlite-schema.js';
import {
  clearCleanSqliteClose,
  markCleanSqliteClose,
  QUICK_CHECK_SKIP_MIN_BYTES,
  runStartupQuickCheckIfNeeded,
} from '../src/sqlite-quick-check.js';

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function createFakeDb(onQuickCheck: () => { quick_check: string } = () => ({ quick_check: 'ok' })): {
  db: SqliteDatabaseLike;
  quickChecks: number[];
  execs: string[];
} {
  const quickChecks: number[] = [];
  const execs: string[] = [];
  const db: SqliteDatabaseLike = {
    exec(sql: string) {
      execs.push(sql);
    },
    prepare(sql: string) {
      return {
        run: () => ({}),
        get: () => {
          if (sql === 'PRAGMA quick_check(1)') {
            quickChecks.push(quickChecks.length + 1);
            return onQuickCheck();
          }
          return undefined;
        },
        all: () => [],
      };
    },
    close() {},
  };
  return { db, quickChecks, execs };
}

function seedLargeProductDb(dataDir: string): string {
  const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0, skipLegacyMigration: true });
  const now = '2026-12-27T00:00:00.000Z';
  const payload = 'a'.repeat(16_384);
  for (let i = 0; i < 64; i += 1) {
    engine.scheduleCreateSession({
      sessionId: `sess_large_${String(i).padStart(3, '0')}`,
      title: `Large DB Session ${i}`,
      pinned: false,
      archived: false,
      workspaceLabel: 'osmat',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      createdAt: now,
      updatedAt: now,
      todos: [],
      entries: [
        {
          id: `e_${i}_0`,
          parentId: null,
          timestamp: now,
          kind: 'user',
          harnessMode: 'pi-sovereign',
          content: `${i}-user-${payload}`,
        },
        {
          id: `e_${i}_1`,
          parentId: `e_${i}_0`,
          timestamp: now,
          kind: 'assistant',
          harnessMode: 'pi-sovereign',
          content: `${i}-assistant-${payload}`,
        },
      ],
    });
  }
  engine.flushSync();
  engine.close();
  expect(statSync(engine.dbPath).size).toBeGreaterThan(QUICK_CHECK_SKIP_MIN_BYTES);
  return engine.dbPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore transient cleanup errors */ }
  }
});

describe('SQLite startup PRAGMA quick_check(1) clean-shutdown gating', () => {
  it('does not overwrite an existing marker linked to another file', () => {
    const dbPath = join(makeTempDir('sqlite-marker-'), 'test.db');
    writeFileSync(dbPath, 'untouched');
    linkSync(dbPath, `${dbPath}.clean`);
    markCleanSqliteClose(dbPath);
    expect(readFileSync(dbPath, 'utf8')).toBe('untouched');
    expect(runStartupQuickCheckIfNeeded(createFakeDb().db, dbPath)).toBe(true);
  });

  it('skips quick_check on a cleanly closed > 2 MiB database and deletes .clean immediately on open', () => {
    const dir = makeTempDir('osmat-qc-skip-');
    const dbPath = join(dir, 'large.db');
    writeFileSync(dbPath, Buffer.alloc(QUICK_CHECK_SKIP_MIN_BYTES + 4096, 0x41));

    const fake1 = createFakeDb();
    closeSqliteWithWalTruncate(fake1.db, dbPath);
    expect(existsSync(`${dbPath}.clean`)).toBe(true);

    let quickCheckCount = 0;
    const fakeSqlite: NodeSqliteModule = {
      DatabaseSync: class implements SqliteDatabaseLike {
        exec() {}
        prepare(sql: string) {
          return {
            run: () => ({}),
            get: () => {
              if (sql === 'PRAGMA quick_check(1)') {
                quickCheckCount += 1;
                return { quick_check: 'ok' };
              }
              return undefined;
            },
            all: () => [],
          };
        }
        close() {}
      } as unknown as NodeSqliteModule['DatabaseSync'],
    };

    // First reopen after clean close skips quick_check and consumes .clean
    const reopened = openSqliteWithCorruptRecovery({
      sqlite: fakeSqlite,
      dbPath,
      label: 'LargeCleanTest',
      init: () => {},
    });
    expect(quickCheckCount).toBe(0);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);

    // Simulating a crash (no closeSqliteWithWalTruncate): next open must run quick_check
    reopened.close();
    const afterCrash = openSqliteWithCorruptRecovery({
      sqlite: fakeSqlite,
      dbPath,
      label: 'LargeCleanTest',
      init: () => {},
    });
    expect(quickCheckCount).toBe(1);
    afterCrash.close();
  });

  it('always runs quick_check for databases <= 2 MiB even with a matching .clean marker', () => {
    const dir = makeTempDir('osmat-qc-small-');
    const dbPath = join(dir, 'small.db');
    writeFileSync(dbPath, Buffer.alloc(QUICK_CHECK_SKIP_MIN_BYTES, 0x42));
    markCleanSqliteClose(dbPath);
    expect(existsSync(`${dbPath}.clean`)).toBe(true);

    const fake = createFakeDb();
    const ran = runStartupQuickCheckIfNeeded(fake.db, dbPath);
    expect(ran).toBe(true);
    expect(fake.quickChecks).toHaveLength(1);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);
  });

  it('forces quick_check when -wal is non-empty, recoveryPending is true, or stat mismatches', () => {
    const dir = makeTempDir('osmat-qc-fallback-');
    const dbPath = join(dir, 'large.db');
    writeFileSync(dbPath, Buffer.alloc(QUICK_CHECK_SKIP_MIN_BYTES + 8192, 0x43));

    // 1. Non-empty -wal forces quick_check even when .clean matches
    markCleanSqliteClose(dbPath);
    writeFileSync(`${dbPath}-wal`, Buffer.from('pending-wal-frame'));
    const fakeWal = createFakeDb();
    expect(runStartupQuickCheckIfNeeded(fakeWal.db, dbPath)).toBe(true);
    expect(fakeWal.quickChecks).toHaveLength(1);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);

    // markCleanSqliteClose also refuses to write .clean while -wal is non-empty
    markCleanSqliteClose(dbPath);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);
    rmSync(`${dbPath}-wal`, { force: true });

    // 2. recoveryPending forces quick_check even when .clean matches
    markCleanSqliteClose(dbPath);
    const fakeRecovery = createFakeDb();
    expect(runStartupQuickCheckIfNeeded(fakeRecovery.db, dbPath, { recoveryPending: true })).toBe(true);
    expect(fakeRecovery.quickChecks).toHaveLength(1);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);

    // 3. External mtime modification invalidates .clean and runs quick_check
    markCleanSqliteClose(dbPath);
    const st = statSync(dbPath);
    const bumped = new Date(st.mtimeMs + 2000);
    utimesSync(dbPath, bumped, bumped);
    const fakeMtime = createFakeDb();
    expect(runStartupQuickCheckIfNeeded(fakeMtime.db, dbPath)).toBe(true);
    expect(fakeMtime.quickChecks).toHaveLength(1);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);
  });

  it('omits and clears .clean when wal_checkpoint(TRUNCATE) fails during closeSqliteWithWalTruncate', () => {
    const dir = makeTempDir('osmat-qc-wal-fail-');
    const dbPath = join(dir, 'large.db');
    writeFileSync(dbPath, Buffer.alloc(QUICK_CHECK_SKIP_MIN_BYTES + 4096, 0x44));
    markCleanSqliteClose(dbPath);
    expect(existsSync(`${dbPath}.clean`)).toBe(true);

    let closed = false;
    const failingDb: SqliteDatabaseLike = {
      exec() {
        throw new Error('SQLITE_BUSY');
      },
      prepare() {
        return { run: () => ({}), get: () => undefined, all: () => [] };
      },
      close() {
        closed = true;
      },
    };
    closeSqliteWithWalTruncate(failingDb, dbPath);
    expect(closed).toBe(true);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);
  });

  it('quarantines externally corrupted > 2 MiB ProductSqliteEngine DB even after prior clean close', () => {
    if (!tryLoadNodeSqlite()) return;
    const dir = makeTempDir('osmat-qc-product-corrupt-');
    const dbPath = seedLargeProductDb(dir);
    expect(existsSync(`${dbPath}.clean`)).toBe(true);

    // Externally corrupt an allocated B-tree page (page 2, avoiding unallocated freelist tail pages; same size, updated mtime)
    const raw = Buffer.from(readFileSync(dbPath));
    raw.fill(0xff, 4096, 8192);
    writeFileSync(dbPath, raw);
    const st = statSync(dbPath);
    const bumped = new Date(st.mtimeMs + 1000);
    utimesSync(dbPath, bumped, bumped);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recovered = new ProductSqliteEngine(dir, { debounceMs: 0, skipLegacyMigration: true });
    try {
      const backups = readdirSync(dir).filter((f) => f.startsWith('osmat-product.db.corrupt.'));
      expect(backups).toHaveLength(1);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('[ProductSqliteEngine] Quarantined corrupt SQLite database'));
      expect(recovered.listSessionMeta(true)).toEqual([]);
      expect(existsSync(`${dbPath}.clean`)).toBe(false);
    } finally {
      recovered.closeWithoutCheckpoint();
      expect(existsSync(`${dbPath}.clean`)).toBe(false);
    }
  });

  it('consumes .clean on ProductSqliteEngine open and recreates it on clean close', () => {
    if (!tryLoadNodeSqlite()) return;
    const dir = makeTempDir('osmat-qc-product-clean-');
    const dbPath = seedLargeProductDb(dir);
    expect(existsSync(`${dbPath}.clean`)).toBe(true);

    const engine = new ProductSqliteEngine(dir, { debounceMs: 0, skipLegacyMigration: true });
    expect(existsSync(`${dbPath}.clean`)).toBe(false);
    expect(engine.listSessionMeta(true)).toHaveLength(64);

    engine.close();
    expect(existsSync(`${dbPath}.clean`)).toBe(true);

    clearCleanSqliteClose(dbPath);
    expect(existsSync(`${dbPath}.clean`)).toBe(false);
  });
});

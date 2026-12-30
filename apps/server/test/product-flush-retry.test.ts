/**
 * Regression suite for re-arming background retries on failed server flushes.
 * Covers:
 * 1. ProductSqliteEngine.flushBeforeRead() / flushSync() re-arming bounded retries on SQLITE_BUSY
 * 2. MAX_TRANSIENT_RETRIES cap and non-transient error non-retry behavior
 * 3. ProductSqliteEngine.close() / closeWithoutCheckpoint() timer cleanup when locked
 * 4. ProductStoreAsyncWriter.flush() re-arming retryTimer on transient I/O errors
 * 5. Concurrent flush() / background drain sharing without double-counting consecutiveFailures
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import type { SqliteDatabaseLike } from '../src/product-sqlite-schema.js';
import { ProductStoreAsyncWriter, safeFileSlug } from '../src/product-store-io.js';

type SqliteEngineInternals = {
  db: SqliteDatabaseLike;
  pendingOps: Array<{ label: string; run: () => void }>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  transientRetryCount: number;
};

type AsyncSchedulerInternals = {
  debounceTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  drainPromise: Promise<void> | null;
  consecutiveFailures: number;
};

type AsyncWriterInternals = {
  scheduler: AsyncSchedulerInternals;
  dirtySettings: boolean;
  dirtySessionIds: Set<string>;
};

const cleanupDirs: string[] = [];
const openEngines: ProductSqliteEngine[] = [];
const openHandles: SqliteDatabaseLike[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeSession(sessionId: string, title: string): PersistentChatSession {
  const now = new Date().toISOString();
  return {
    sessionId,
    title,
    pinned: false,
    archived: false,
    workspaceLabel: 'osmat',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: now,
    updatedAt: now,
    entries: [],
    todos: [],
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  expect(predicate()).toBe(true);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (openHandles.length > 0) {
    const h = openHandles.pop()!;
    try { h.exec('ROLLBACK'); } catch { /* ignore */ }
    try { h.close(); } catch { /* ignore */ }
  }
  while (openEngines.length > 0) {
    const e = openEngines.pop()!;
    try { e.closeWithoutCheckpoint(); } catch { /* ignore */ }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('ProductSqliteEngine failed flush retry re-arming', () => {
  const sqlite = tryLoadNodeSqlite();

  it.skipIf(!sqlite)('re-arms background retry after SQLITE_BUSY during flushBeforeRead() and persists once unlocked', async () => {
    const dataDir = makeTempDir('osmat-sqlite-busy-read-');
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 10, skipLegacyMigration: true });
    openEngines.push(engine);
    const internals = engine as unknown as SqliteEngineInternals;
    internals.db.exec('PRAGMA busy_timeout = 0');

    // Hold an exclusive write lock from a second connection
    const blocker = new sqlite!.DatabaseSync(engine.dbPath);
    openHandles.push(blocker);
    blocker.exec('BEGIN EXCLUSIVE');

    engine.setKvJson('retry_key', { ok: true, seq: 1 });
    expect(internals.pendingOps).toHaveLength(1);

    // Read triggers flushBeforeRead() -> flushSync() -> throws SQLITE_BUSY
    expect(() => engine.getKvJson('retry_key')).toThrow(/SQLITE_BUSY|database is locked|locked/i);

    // Pending op must be restored and retry timer must be re-armed (count = 1)
    expect(internals.pendingOps).toHaveLength(1);
    expect(internals.flushTimer).not.toBeNull();
    expect(internals.transientRetryCount).toBe(1);

    // Release the lock; background retry should persist without another explicit call
    blocker.exec('COMMIT');
    blocker.close();
    openHandles.pop();

    await waitUntil(() => internals.pendingOps.length === 0, 1_500);
    expect(internals.transientRetryCount).toBe(0);
    expect(engine.getKvJson<{ ok: boolean; seq: number }>('retry_key')).toEqual({ ok: true, seq: 1 });
  });

  it.skipIf(!sqlite)('respects MAX_TRANSIENT_RETRIES without double-counting and does not retry non-transient errors', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const dataDir = makeTempDir('osmat-sqlite-max-retry-');
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 10, skipLegacyMigration: true });
    openEngines.push(engine);
    const internals = engine as unknown as SqliteEngineInternals;
    internals.db.exec('PRAGMA busy_timeout = 0');

    const blocker = new sqlite!.DatabaseSync(engine.dbPath);
    openHandles.push(blocker);
    blocker.exec('BEGIN EXCLUSIVE');

    engine.setKvJson('bounded_key', { v: 1 });

    // 1st failure via explicit flushSync(): retryCount -> 1, timer armed (25ms)
    expect(() => engine.flushSync()).toThrow(/SQLITE_BUSY|database is locked|locked/i);
    expect(internals.transientRetryCount).toBe(1);
    expect(internals.flushTimer).not.toBeNull();

    // Advance through retries 2..8 (backoffs: 25, 50, 100, 200, 400, 800, 1600, 2000ms)
    const delays = [25, 50, 100, 200, 400, 800, 1600, 2000];
    for (let idx = 0; idx < delays.length; idx += 1) {
      await vi.advanceTimersByTimeAsync(delays[idx]!);
      const expectedCount = idx + 2;
      expect(internals.transientRetryCount).toBe(expectedCount);
      if (expectedCount <= 8) {
        expect(internals.flushTimer).not.toBeNull();
      } else {
        // 9th failure (> MAX_TRANSIENT_RETRIES = 8) stops scheduling retries
        expect(internals.flushTimer).toBeNull();
      }
    }
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toContain('Stopped background flush retries after 8');
    expect(internals.pendingOps).toHaveLength(1);

    blocker.exec('COMMIT');
    blocker.close();
    openHandles.pop();

    // Non-transient error must NOT arm flushTimer
    const origExec = internals.db.exec.bind(internals.db);
    vi.spyOn(internals.db, 'exec').mockImplementation((sql: string) => {
      if (sql === 'BEGIN IMMEDIATE') {
        const ioErr = Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { errcode: 10 });
        throw ioErr;
      }
      return origExec(sql);
    });
    expect(() => engine.flushSync()).toThrow(/SQLITE_IOERR/);
    expect(internals.flushTimer).toBeNull();
  });

  it.skipIf(!sqlite)('clears any armed retry timer on close() and closeWithoutCheckpoint()', () => {
    const dataDir = makeTempDir('osmat-sqlite-close-timer-');
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 10, skipLegacyMigration: true });
    openEngines.push(engine);
    const internals = engine as unknown as SqliteEngineInternals;
    internals.db.exec('PRAGMA busy_timeout = 0');

    const blocker = new sqlite!.DatabaseSync(engine.dbPath);
    openHandles.push(blocker);
    blocker.exec('BEGIN EXCLUSIVE');

    engine.setKvJson('close_key', { v: 1 });
    // close() calls flushSync() -> SQLITE_BUSY -> arms retry timer -> catches -> sets closed=true -> must clear timer
    engine.close();
    expect(internals.flushTimer).toBeNull();

    blocker.exec('COMMIT');
    blocker.close();
    openHandles.pop();

    // Also verify closeWithoutCheckpoint() clears pending debounce timer
    const dataDir2 = makeTempDir('osmat-sqlite-close-nocheck-');
    const engine2 = new ProductSqliteEngine(dataDir2, { debounceMs: 500, skipLegacyMigration: true });
    openEngines.push(engine2);
    const internals2 = engine2 as unknown as SqliteEngineInternals;
    engine2.setKvJson('nocheck_key', { v: 2 });
    expect(internals2.flushTimer).not.toBeNull();
    engine2.closeWithoutCheckpoint();
    expect(internals2.flushTimer).toBeNull();
  });
});

describe('ProductStoreAsyncWriter failed flush retry re-arming', () => {
  it('re-arms retryTimer when explicit flush() fails with ENOTDIR and persists after blocker is cleared', async () => {
    const dir = makeTempDir('osmat-writer-flush-enotdir-');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let session = makeSession('s-flush-enotdir', 'v1');
    const writer = new ProductStoreAsyncWriter(
      dir,
      {
        getSession: (id) => (id === session.sessionId ? session : undefined),
        getCheckpoint: () => undefined,
        getAllCheckpoints: () => [],
        getSettings: () => ({ theme: 'dark' }),
        getSkills: () => [],
      },
      15,
    );
    const internals = writer as unknown as AsyncWriterInternals;
    const sessionsDir = join(dir, 'sessions');
    const sessionPath = join(sessionsDir, `${safeFileSlug(session.sessionId)}.json`);

    writer.markSessionDirty(session.sessionId);
    await writer.flush();
    expect(JSON.parse(readFileSync(sessionPath, 'utf8')).title).toBe('v1');

    // Replace sessions/ with a regular file so explicit flush() fails with ENOTDIR
    rmSync(sessionsDir, { recursive: true, force: true });
    writeFileSync(sessionsDir, 'blocker', 'utf8');

    session = makeSession('s-flush-enotdir', 'v2-after-flush-enotdir');
    writer.markSessionDirty(session.sessionId);

    await expect(writer.flush()).rejects.toMatchObject({ code: 'ENOTDIR' });

    // Dirty state must remain queued and retryTimer must be armed
    expect(internals.dirtySessionIds.has(session.sessionId)).toBe(true);
    expect(internals.scheduler.retryTimer).not.toBeNull();
    expect(internals.scheduler.consecutiveFailures).toBe(1);

    // Restore sessions/ directory; background retry must persist without another flush()
    rmSync(sessionsDir, { force: true });
    mkdirSync(sessionsDir, { recursive: true });

    await waitUntil(() => {
      if (internals.scheduler.drainPromise !== null || !existsSync(sessionPath)) return false;
      try {
        return JSON.parse(readFileSync(sessionPath, 'utf8')).title === 'v2-after-flush-enotdir';
      } catch {
        return false;
      }
    });

    expect(internals.scheduler.consecutiveFailures).toBe(0);
    expect(internals.scheduler.retryTimer).toBeNull();
  });

  it('does not double-count consecutiveFailures on concurrent flush() calls or when awaiting a background drain', async () => {
    const dir = makeTempDir('osmat-writer-concurrent-flush-');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const session = makeSession('s-concurrent', 'v1');
    let joinNextDrain = false;
    let resolveJoinedFlush: ((promise: Promise<void>) => void) | null = null;
    const writer = new ProductStoreAsyncWriter(
      dir,
      {
        getSession: (id) => {
          if (joinNextDrain) {
            joinNextDrain = false;
            expect(internals.scheduler.drainPromise).not.toBeNull();
            resolveJoinedFlush?.(writer.flush());
          }
          return id === session.sessionId ? session : undefined;
        },
        getCheckpoint: () => undefined,
        getAllCheckpoints: () => [],
        getSettings: () => ({}),
        getSkills: () => [],
      },
      20,
    );
    const internals = writer as unknown as AsyncWriterInternals;
    const sessionsDir = join(dir, 'sessions');

    // Seed dirsEnsured = true
    writer.markSessionDirty(session.sessionId);
    await writer.flush();

    // Inject ENOTDIR blocker
    rmSync(sessionsDir, { recursive: true, force: true });
    writeFileSync(sessionsDir, 'blocker', 'utf8');

    // Case 1: Two concurrent flush() calls share one drainPromise -> consecutiveFailures === 1
    writer.markSessionDirty(session.sessionId);
    const [r1, r2] = await Promise.allSettled([writer.flush(), writer.flush()]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect(internals.scheduler.consecutiveFailures).toBe(1);
    expect(internals.scheduler.retryTimer).not.toBeNull();

    // Clear retryTimer and test Case 2: flush() joins an in-flight triggerBackgroundDrain()
    if (internals.scheduler.retryTimer) {
      clearTimeout(internals.scheduler.retryTimer);
      internals.scheduler.retryTimer = null;
    }
    internals.scheduler.consecutiveFailures = 0;

    // Schedule debounced background drain and deterministically join it once it enters drainLoop()
    const joinedFlush = new Promise<void>((resolve) => {
      resolveJoinedFlush = resolve;
    });
    joinNextDrain = true;
    writer.markSessionDirty(session.sessionId);
    await expect(joinedFlush).rejects.toMatchObject({ code: 'ENOTDIR' });
    await waitUntil(() => internals.scheduler.retryTimer !== null, 2_000, 5);
    expect(internals.scheduler.consecutiveFailures).toBe(1);
    expect(internals.scheduler.retryTimer).not.toBeNull();

    // Clean up pending timer before afterEach
    if (internals.scheduler.retryTimer) {
      clearTimeout(internals.scheduler.retryTimer);
      internals.scheduler.retryTimer = null;
    }
  });
});

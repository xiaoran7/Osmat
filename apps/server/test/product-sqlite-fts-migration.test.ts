import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';

type InternalSqlite = {
  db: { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>>; get: (...args: unknown[]) => Record<string, unknown> | undefined } };
  stSearchLike: { all: (...args: unknown[]) => Array<Record<string, unknown>> };
};

const makeSqliteSession = (
  sessionId: string,
  title: string,
  updatedAt: string,
  entries: Array<{ id: string; content: string }> = [],
) => ({
  sessionId,
  title,
  pinned: false,
  archived: false,
  workspaceLabel: 'ws',
  modelId: 'openai/gpt-5.4',
  harnessMode: 'auto' as const,
  executionPlane: 'hybrid-auto' as const,
  createdAt: updatedAt,
  updatedAt,
  todos: [],
  entries: entries.map((e, idx) => ({
    id: e.id,
    parentId: idx === 0 ? null : entries[idx - 1]!.id,
    timestamp: updatedAt,
    kind: 'user' as const,
    harnessMode: 'pi-sovereign' as const,
    content: e.content,
  })),
});

describe('ProductSqliteEngine FTS5 pagination & one-time index repair migrations', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('returns empty FTS5 pages directly across offsets without falling through to LIKE', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-fts-page-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });
    engine.scheduleCreateSession(makeSqliteSession('sess_fts_1', 'Alpha token hit', '2026-12-12T00:00:01Z'));
    engine.scheduleCreateSession(makeSqliteSession('sess_fts_2', 'Second alpha hit', '2026-12-12T00:00:02Z'));
    engine.scheduleCreateSession(makeSqliteSession('sess_midword', 'prealphapost substring only', '2026-12-12T00:00:03Z'));
    engine.flushSync();

    const internal = engine as unknown as InternalSqlite;
    const likeSpy = vi.spyOn(internal.stSearchLike, 'all');
    expect(engine.searchSessions('alpha', 1, 0).map((h) => h.sessionId)).toEqual(['sess_fts_2']);
    expect(engine.searchSessions('alpha', 1, 1).map((h) => h.sessionId)).toEqual(['sess_fts_1']);
    expect(engine.searchSessions('alpha', 1, 5)).toEqual([]);
    expect(likeSpy).not.toHaveBeenCalled();
    likeSpy.mockRestore();
  });

  it('clears stale title mappings and backfills session_fts when upgrading from user_version=3', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-v3-upgrade-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine1 = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    engine1.scheduleCreateSession(makeSqliteSession('sess_pre_v3', '升级前标题检索词', '2026-12-12T00:00:01Z', [
      { id: 'e_pre_1', content: '升级前正文关键词 AlphaBeta' },
      { id: 'e_pre_empty', content: '' },
    ]));
    engine1.scheduleCreateSession(makeSqliteSession('sess_pre_blank', '', '2026-12-12T00:00:03Z'));
    engine1.flushSync();
    engine1.close();

    const rawDb = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    rawDb.exec('PRAGMA user_version = 3;');
    rawDb.close();

    const engine2 = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine2.close(); });
    engine2.scheduleCreateSession(makeSqliteSession('sess_post_v8', '升级后标题检索词', '2026-12-12T00:00:04Z', [
      { id: 'e_post_1', content: '升级后正文关键词 AlphaBeta' },
    ]));
    engine2.flushSync();

    const internal = engine2 as unknown as InternalSqlite;
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(8);
    const titleMaps = internal.db.prepare('SELECT session_id, fts_rowid FROM session_title_fts_map ORDER BY session_id ASC').all();
    expect(titleMaps.map((r) => r.session_id)).toEqual(['sess_post_v8', 'sess_pre_v3']);
    expect(titleMaps.every((r) => Number(r.fts_rowid) < 0)).toBe(true);

    const likeSpy = vi.spyOn(internal.stSearchLike, 'all');
    expect(engine2.searchSessions('升级前标题检索词', 10).map((h) => h.sessionId)).toEqual(['sess_pre_v3']);
    expect(engine2.searchSessions('AlphaBeta', 10).map((h) => h.sessionId)).toEqual(['sess_post_v8', 'sess_pre_v3']);
    expect(likeSpy).not.toHaveBeenCalled();
    likeSpy.mockRestore();
  });

  it('repairs existing v7 databases that have new FTS rows but are missing legacy sessions, once, while keeping out-of-bounds pages empty', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-v7-repair-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    // Seed both a legacy session and a post-v7 session, then simulate an old v1..v3 -> v7 DB where
    // session_fts already has the newer v7 session indexed while the legacy session is missing from FTS.
    const seedEngine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    seedEngine.scheduleCreateSession(makeSqliteSession('sess_legacy', '旧版遗留标题', '2026-12-12T00:00:01Z', [
      { id: 'e_legacy_1', content: '旧版遗留正文 SharedToken' },
    ]));
    seedEngine.scheduleCreateSession(makeSqliteSession('sess_v7_new', '新版已建索引标题', '2026-12-12T00:00:02Z', [
      { id: 'e_v7_1', content: '新版已建索引正文 SharedToken' },
    ]));
    seedEngine.scheduleCreateSession(makeSqliteSession('sess_midword', 'preSharedTokenpost', '2026-12-12T00:00:03Z'));
    seedEngine.flushSync();
    seedEngine.close();

    const dbPath = join(dataDir, 'osmat-product.db');
    const rawDb = new sqliteMod.DatabaseSync(dbPath);
    rawDb.exec("DELETE FROM session_fts WHERE session_id = 'sess_legacy';");
    rawDb.exec('PRAGMA user_version = 7;');
    expect(rawDb.prepare("SELECT count(*) AS cnt FROM session_fts WHERE session_id = 'sess_legacy'").get()?.cnt).toBe(0);
    expect(Number(rawDb.prepare("SELECT count(*) AS cnt FROM session_fts WHERE session_id = 'sess_v7_new'").get()?.cnt)).toBeGreaterThan(0);
    rawDb.close();

    const repaired = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    const internal = repaired as unknown as InternalSqlite;
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(8);

    const likeSpy = vi.spyOn(internal.stSearchLike, 'all');
    expect(repaired.searchSessions('旧版遗留标题', 10).map((h) => h.sessionId)).toEqual(['sess_legacy']);
    expect(repaired.searchSessions('新版已建索引标题', 10).map((h) => h.sessionId)).toEqual(['sess_v7_new']);
    expect(repaired.searchSessions('SharedToken', 1, 0).map((h) => h.sessionId)).toEqual(['sess_v7_new']);
    expect(repaired.searchSessions('SharedToken', 1, 1).map((h) => h.sessionId)).toEqual(['sess_legacy']);
    expect(repaired.searchSessions('SharedToken', 1, 2)).toEqual([]);
    expect(repaired.searchSessions('SharedToken', 1, 10)).toEqual([]);
    expect(likeSpy).not.toHaveBeenCalled();
    likeSpy.mockRestore();

    const ftsCountAfterRepair = Number(internal.db.prepare('SELECT count(*) AS cnt FROM session_fts').get()?.cnt);
    expect(ftsCountAfterRepair).toBe(5); // 3 titles + 2 entries, zero duplicates
    const titleMapsFirst = internal.db.prepare('SELECT session_id, fts_rowid FROM session_title_fts_map ORDER BY session_id ASC').all();
    expect(titleMapsFirst.map((r) => r.session_id)).toEqual(['sess_legacy', 'sess_midword', 'sess_v7_new']);
    repaired.close();

    // Reopening the upgraded v8 database must NOT rebuild again (one-time repair)
    const reopened = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { reopened.close(); });
    const reopenedInternal = reopened as unknown as InternalSqlite;
    const titleMapsSecond = reopenedInternal.db.prepare('SELECT session_id, fts_rowid FROM session_title_fts_map ORDER BY session_id ASC').all();
    expect(titleMapsSecond).toEqual(titleMapsFirst);
    expect(reopened.searchSessions('旧版遗留标题', 10).map((h) => h.sessionId)).toEqual(['sess_legacy']);
    expect(reopened.searchSessions('SharedToken', 1, 5)).toEqual([]);
  });
});

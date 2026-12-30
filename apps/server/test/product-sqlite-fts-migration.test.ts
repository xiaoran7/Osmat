import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import {
  buildFtsMatchQuery,
  buildSessionSearchPlan,
  rowToLikeSearchHit,
} from '../src/product-sqlite-schema.js';
import {
  buildSearchSessionsFtsLikeSql,
  buildSearchSessionsLikeSql,
} from '../src/product-sqlite-search.js';

type SearchStmt = { all: (...args: unknown[]) => Array<Record<string, unknown>> };

type InternalSqlite = {
  db: { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>>; get: (...args: unknown[]) => Record<string, unknown> | undefined } };
  ftsMode: 'trigram' | 'unicode61' | 'none';
  stSearchFtsLike: SearchStmt;
  stSearchFtsLikeExact?: SearchStmt;
  stSearchFtsLikeUnicode?: SearchStmt;
  stSearchLike: SearchStmt;
  stSearchLikeUnicode?: SearchStmt;
};

function spySearchPaths(internal: InternalSqlite) {
  const ftsLike = Array.from(
    new Set([internal.stSearchFtsLike, internal.stSearchFtsLikeExact, internal.stSearchFtsLikeUnicode].filter(Boolean) as SearchStmt[]),
  ).map((s) => vi.spyOn(s, 'all'));
  const like = Array.from(
    new Set([internal.stSearchLike, internal.stSearchLikeUnicode].filter(Boolean) as SearchStmt[]),
  ).map((s) => vi.spyOn(s, 'all'));
  const count = (spies: Array<{ mock: { calls: unknown[] } }>) => spies.reduce((n, s) => n + s.mock.calls.length, 0);
  return {
    ftsLikeCalls: () => count(ftsLike),
    likeCalls: () => count(like),
    clear: () => {
      ftsLike.forEach((s) => s.mockClear());
      like.forEach((s) => s.mockClear());
    },
    throwNextFtsLike: (err: Error) => {
      ftsLike.forEach((s) => s.mockImplementationOnce(() => { throw err; }));
    },
    restore: () => {
      ftsLike.forEach((s) => s.mockRestore());
      like.forEach((s) => s.mockRestore());
    },
  };
}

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

  it.each(['generation_params_json', 'group_id'])('upgrades v11 databases missing %s', async (missing) => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-session-v11-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    new ProductSqliteEngine(dataDir, { debounceMs: 0 }).close();
    const legacy = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      legacy.exec(`ALTER TABLE sessions DROP COLUMN ${missing}; PRAGMA user_version = 11;`);
    } finally {
      legacy.close();
    }
    const upgraded = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    try {
      const { db } = upgraded as unknown as InternalSqlite;
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
      expect(db.prepare('PRAGMA table_info(sessions)').all().map(column => column.name))
        .toEqual(expect.arrayContaining(['generation_params_json', 'group_id']));
    } finally {
      upgraded.close();
    }
  });

  it('adds turn columns before creating the checkpoint index for an existing v9 database', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-checkpoint-v9-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const initial = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    initial.close();
    const legacy = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      legacy.exec(`DROP INDEX idx_checkpoints_session_turn;
        ALTER TABLE checkpoints DROP COLUMN turn_id;
        ALTER TABLE checkpoints DROP COLUMN entry_id;
        PRAGMA user_version = 9;`);
    } finally {
      legacy.close();
    }
    const upgraded = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    try {
      const { db } = upgraded as unknown as InternalSqlite;
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
      expect(db.prepare('PRAGMA table_info(checkpoints)').all().map(column => column.name))
        .toEqual(expect.arrayContaining(['turn_id', 'entry_id']));
      expect(db.prepare('PRAGMA index_info(idx_checkpoints_session_turn)').all().map(column => column.name))
        .toEqual(['session_id', 'turn_id', 'seq']);
    } finally {
      upgraded.close();
    }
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
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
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
    rawDb.exec("DELETE FROM session_fts WHERE rowid IN (SELECT fts_rowid FROM session_fts_map WHERE session_id = 'sess_legacy'); DELETE FROM session_fts_map WHERE session_id = 'sess_legacy';");
    rawDb.exec('PRAGMA user_version = 7;');
    expect(rawDb.prepare("SELECT count(*) AS cnt FROM session_fts_map WHERE session_id = 'sess_legacy'").get()?.cnt).toBe(0);
    expect(Number(rawDb.prepare("SELECT count(*) AS cnt FROM session_fts_map WHERE session_id = 'sess_v7_new'").get()?.cnt)).toBeGreaterThan(0);
    rawDb.close();

    const repaired = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    const internal = repaired as unknown as InternalSqlite;
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);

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

    // Reopening the upgraded database must NOT rebuild again (one-time repair)
    const reopened = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { reopened.close(); });
    const reopenedInternal = reopened as unknown as InternalSqlite;
    const titleMapsSecond = reopenedInternal.db.prepare('SELECT session_id, fts_rowid FROM session_title_fts_map ORDER BY session_id ASC').all();
    expect(titleMapsSecond).toEqual(titleMapsFirst);
    expect(reopened.searchSessions('旧版遗留标题', 10).map((h) => h.sessionId)).toEqual(['sess_legacy']);
    expect(reopened.searchSessions('SharedToken', 1, 5)).toEqual([]);
  });

  it('emits single-token bigram/prefix FTS5 terms without phrases and skips standalone punctuation', () => {
    expect(buildFtsMatchQuery('数据库')).toBe('"数据" "据库"');
    expect(buildFtsMatchQuery('库')).toBe('"库"*');
    expect(buildFtsMatchQuery('  数据库   迁移  ')).toBe('"数据" "据库" "迁移"');
    expect(buildFtsMatchQuery('SQLite数据库')).toBe('"SQLite" "数据" "据库"');
    expect(buildFtsMatchQuery('product-sqlite.ts')).toBe('"product" "sqlite" "ts"');
    expect(buildFtsMatchQuery('/v1/sessions')).toBe('"v1" "sessions"');
    expect(buildFtsMatchQuery('数据库 - 迁移')).toBe('"数据" "据库" "迁移"');
    expect(buildFtsMatchQuery('foo"bar')).toBe('"foo" "bar"');
    expect(buildFtsMatchQuery('"数据库"')).toBe('"数据" "据库"');
    expect(buildFtsMatchQuery('   ')).toBe('');
    expect(buildFtsMatchQuery('--- / ...')).toBe('');
  });

  it('matches adjacent CJK phrases, rejects scattered-character false positives, and preserves mixed/path/punctuation/quote/LIKE/pagination/ranking contracts', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-cjk-phrase-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    engine.scheduleCreateSession(makeSqliteSession(
      'sess_exact_older',
      '数据库迁移记录',
      '2026-12-20T00:00:01Z',
      [{ id: 'e_exact_1', content: '使用 SQLite数据库 完成迁移，参考 apps/server/src/product-sqlite.ts 与 /v1/sessions' }],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_scattered_newer',
      '常规发布检查',
      '2026-12-20T00:09:00Z',
      [{ id: 'e_scat_1', content: '本轮统计数量共 12 项，依据最新工单要求已全部入仓库归档，不涉及迁徙或移动。' }],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_exact_spaced_mixed',
      'SQLite 数据库 专项',
      '2026-12-20T00:03:00Z',
      [{ id: 'e_mix_1', content: '计划下周启动 数据库 增量 迁移 与 foo"bar 引号测试 🚀 100% snake_case' }],
    ));
    engine.scheduleCreateSession({
      ...makeSqliteSession(
        'sess_exact_pinned',
        '置顶数据库归档',
        '2026-12-20T00:00:00Z',
        [{ id: 'e_pin_1', content: '置顶会话里的数据库记录' }],
      ),
      pinned: true,
    });
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_exact_newest',
      '最新数据库巡检',
      '2026-12-20T00:08:00Z',
      [{ id: 'e_new_1', content: '今日数据库巡检正常' }],
    ));
    engine.flushSync();

    const internal = engine as unknown as InternalSqlite;
    const likeSpy = vi.spyOn(internal.stSearchLike, 'all');

    // Exact CJK phrase: rejects newer scattered-character session and preserves pinned DESC, updated_at DESC
    expect(engine.searchSessions('数据库', 10).map((h) => h.sessionId)).toEqual([
      'sess_exact_pinned',
      'sess_exact_newest',
      'sess_exact_spaced_mixed',
      'sess_exact_older',
    ]);

    // Pagination over CJK phrase hits
    expect(engine.searchSessions('数据库', 2, 0).map((h) => h.sessionId)).toEqual(['sess_exact_pinned', 'sess_exact_newest']);
    expect(engine.searchSessions('数据库', 2, 2).map((h) => h.sessionId)).toEqual(['sess_exact_spaced_mixed', 'sess_exact_older']);
    expect(engine.searchSessions('数据库', 2, 4)).toEqual([]);

    // Multi-term space-separated CJK stays on pure FTS; punctuation-bearing queries verify literal punctuation via FTS pre-filter + LIKE
    expect(engine.searchSessions('数据库 迁移', 10).map((h) => h.sessionId)).toEqual(['sess_exact_spaced_mixed', 'sess_exact_older']);
    expect(engine.searchSessions('数据库 - 迁移', 10)).toEqual([]);

    // Contiguous mixed CJK+ASCII verifies exact adjacency via fts-like; space-separated mixed terms stay on pure FTS
    expect(engine.searchSessions('SQLite数据库', 10).map((h) => h.sessionId)).toEqual(['sess_exact_older']);
    expect(engine.searchSessions('SQLite 数据库', 10).map((h) => h.sessionId)).toEqual(['sess_exact_spaced_mixed', 'sess_exact_older']);

    // File paths verify exact punctuation via FTS5 pre-filter + LIKE without full LIKE fallback
    expect(engine.searchSessions('product-sqlite.ts', 10).map((h) => h.sessionId)).toEqual(['sess_exact_older']);
    expect(engine.searchSessions('/v1/sessions', 10).map((h) => h.sessionId)).toEqual(['sess_exact_older']);

    // Embedded double quotes verify exact punctuation via FTS5 pre-filter + LIKE without FTS5 syntax errors or full LIKE fallback
    expect(engine.searchSessions('foo"bar', 10).map((h) => h.sessionId)).toEqual(['sess_exact_spaced_mixed']);
    expect(engine.searchSessions('"数据库"', 10)).toEqual([]);
    expect(likeSpy).not.toHaveBeenCalled();

    // Pure emoji and unanchored symbol queries (e.g. 100%) route through LIKE fallback;
    // anchored symbol queries (e.g. snake_case) route through guaranteed-superset FTS5 pre-filter + LIKE
    likeSpy.mockRestore();
    const spies = spySearchPaths(internal);
    expect(engine.searchSessions('🚀', 10).map((h) => h.sessionId)).toEqual(['sess_exact_spaced_mixed']);
    expect(engine.searchSessions('100%', 10).map((h) => h.sessionId)).toEqual(['sess_exact_spaced_mixed']);
    expect(spies.likeCalls()).toBe(2);
    expect(spies.ftsLikeCalls()).toBe(0);

    expect(engine.searchSessions('snake_case', 10).map((h) => h.sessionId)).toEqual(['sess_exact_spaced_mixed']);
    expect(spies.ftsLikeCalls()).toBe(1);
    expect(spies.likeCalls()).toBe(2);
    spies.restore();
  });

  it('classifies search plans across plain text, anchored symbol queries, unanchored/pure symbols, and disabled FTS', () => {
    expect(buildSessionSearchPlan('alpha beta', true)).toEqual({
      mode: 'fts',
      ftsQuery: '"alpha" "beta"',
      likePattern: '%alpha beta%',
    });
    expect(buildSessionSearchPlan('session_entries', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"entries"*',
      likePattern: '%session\\_entries%',
    });
    expect(buildSessionSearchPlan('fix_abc', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"abc"*',
      likePattern: '%fix\\_abc%',
    });
    expect(buildSessionSearchPlan('foo_bar_baz', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"bar" "baz"*',
      likePattern: '%foo\\_bar\\_baz%',
    });
    expect(buildSessionSearchPlan('100%', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%100\\%%',
    });
    expect(buildSessionSearchPlan('abc_', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%abc\\_%',
    });
    expect(buildSessionSearchPlan('100% pass', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"pass"*',
      likePattern: '%100\\% pass%',
    });
    expect(buildSessionSearchPlan('100%完成', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"完成"',
      likePattern: '%100\\%完成%',
    });
    expect(buildSessionSearchPlan('🚀 deploy_prod', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"deploy" "prod"*',
      likePattern: '%🚀 deploy\\_prod%',
    });
    expect(buildSessionSearchPlan('x_a', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%x\\_a%',
    });
    expect(buildSessionSearchPlan('🚀', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%🚀%',
    });
    expect(buildSessionSearchPlan('%%', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%\\%\\%%',
    });
    expect(buildSessionSearchPlan('session_entries', false)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%session\\_entries%',
    });
  });

  it('matches stSearchLike identically for snake_case, percent signs, mixed emoji+word, embedded substrings in historical entries, title hits, pagination, and fallbacks', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-fts-like-equiv-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    engine.scheduleCreateSession({
      ...makeSqliteSession('sess_pinned_snake', '置顶会话', '2026-12-20T00:00:01Z', [
        { id: 'e_old', content: 'early reference to session_entries table' },
        { id: 'e_latest', content: 'latest reference to session_entries and workspace_path with 100% pass' },
      ]),
      pinned: true,
    });
    engine.scheduleCreateSession(makeSqliteSession('sess_title_snake', 'Fix workspace_path sync', '2026-12-20T00:05:00Z', [
      { id: 'e_title_1', content: 'unrelated body text only' },
    ]));
    engine.scheduleCreateSession(makeSqliteSession('sess_false_pos', 'Regular discussion', '2026-12-20T00:06:00Z', [
      { id: 'e_fp_1', content: 'session entries without underscore and workspace path spaced and 100 dollars and deploy_prod without rocket' },
    ]));
    engine.scheduleCreateSession(makeSqliteSession('sess_mixed_emoji', 'Release notes', '2026-12-20T00:04:00Z', [
      { id: 'e_em_1', content: 'shipped 🚀 deploy_prod with 100% coverage and %% literal' },
    ]));
    engine.scheduleCreateSession(makeSqliteSession('sess_entry_snake', 'Second match', '2026-12-20T00:03:00Z', [
      { id: 'e_s2_1', content: 'checked workspace_path and session_entries again' },
    ]));
    // Historical entries (NOT in title and NOT in last_preview) where the symbol query is embedded inside longer tokens
    engine.scheduleCreateSession(makeSqliteSession('sess_hist_embed_under', 'Unrelated history A', '2026-12-20T00:07:00Z', [
      { id: 'e_hist_under', content: 'prefix_abc later in older turn' },
      { id: 'e_hist_under_tail', content: 'ordinary follow up message as last preview' },
    ]));
    engine.scheduleCreateSession(makeSqliteSession('sess_hist_embed_both', 'Unrelated history B', '2026-12-20T00:07:30Z', [
      { id: 'e_hist_both', content: 'prefix_abcdef later in older turn' },
      { id: 'e_hist_both_tail', content: 'ordinary follow up message as last preview' },
    ]));
    engine.scheduleCreateSession(makeSqliteSession('sess_title_and_hist_embed', 'Discuss fix_abc issue', '2026-12-20T00:07:45Z', [
      { id: 'e_title_hist_under', content: 'historical prefix_abc detail' },
      { id: 'e_title_hist_tail', content: 'ordinary closing message' },
    ]));
    engine.scheduleCreateSession(makeSqliteSession('sess_hist_embed_pct', 'Weekly report', '2026-12-20T00:08:00Z', [
      { id: 'e_hist_pct', content: 'progress reached 2100% passed and 2100%完成后通知 with xabc_end' },
      { id: 'e_hist_pct_tail', content: 'normal summary message' },
    ]));
    engine.flushSync();

    const internal = engine as unknown as InternalSqlite;
    const directLike = (query: string, limit = 20, offset = 0) => {
      const clean = query.trim();
      const plan = buildSessionSearchPlan(clean, false);
      return internal.stSearchLike
        .all(plan.likePattern, plan.likePattern, plan.likePattern, limit, offset)
        .map((row) => rowToLikeSearchHit(row, clean));
    };

    const prefilterQueries = [
      'session_entries',
      'workspace_path',
      'fix_abc',
      '100% pass',
      '100%完成',
      '🚀 deploy_prod',
    ];
    const likeOnlyQueries = [
      '100%',
      'abc_',
      '🚀',
      '%%',
    ];
    const expectedByQuery = new Map(
      [...prefilterQueries, ...likeOnlyQueries].map((q) => [q, directLike(q, 20, 0)]),
    );
    const expectedPage0 = directLike('workspace_path', 2, 0);
    const expectedPage1 = directLike('workspace_path', 2, 2);
    const expectedPage2 = directLike('workspace_path', 2, 4);

    const spies = spySearchPaths(internal);

    for (const q of prefilterQueries) {
      spies.clear();
      const actual = engine.searchSessions(q, 20, 0);
      expect(spies.ftsLikeCalls()).toBe(1);
      expect(spies.likeCalls()).toBe(0);
      expect(actual).toEqual(expectedByQuery.get(q));
    }

    // Verify embedded-token historical hits & entryId preservation (even when title also matches)
    expect(engine.searchSessions('fix_abc', 20, 0).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_title_and_hist_embed', 'e_title_hist_under'],
      ['sess_hist_embed_both', 'e_hist_both'],
      ['sess_hist_embed_under', 'e_hist_under'],
    ]);
    expect(engine.searchSessions('100% pass', 20, 0).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_pinned_snake', 'e_latest'],
      ['sess_hist_embed_pct', 'e_hist_pct'],
    ]);
    expect(engine.searchSessions('100%完成', 20, 0).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_hist_embed_pct', 'e_hist_pct'],
    ]);

    // Verify latest-entry deduplication and false-positive rejection explicitly
    const snakeHits = engine.searchSessions('session_entries', 20, 0);
    expect(snakeHits.map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_pinned_snake', 'e_latest'],
      ['sess_entry_snake', 'e_s2_1'],
    ]);

    // Verify pagination equivalence on workspace_path (pinned, title hit, entry hit)
    expect(engine.searchSessions('workspace_path', 2, 0)).toEqual(expectedPage0);
    expect(engine.searchSessions('workspace_path', 2, 2)).toEqual(expectedPage1);
    expect(engine.searchSessions('workspace_path', 2, 4)).toEqual(expectedPage2);

    // Unanchored symbol / pure symbol / pure emoji queries fall back to stSearchLike and match embedded tokens in historical entries
    for (const q of likeOnlyQueries) {
      spies.clear();
      const actual = engine.searchSessions(q, 20, 0);
      expect(spies.ftsLikeCalls()).toBe(0);
      expect(spies.likeCalls()).toBe(1);
      expect(actual).toEqual(expectedByQuery.get(q));
    }
    expect(engine.searchSessions('100%', 20, 0).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_pinned_snake', 'e_latest'],
      ['sess_hist_embed_pct', 'e_hist_pct'],
      ['sess_mixed_emoji', 'e_em_1'],
    ]);
    expect(engine.searchSessions('abc_', 20, 0).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_hist_embed_pct', 'e_hist_pct'],
    ]);

    // Falls back to stSearchLike when stSearchFtsLike throws
    spies.clear();
    spies.throwNextFtsLike(new Error('simulated fts error'));
    expect(engine.searchSessions('session_entries', 10).map((h) => h.sessionId)).toEqual([
      'sess_pinned_snake',
      'sess_entry_snake',
    ]);
    expect(spies.likeCalls()).toBe(1);

    // Falls back to stSearchLike when ftsMode is 'none'
    const prevMode = internal.ftsMode;
    internal.ftsMode = 'none';
    spies.clear();
    expect(engine.searchSessions('workspace_path', 10).map((h) => h.sessionId)).toEqual([
      'sess_pinned_snake',
      'sess_title_snake',
      'sess_entry_snake',
    ]);
    expect(spies.ftsLikeCalls()).toBe(0);
    expect(spies.likeCalls()).toBe(1);
    internal.ftsMode = prevMode;

    spies.restore();
  });

  it('routes punctuation through LIKE verification, ranks newest FTS entries over title/older hits, and folds Unicode case across Chinese, emoji, and long tool outputs', async () => {
    // Search plan classification for punctuation & Unicode queries
    expect(buildSessionSearchPlan('C++', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%c++%',
    });
    expect(buildSessionSearchPlan('!=', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%!=%',
    });
    expect(buildSessionSearchPlan('node:sqlite', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"sqlite"*',
      likePattern: '%node:sqlite%',
    });
    expect(buildSessionSearchPlan('CAFÉ_MENU', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"menu"*',
      likePattern: '%café\\_menu%',
    });
    expect(buildSessionSearchPlan('CAFÉ', true)).toEqual({
      mode: 'fts',
      ftsQuery: '"CAFÉ"',
      likePattern: '%café%',
    });
    expect(buildSessionSearchPlan('cafe\u0301', true)).toEqual({
      mode: 'fts',
      ftsQuery: '"cafe\u0301"',
      likePattern: '%cafe\u0301%',
    });
    expect(buildSessionSearchPlan('\u0301', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%\u0301%',
    });

    // Safe SQL fallback helper when db.function is unavailable
    expect(buildSearchSessionsFtsLikeSql('lower')).toContain('lower(s.title)');
    expect(buildSearchSessionsLikeSql('lower')).toContain('lower(s.title)');
    expect(buildSearchSessionsFtsLikeSql('unicode_lower')).toContain('unicode_lower(s.title)');

    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-punct-rank-unicode-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const longToolPrefix = 'log-line '.repeat(500);
    const longToolSuffix = ' trailing-metrics'.repeat(300);

    engine.scheduleCreateSession(makeSqliteSession(
      'sess_cpp',
      'Compiler Notes',
      '2026-12-21T00:01:00Z',
      [{ id: 'e_cpp_1', content: 'Migrating C++ parser and guarding x != y edge cases' }],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_opt_c',
      'Architecture Tradeoff',
      '2026-12-21T00:02:00Z',
      [{ id: 'e_opt_c_1', content: 'Comparing Option C vs Option B without plus signs or node sqlite space' }],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_pg_multi',
      'PostgreSQL Migration Plan',
      '2026-12-21T00:03:00Z',
      [
        { id: 'm1', content: 'Older PostgreSQL draft entry' },
        { id: 'm2', content: 'Newest PostgreSQL vacuum tuning completed' },
      ],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_pg_title_only',
      'PostgreSQL Title Only',
      '2026-12-21T00:02:30Z',
      [{ id: 'm_other', content: 'Follow-up checklist without keyword' }],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_unicode_cafe',
      'Bistro CAFÉ_MENU Spec',
      '2026-12-21T00:04:00Z',
      [
        { id: 'u1', content: 'Reviewed CAFÉ_MENU and node:sqlite driver integration' },
      ],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_nfd_resume',
      'Decomposed NFD Note',
      '2026-12-21T00:04:30Z',
      [
        { id: 'nfd1', content: 'Updated re\u0301sume\u0301 draft for review' },
      ],
    ));
    engine.scheduleCreateSession(makeSqliteSession(
      'sess_long_cjk_emoji',
      '长输出检索测试',
      '2026-12-21T00:05:00Z',
      [
        {
          id: 't_long',
          content: `${longToolPrefix}中文工具输出命中 🚀 café-menu 完成${longToolSuffix}`,
        },
      ],
    ));
    engine.flushSync();

    const internal = engine as unknown as InternalSqlite;
    const spies = spySearchPaths(internal);

    // 1. Punctuation queries: C++ excludes Option C vs Option B; != matches literal; node:sqlite uses fts-like
    expect(engine.searchSessions('C++', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_cpp', 'e_cpp_1'],
    ]);
    expect(engine.searchSessions('!=', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_cpp', 'e_cpp_1'],
    ]);
    expect(spies.likeCalls()).toBe(2);
    expect(spies.ftsLikeCalls()).toBe(0);

    spies.clear();
    expect(engine.searchSessions('node:sqlite', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_unicode_cafe', 'u1'],
    ]);
    expect(spies.ftsLikeCalls()).toBe(1);
    expect(spies.likeCalls()).toBe(0);

    // 2. FTS newest-entry ranking over __title__ and older entries, plus title-only fallback
    spies.clear();
    const pgHits = engine.searchSessions('PostgreSQL', 10);
    expect(pgHits.map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_pg_multi', 'm2'],
      ['sess_pg_title_only', undefined],
    ]);
    expect(pgHits[0]?.snippet).toContain('Newest PostgreSQL vacuum tuning completed');
    expect(pgHits[1]?.snippet).toBe('PostgreSQL Title Only');
    expect(spies.likeCalls()).toBe(0);
    expect(spies.ftsLikeCalls()).toBe(0);

    // 3. Unicode case folding in fts-like, fts, and like modes + NULL/non-string UDF safety
    const udfCheck = internal.db
      .prepare("SELECT unicode_lower('CAFÉ_MENU') AS folded, unicode_lower(NULL) AS nil_val, unicode_lower(42) AS num_val")
      .get();
    expect(udfCheck).toEqual({ folded: 'café_menu', nil_val: '', num_val: '' });

    expect(engine.searchSessions('CAFÉ_MENU', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_unicode_cafe', 'u1'],
    ]);
    expect(engine.searchSessions('café_menu', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_unicode_cafe', 'u1'],
    ]);
    expect(engine.searchSessions('CAFÉ', 10).map((h) => h.sessionId)).toEqual([
      'sess_long_cjk_emoji',
      'sess_unicode_cafe',
    ]);

    // NFC/NFD combining-mark equivalence stays on pure FTS5 without falling back to LIKE
    spies.clear();
    expect(engine.searchSessions('cafe\u0301', 10).map((h) => h.sessionId)).toEqual([
      'sess_long_cjk_emoji',
      'sess_unicode_cafe',
    ]);
    expect(engine.searchSessions('CAFE\u0301', 10).map((h) => h.sessionId)).toEqual([
      'sess_long_cjk_emoji',
      'sess_unicode_cafe',
    ]);
    expect(engine.searchSessions('résumé', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_nfd_resume', 'nfd1'],
    ]);
    expect(engine.searchSessions('re\u0301sume\u0301', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_nfd_resume', 'nfd1'],
    ]);
    expect(spies.likeCalls()).toBe(0);
    expect(spies.ftsLikeCalls()).toBe(0);

    const prevMode = internal.ftsMode;
    internal.ftsMode = 'none';
    expect(engine.searchSessions('CAFÉ_MENU', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['sess_unicode_cafe', 'u1'],
    ]);
    internal.ftsMode = prevMode;

    // 4. Chinese text, emoji, and long tool outputs
    const cjkLongHits = engine.searchSessions('中文工具输出命中', 10);
    expect(cjkLongHits.map((h) => [h.sessionId, h.entryId])).toEqual([['sess_long_cjk_emoji', 't_long']]);
    expect(cjkLongHits[0]?.snippet).toContain('中文工具输出命中');
    expect(cjkLongHits[0]!.snippet.length).toBeLessThanOrEqual(180);

    const emojiLongHits = engine.searchSessions('🚀', 10);
    expect(emojiLongHits.map((h) => [h.sessionId, h.entryId])).toEqual([['sess_long_cjk_emoji', 't_long']]);
    expect(emojiLongHits[0]?.snippet).toContain('🚀');

    const unicodeHyphenHits = engine.searchSessions('CAFÉ-MENU', 10);
    expect(unicodeHyphenHits.map((h) => [h.sessionId, h.entryId])).toEqual([['sess_long_cjk_emoji', 't_long']]);
    expect(unicodeHyphenHits[0]?.snippet).toContain('café-menu');

    spies.restore();
  });
});

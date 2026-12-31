/**
 * Regression tests for SQLite schema v14 contentless bigram FTS5 (`detail=none`), `session_fts_map`,
 * v13 -> v14 transactional migration & rollback, single-char/punctuated CJK, emoji, Unicode case folding,
 * JSON-escaped queries, and orphaned rowid fallback.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import {
  buildFtsLikePrefilterQuery,
  buildFtsMatchQuery,
  buildSessionSearchPlan,
  hasJsonEscapedChars,
  requiresUnicodeLower,
  tokenizeForFts,
} from '../src/product-sqlite-search.js';

type InternalSqlite = {
  db: {
    prepare: (sql: string) => {
      all: (...args: unknown[]) => Array<Record<string, unknown>>;
      get: (...args: unknown[]) => Record<string, unknown> | undefined;
    };
  };
};

const makeSession = (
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

describe('SQLite v14 contentless bigram FTS5 & fast LIKE filtering', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('tokenizes CJK runs into overlapping bigrams + trailing unigram and classifies Unicode/JSON-escaped queries', () => {
    expect(tokenizeForFts('库')).toBe(' 库 ');
    expect(tokenizeForFts('数据')).toBe(' 数据 据 ');
    expect(tokenizeForFts('数据库')).toBe(' 数据 据库 库 ');
    expect(tokenizeForFts('SQLite数据库')).toBe('SQLite 数据 据库 库 ');
    expect(tokenizeForFts('plain ascii')).toBe('plain ascii');

    expect(buildFtsMatchQuery('库')).toBe('"库"*');
    expect(buildFtsMatchQuery('数据库')).toBe('"数据" "据库"');
    expect(buildFtsLikePrefilterQuery('会话/库')).toBe('"会话" "库"*');
    expect(buildFtsLikePrefilterQuery('会话/恢复')).toBe('"会话" "恢复"');

    expect(requiresUnicodeLower('会话/恢复')).toBe(false);
    expect(requiresUnicodeLower('foo"bar')).toBe(false);
    expect(requiresUnicodeLower('🚀🔥')).toBe(false);
    expect(requiresUnicodeLower('k/')).toBe(true);
    expect(requiresUnicodeLower('K:')).toBe(true);
    expect(requiresUnicodeLower('/i')).toBe(true);
    expect(requiresUnicodeLower('product-sqlite.ts')).toBe(true);
    expect(requiresUnicodeLower('a\u0307/')).toBe(true);
    expect(requiresUnicodeLower('ÜBER')).toBe(true);
    expect(requiresUnicodeLower('CAFÉ_MENU')).toBe(true);
    expect(requiresUnicodeLower('Привет')).toBe(true);
    expect(requiresUnicodeLower('K/')).toBe(true);
    expect(requiresUnicodeLower('İ/')).toBe(true);

    expect(hasJsonEscapedChars('会话/恢复')).toBe(false);
    expect(hasJsonEscapedChars('foo"bar')).toBe(true);
    expect(hasJsonEscapedChars('a\\b')).toBe(true);
  });

  it.each([13, 14])('migrates a v%i legacy FTS5 database to contentless FTS5 + session_fts_map transactionally', async (legacyVersion) => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-v13-to-v14-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    // Seed data then rewrite the DB into an authentic v13 layout (legacy session_fts with session_id/entry_id, no session_fts_map).
    const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    seed.scheduleCreateSession(makeSession('sess_v13_a', '旧版数据库标题', '2026-12-28T00:00:01Z', [
      { id: 'e_v13_1', content: '升级前正文包含 会话/恢复 与 SQLite数据库 指标' },
    ]));
    seed.scheduleCreateSession(makeSession('sess_v13_b', 'Legacy ÜBER Notes', '2026-12-28T00:00:02Z', [
      { id: 'e_v13_2', content: 'Emoji 🚀🔥 and single ideograph 库 check' },
    ]));
    seed.flushSync();
    seed.close();

    const dbPath = join(dataDir, 'osmat-product.db');
    const raw = new sqliteMod.DatabaseSync(dbPath);
    try {
      raw.exec(`
        DROP TABLE session_fts;
        DROP TABLE session_fts_map;
        CREATE VIRTUAL TABLE session_fts USING fts5(session_id UNINDEXED, entry_id UNINDEXED, body, tokenize='unicode61');
        PRAGMA user_version = ${legacyVersion};
      `);
    } finally {
      raw.close();
    }

    const upgraded = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { upgraded.close(); });
    const { db } = upgraded as unknown as InternalSqlite;

    expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
    const ftsDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'session_fts'").get()?.sql ?? '');
    expect(ftsDdl).toContain("content=''");
    expect(ftsDdl).toContain('contentless_delete=1');
    expect(ftsDdl).toContain('detail=none');

    // session_fts_map has 2 titles + 2 entries = 4 mappings
    expect(Number(db.prepare('SELECT count(*) AS cnt FROM session_fts_map').get()?.cnt)).toBe(4);
    expect(upgraded.searchSessions('旧版数据库标题', 10).map((h) => h.sessionId)).toEqual(['sess_v13_a']);
    expect(upgraded.searchSessions('会话/恢复', 10).map((h) => h.sessionId)).toEqual(['sess_v13_a']);
    expect(upgraded.searchSessions('库', 10).map((h) => h.sessionId)).toEqual(['sess_v13_b', 'sess_v13_a']);
    expect(upgraded.searchSessions('über', 10).map((h) => h.sessionId)).toEqual(['sess_v13_b']);
    expect(upgraded.searchSessions('🚀🔥', 10).map((h) => h.sessionId)).toEqual(['sess_v13_b']);
  });

  it('rolls back v13 -> v14 migration cleanly on failure without losing data and succeeds on retry', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-v13-rollback-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    seed.scheduleCreateSession(makeSession('sess_rb', '回滚保护标题', '2026-12-28T00:00:01Z', [
      { id: 'e_rb_1', content: '事务回滚保护正文 数据库检索' },
    ]));
    seed.flushSync();
    seed.close();

    const dbPath = join(dataDir, 'osmat-product.db');
    const raw = new sqliteMod.DatabaseSync(dbPath);
    try {
      raw.exec(`
        DROP TABLE session_fts;
        DROP TABLE session_fts_map;
        CREATE VIRTUAL TABLE session_fts USING fts5(session_id UNINDEXED, entry_id UNINDEXED, body, tokenize='unicode61');
        CREATE TRIGGER fail_v14_rebuild BEFORE INSERT ON session_title_fts_map
        BEGIN
          SELECT RAISE(ABORT, 'simulated_v14_migration_failure');
        END;
        PRAGMA user_version = 13;
      `);
    } finally {
      raw.close();
    }

    expect(() => new ProductSqliteEngine(dataDir, { debounceMs: 0 })).toThrow(/simulated_v14_migration_failure/);

    // Verify full rollback: user_version remains 13, sessions/entries intact, session_fts_map not persisted
    const check = new sqliteMod.DatabaseSync(dbPath);
    try {
      expect(Number(check.prepare('PRAGMA user_version').get()?.user_version)).toBe(13);
      expect(Number(check.prepare('SELECT count(*) AS cnt FROM sessions').get()?.cnt)).toBe(1);
      expect(Number(check.prepare('SELECT count(*) AS cnt FROM session_entries').get()?.cnt)).toBe(1);
      expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'session_fts_map'").get()).toBeUndefined();
      check.exec('DROP TRIGGER fail_v14_rebuild;');
    } finally {
      check.close();
    }

    // Retry upgrade succeeds cleanly
    const retried = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { retried.close(); });
    expect(Number((retried as unknown as InternalSqlite).db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
    expect(retried.searchSessions('数据库检索', 10).map((h) => h.sessionId)).toEqual(['sess_rb']);
  });

  it('handles single-char CJK positions, punctuated CJK, JSON escapes, \\uXXXX payloads, emoji, Unicode case, and orphaned rowids', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-v14-edges-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    engine.scheduleCreateSession(makeSession('s_lead', '库房巡检', '2026-12-28T00:00:01Z'));
    engine.scheduleCreateSession(makeSession('s_mid', '仓库管理', '2026-12-28T00:00:02Z'));
    engine.scheduleCreateSession(makeSession('s_tail', '数据库', '2026-12-28T00:00:03Z'));
    engine.scheduleCreateSession(makeSession('s_solo', 'ASCII 库 ASCII', '2026-12-28T00:00:04Z'));
    engine.scheduleCreateSession(makeSession('s_none', '完全无关的会话', '2026-12-28T00:00:05Z'));
    engine.scheduleCreateSession(makeSession('s_edges', 'Edge Cases', '2026-12-28T00:00:06Z', [
      { id: 'e_quote', content: 'path foo"bar and dir a\\b and 会话/恢复 🚀🔥' },
      { id: 'e_unicode', content: 'Case folding ÜBER_TEST and Привет_мир' },
      { id: 'e_uescape', content: 'escaped slash test 会话/恢复' },
    ]));
    engine.flushSync();

    // Rewrite e_uescape payload_json using \u002f for '/' to confirm raw prefilter \u guard works
    const { db } = engine as unknown as InternalSqlite;
    const rawRow = db.prepare("SELECT payload_json FROM session_entries WHERE entry_id = 'e_uescape'").get();
    const uEscaped = String(rawRow?.payload_json ?? '').replace('会话/恢复', '会话\\u002f恢复');
    expect(uEscaped).toContain('\\u002f');
    (db as unknown as { prepare: (s: string) => { run: (...a: unknown[]) => void } })
      .prepare("UPDATE session_entries SET payload_json = ? WHERE entry_id = 'e_uescape'")
      .run(uEscaped);

    // Single-char CJK matches all 4 positions (leading, middle, trailing, standalone) and rejects s_none
    expect(engine.searchSessions('库', 10).map((h) => h.sessionId)).toEqual([
      's_solo',
      's_tail',
      's_mid',
      's_lead',
    ]);

    // JSON-escaped characters and \uXXXX escaped JSON payloads
    expect(engine.searchSessions('foo"bar', 10).map((h) => [h.sessionId, h.entryId])).toEqual([['s_edges', 'e_quote']]);
    expect(engine.searchSessions('a\\b', 10).map((h) => [h.sessionId, h.entryId])).toEqual([['s_edges', 'e_quote']]);
    expect(engine.searchSessions('会话/恢复', 10).map((h) => [h.sessionId, h.entryId])).toEqual([['s_edges', 'e_uescape']]);

    // Emoji and non-ASCII case-insensitive search (fts-like and like)
    expect(engine.searchSessions('🚀🔥', 10).map((h) => [h.sessionId, h.entryId])).toEqual([['s_edges', 'e_quote']]);
    expect(engine.searchSessions('über_test', 10).map((h) => [h.sessionId, h.entryId])).toEqual([['s_edges', 'e_unicode']]);
    expect(engine.searchSessions('ÜBER_TEST', 10).map((h) => [h.sessionId, h.entryId])).toEqual([['s_edges', 'e_unicode']]);
    expect(engine.searchSessions('привет_мир', 10).map((h) => [h.sessionId, h.entryId])).toEqual([['s_edges', 'e_unicode']]);

    // Delete session cleans up both session_fts and session_fts_map
    engine.scheduleDeleteSession('s_lead');
    engine.flushSync();
    expect(db.prepare("SELECT count(*) AS cnt FROM session_fts_map WHERE session_id = 's_lead'").get()?.cnt).toBe(0);
    expect(engine.searchSessions('库房巡检', 10)).toEqual([]);

    // Orphaned session_entries rowid falls back to session title via session_fts_map
    engine.scheduleCreateSession(makeSession('s_orphan', '孤立回退标题', '2026-12-28T00:00:07Z', [
      { id: 'e_orphan', content: '唯一孤立词条测试' },
    ]));
    engine.flushSync();
    (db as unknown as { prepare: (s: string) => { run: (...a: unknown[]) => void } })
      .prepare("DELETE FROM session_entries WHERE session_id = 's_orphan'")
      .run();
    const orphanHits = engine.searchSessions('唯一孤立词条测试', 10);
    expect(orphanHits).toHaveLength(1);
    expect(orphanHits[0]).toMatchObject({
      sessionId: 's_orphan',
      title: '孤立回退标题',
      snippet: '孤立回退标题',
    });
    expect(orphanHits[0]!.entryId).toBeUndefined();
  });

  it('requires contiguous Chinese phrases before grouping and paging, preserving independent terms', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-fts-phrase-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });
    engine.scheduleCreateSession(makeSession('good', '笔记', '2026-12-28T00:00:01Z', [
      { id: 'exact', content: '数据库检索 release 哈哈哈' },
      { id: 'wrong', content: '据库与数据 release 哈哈' },
    ]));
    engine.scheduleCreateSession(makeSession('split', '据库与数据 release 哈哈', '2026-12-28T00:00:02Z'));
    engine.scheduleCreateSession(makeSession('title', 'release 新版数据库检索', '2026-12-28T00:00:03Z'));
    engine.flushSync();
    expect(engine.searchSessions('数据库', 1, 1)).toMatchObject([{ sessionId: 'good', entryId: 'exact' }]);
    expect(engine.searchSessions('release 数据库').map(hit => hit.sessionId)).toEqual(['title', 'good']);
    expect(engine.searchSessions('哈哈哈')).toMatchObject([{ sessionId: 'good', entryId: 'exact' }]);
  });

  it('routes contiguous mixed-script queries through fts-like exact verification and rejects reversed or separated false positives', async () => {
    expect(buildSessionSearchPlan('AI助手', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"助手"',
      likePattern: '%ai助手%',
    });
    expect(buildSessionSearchPlan('UI设计', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"设计"',
      likePattern: '%ui设计%',
    });
    expect(buildSessionSearchPlan('助手AI', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"ai"* "助手"',
      likePattern: '%助手ai%',
    });
    expect(buildSessionSearchPlan('SQLite数据库', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"数据" "据库"',
      likePattern: '%sqlite数据库%',
    });
    expect(buildSessionSearchPlan('2个', true)).toEqual({
      mode: 'fts-like',
      ftsQuery: '"个"*',
      likePattern: '%2个%',
    });
    expect(buildSessionSearchPlan('AI㐀', true)).toEqual({
      mode: 'like',
      ftsQuery: '',
      likePattern: '%ai㐀%',
    });
    // Space-separated mixed queries stay on fast pure FTS
    expect(buildSessionSearchPlan('AI 助手', true)).toEqual({
      mode: 'fts',
      ftsQuery: '"AI" "助手"',
      likePattern: '%ai 助手%',
    });
    expect(buildSessionSearchPlan('turn 数据库', true)).toEqual({
      mode: 'fts',
      ftsQuery: '"turn" "数据" "据库"',
      likePattern: '%turn 数据库%',
    });

    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-v14-mixed-script-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    engine.scheduleCreateSession(makeSession('s_ai_exact_entry', '常规对话', '2026-12-28T00:00:01Z', [
      { id: 'e_ai_1', content: '启用 AI助手 完成自动排障与 UI设计 评审' },
    ]));
    engine.scheduleCreateSession(makeSession('s_ai_exact_title', 'AI助手 工作流', '2026-12-28T00:00:02Z', [
      { id: 'e_ai_2', content: '普通正文内容' },
    ]));
    engine.scheduleCreateSession(makeSession('s_ai_reversed', '反向词序测试', '2026-12-28T00:00:03Z', [
      { id: 'e_ai_3', content: '助手 其他内容 AI 以及 设计 其他内容 UI' },
    ]));
    engine.scheduleCreateSession(makeSession('s_ai_separated', '分离词序测试', '2026-12-28T00:00:04Z', [
      { id: 'e_ai_4', content: 'AI 其他内容 助手 以及 UI 其他内容 设计' },
    ]));
    engine.scheduleCreateSession(makeSession('s_ai_suffix', '后缀混合测试', '2026-12-28T00:00:05Z', [
      { id: 'e_ai_5', content: '我的助手AIBot 支持 2个 并发任务与 ÜBER助手 模式' },
    ]));
    engine.scheduleCreateSession(makeSession('s_unicode_reversed', 'Unicode 反向测试', '2026-12-28T00:00:06Z', [
      { id: 'e_ai_6', content: '助手 其他内容 ÜBER' },
    ]));
    engine.flushSync();

    // Positive contiguous matches (entry + title + case-insensitive) and strict rejection of reversed/separated texts
    expect(engine.searchSessions('AI助手', 10).map((h) => h.sessionId)).toEqual(['s_ai_exact_title', 's_ai_exact_entry']);
    expect(engine.searchSessions('ai助手', 10).map((h) => h.sessionId)).toEqual(['s_ai_exact_title', 's_ai_exact_entry']);
    expect(engine.searchSessions('UI设计', 10).map((h) => h.sessionId)).toEqual(['s_ai_exact_entry']);
    expect(engine.searchSessions('助手AI', 10).map((h) => h.sessionId)).toEqual(['s_ai_suffix']);
    expect(engine.searchSessions('2个', 10).map((h) => h.sessionId)).toEqual(['s_ai_suffix']);
    expect(engine.searchSessions('über助手', 10).map((h) => h.sessionId)).toEqual(['s_ai_suffix']);

    // Space-separated mixed query still performs multi-term FTS AND across contiguous, separated, and reversed texts
    expect(engine.searchSessions('AI 助手', 10).map((h) => h.sessionId)).toEqual([
      's_ai_separated',
      's_ai_reversed',
      's_ai_exact_title',
      's_ai_exact_entry',
    ]);
  });

  it('preserves Unicode case-folding LIKE semantics for U+212A (Kelvin) and U+0130 (İ) with ASCII symbol queries', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-v14-unicode-fold-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const symbols = ['/', ':', '-', '_', '.', '=', '+', '@', '#', '%', '?', '!'];
    engine.scheduleCreateSession(makeSession('s_kelvin_entry', 'Sensor Metrics', '2026-12-28T00:00:01Z', [
      {
        id: 'e_kelvin',
        content: symbols.map((sym) => `\u212A${sym}temperature`).join(' '),
      },
    ]));
    engine.scheduleCreateSession(makeSession('s_kelvin_title', '\u212A/header', '2026-12-28T00:00:02Z', [
      { id: 'e_kelvin_title', content: 'plain body' },
    ]));
    engine.scheduleCreateSession(makeSession('s_dotted_i', 'Locale Notes', '2026-12-28T00:00:03Z', [
      { id: 'e_dotted_i', content: 'prefix /\u0130stanbul and \u0130/route' },
    ]));
    engine.flushSync();

    // All 24 combinations of k/K + 12 symbols match U+212A (\u212A) content via LIKE
    for (const sym of symbols) {
      expect(engine.searchSessions(`k${sym}`, 10).map((h) => h.sessionId)).toContain('s_kelvin_entry');
      expect(engine.searchSessions(`K${sym}`, 10).map((h) => h.sessionId)).toContain('s_kelvin_entry');
    }
    expect(engine.searchSessions('k/', 10).map((h) => h.sessionId)).toEqual(['s_kelvin_title', 's_kelvin_entry']);
    expect(engine.searchSessions('K/', 10).map((h) => h.sessionId)).toEqual(['s_kelvin_title', 's_kelvin_entry']);
    // fts-like path with safe anchor ("temperature") + U+212A also preserves Unicode case folding
    expect(engine.searchSessions('k/temperature', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_kelvin_entry', 'e_kelvin'],
    ]);
    // U+0130 ('İ' -> 'i\u0307') matches ASCII '/i', '/I', and 'i\u0307/'
    expect(engine.searchSessions('/i', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_dotted_i', 'e_dotted_i'],
    ]);
    expect(engine.searchSessions('/I', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_dotted_i', 'e_dotted_i'],
    ]);
    expect(engine.searchSessions('i\u0307/', 10).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_dotted_i', 'e_dotted_i'],
    ]);
  });

  it('keeps fast-path multi-phrase parity, bigram-collision fallback across offsets, orphan fallback, and workspace/role filtered CJK phrase search', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-v14-phrase-fastpath-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const withMeta = (
      sessionId: string,
      title: string,
      updatedAt: string,
      workspacePath: string,
      entries: Array<{ id: string; content: string; kind?: 'user' | 'assistant' }>,
    ) => ({
      ...makeSession(sessionId, title, updatedAt),
      workspacePath,
      entries: entries.map((e, idx) => ({
        id: e.id,
        parentId: idx === 0 ? null : entries[idx - 1]!.id,
        timestamp: updatedAt,
        kind: e.kind ?? ('user' as const),
        harnessMode: 'pi-sovereign' as const,
        content: e.content,
      })),
    });

    engine.scheduleCreateSession(withMeta('s_fp_1', '常规标题', '2026-12-28T00:00:01Z', '/ws/a', [
      { id: 'e_fp_1', content: '这里完成性能优化与数据库检索落地', kind: 'user' },
    ]));
    engine.scheduleCreateSession(withMeta('s_fp_2', '性能优化与数据库检索专题', '2026-12-28T00:00:02Z', '/ws/b', [
      { id: 'e_fp_2', content: '普通正文', kind: 'assistant' },
    ]));
    engine.scheduleCreateSession(withMeta('s_fp_collision', '双字碰撞会话', '2026-12-28T00:00:03Z', '/ws/a', [
      { id: 'e_fp_c_ok', content: '较早条目包含数据库检索与性能优化', kind: 'user' },
      { id: 'e_fp_c_bad', content: '最新条目仅含据库与数据以及能优与性优', kind: 'assistant' },
    ]));
    engine.scheduleCreateSession(withMeta('s_fp_only_collision', '据库与数据 标题碰撞', '2026-12-28T00:00:04Z', '/ws/a', [
      { id: 'e_fp_only_bad', content: '仅有据库与数据，不含连续短语', kind: 'user' },
    ]));
    engine.scheduleCreateSession(withMeta('s_fp_3', '最新精确命中', '2026-12-28T00:00:05Z', '/ws/a', [
      { id: 'e_fp_3_u', content: '用户提问关于数据库检索与性能优化', kind: 'user' },
      { id: 'e_fp_3_a', content: '助手回复关于数据库检索与性能优化', kind: 'assistant' },
    ]));
    engine.scheduleCreateSession(withMeta('s_fp_orphan', '孤立短语回退标题', '2026-12-28T00:00:06Z', '/ws/a', [
      { id: 'e_fp_orphan', content: '独家孤立短语验证与多短语测试', kind: 'user' },
    ]));
    engine.flushSync();

    // Multi-phrase fast-path parity (all top rows match both phrases, no collision)
    expect(engine.searchSessions('性能优化 数据库检索', 2, 0).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_fp_3', 'e_fp_3_a'],
      ['s_fp_collision', 'e_fp_c_ok'],
    ]);
    expect(engine.searchSessions('性能优化 数据库检索', 2, 1).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_fp_collision', 'e_fp_c_ok'],
      ['s_fp_2', undefined],
    ]);

    // Bigram-collision fallback on page 1 (s_fp_only_collision rejected, s_fp_collision picks earlier exact entry)
    expect(engine.searchSessions('数据库', 2, 0).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_fp_3', 'e_fp_3_a'],
      ['s_fp_collision', 'e_fp_c_ok'],
    ]);
    // Bigram-collision fallback with offset > 0 (s_fp_only_collision in skipped prefix must not shift offset)
    expect(engine.searchSessions('数据库', 2, 1).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_fp_collision', 'e_fp_c_ok'],
      ['s_fp_2', undefined],
    ]);
    expect(engine.searchSessions('数据库', 2, 2).map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_fp_2', undefined],
      ['s_fp_1', 'e_fp_1'],
    ]);

    // Orphan rowid fallback preserved under fast-path multi-phrase search
    const { db } = engine as unknown as InternalSqlite;
    (db as unknown as { prepare: (s: string) => { run: (...a: unknown[]) => void } })
      .prepare("DELETE FROM session_entries WHERE session_id = 's_fp_orphan'")
      .run();
    const orphanMulti = engine.searchSessions('独家孤立短语 多短语测试', 5, 0);
    expect(orphanMulti).toHaveLength(1);
    expect(orphanMulti[0]).toMatchObject({
      sessionId: 's_fp_orphan',
      title: '孤立短语回退标题',
      snippet: '孤立短语回退标题',
    });
    expect(orphanMulti[0]!.entryId).toBeUndefined();

    // Filtered CJK phrase search with workspacePath and role (rejects excluded workspace, wrong role, and collisions)
    const wsOnly = engine.searchSessions('数据库', 10, 0, { workspacePath: '/ws/a', hitsPerSession: 3 });
    expect(wsOnly.map((h) => [h.sessionId, h.entryId, h.matchCount])).toEqual([
      ['s_fp_3', 'e_fp_3_a', 2],
      ['s_fp_collision', 'e_fp_c_ok', 1],
      ['s_fp_1', 'e_fp_1', 1],
    ]);
    const wsAndRole = engine.searchSessions('数据库', 10, 0, {
      workspacePath: '/ws/a',
      role: 'user',
      hitsPerSession: 3,
    });
    expect(wsAndRole.map((h) => [h.sessionId, h.entryId, h.role])).toEqual([
      ['s_fp_3', 'e_fp_3_u', 'user'],
      ['s_fp_collision', 'e_fp_c_ok', 'user'],
      ['s_fp_1', 'e_fp_1', 'user'],
    ]);
    const wsAssistant = engine.searchSessions('数据库', 10, 0, {
      workspacePath: '/ws/a',
      role: 'assistant',
    });
    expect(wsAssistant.map((h) => [h.sessionId, h.entryId])).toEqual([
      ['s_fp_3', 'e_fp_3_a'],
    ]);
  });
});

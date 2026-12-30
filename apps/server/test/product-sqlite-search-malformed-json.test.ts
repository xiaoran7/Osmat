import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import {
  buildSearchSessionsFtsLikeSql,
  buildSearchSessionsLikeSql,
  buildSessionSearchPlan,
  tokenizeForFts,
} from '../src/product-sqlite-search.js';

type InternalSqlite = {
  db: {
    prepare: (sql: string) => {
      all: (...args: unknown[]) => Array<Record<string, unknown>>;
      get: (...args: unknown[]) => Record<string, unknown> | undefined;
      run: (...args: unknown[]) => { changes?: number; lastInsertRowid?: number };
    };
  };
  stSearchFtsLike: { all: (...args: unknown[]) => Array<Record<string, unknown>> };
  stSearchLike: { all: (...args: unknown[]) => Array<Record<string, unknown>> };
};

const makeSession = (
  sessionId: string,
  title: string,
  updatedAt: string,
  entries: Array<{ id: string; content: string }>,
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

describe('ProductSqliteEngine malformed payload_json isolation in session search', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('isolates malformed and non-object payload_json rows across FTS-LIKE, LIKE, FTS, and title/preview searches without mutating stored rows', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-malformed-json-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    engine.scheduleCreateSession(
      makeSession('sess_healthy_cjk', '健康会话标题', '2026-12-20T00:00:01Z', [
        { id: 'e_cjk_1', content: '执行 会话/恢复 与 会话恢复 验证流程' },
      ]),
    );
    engine.scheduleCreateSession(
      makeSession('sess_healthy_punct', 'Punctuation & Emoji', '2026-12-20T00:00:02Z', [
        { id: 'e_punct_1', content: 'status foo-bar achieved 100% 🚀' },
      ]),
    );
    engine.scheduleCreateSession(
      makeSession('sess_corrupt_target', '损坏条目所属标题', '2026-12-20T00:00:03Z', [
        { id: 'e_corrupt_truncated', content: '占位 会话/恢复 foo-bar 100% 🚀 预览尾标' },
        { id: 'e_corrupt_empty', content: '占位 会话/恢复 foo-bar' },
        { id: 'e_corrupt_number', content: '占位 会话/恢复 foo-bar' },
        { id: 'e_corrupt_array', content: '占位 会话/恢复 foo-bar' },
        { id: 'e_corrupt_null_json', content: '占位 会话/恢复 foo-bar' },
      ]),
    );
    engine.flushSync();

    const internal = engine as unknown as InternalSqlite;
    // Update last_preview on sess_corrupt_target to a distinct value so preview-only LIKE/FTS-LIKE hits are testable.
    internal.db
      .prepare('UPDATE sessions SET last_preview = ? WHERE session_id = ?')
      .run('专属摘要/预览-标记', 'sess_corrupt_target');

    // Capture clean baseline hits for healthy sessions before injecting corrupted payload_json rows.
    const queries = ['会话/恢复', 'foo-bar', '100%', '🚀', '会话恢复', '健康会话标题'] as const;
    expect(buildSessionSearchPlan('会话/恢复', true).mode).toBe('fts-like');
    expect(buildSessionSearchPlan('foo-bar', true).mode).toBe('fts-like');
    expect(buildSessionSearchPlan('100%', true).mode).toBe('like');
    expect(buildSessionSearchPlan('🚀', true).mode).toBe('like');
    expect(buildSessionSearchPlan('会话恢复', true).mode).toBe('fts');

    const healthyBaseline = Object.fromEntries(
      queries.map((q) => [
        q,
        engine.searchSessions(q, 20).filter((h) => h.sessionId !== 'sess_corrupt_target'),
      ]),
    );

    const injectedPayloads: Record<string, string> = {
      e_corrupt_truncated: '{truncated-json',
      e_corrupt_empty: '',
      e_corrupt_number: '123',
      e_corrupt_array: '[1,2]',
      e_corrupt_null_json: 'null',
    };
    const updateEntry = internal.db.prepare(
      'UPDATE session_entries SET payload_json = ? WHERE session_id = ? AND entry_id = ?',
    );
    for (const [entryId, payload] of Object.entries(injectedPayloads)) {
      updateEntry.run(payload, 'sess_corrupt_target', entryId);
    }

    // PRAGMA quick_check(1) still passes even with corrupted payload_json text.
    const quickCheck = internal.db.prepare('PRAGMA quick_check(1)').get();
    expect(quickCheck && Object.values(quickCheck)[0]).toBe('ok');

    // FTS-LIKE queries must succeed directly via stSearchFtsLike without falling back to stSearchLike.
    const likeSpy = vi.spyOn(internal.stSearchLike, 'all');
    const ftsLikeCjk = engine.searchSessions('会话/恢复', 20);
    const ftsLikePunct = engine.searchSessions('foo-bar', 20);
    expect(likeSpy).not.toHaveBeenCalled();
    likeSpy.mockRestore();

    expect(ftsLikeCjk.map((h) => h.sessionId)).toEqual(['sess_healthy_cjk']);
    expect(ftsLikeCjk).toEqual(healthyBaseline['会话/恢复']);
    expect(ftsLikePunct.map((h) => h.sessionId)).toEqual(['sess_healthy_punct']);
    expect(ftsLikePunct).toEqual(healthyBaseline['foo-bar']);

    // LIKE queries (no FTS anchor) must skip malformed rows and return healthy baseline hits.
    const likePercent = engine.searchSessions('100%', 20);
    const likeEmoji = engine.searchSessions('🚀', 20);
    expect(likePercent.map((h) => h.sessionId)).toEqual(['sess_healthy_punct']);
    expect(likePercent).toEqual(healthyBaseline['100%']);
    expect(likeEmoji.map((h) => h.sessionId)).toEqual(['sess_healthy_punct']);
    expect(likeEmoji).toEqual(healthyBaseline['🚀']);

    // Pure FTS query and title/last_preview hits must continue working (including for the session with corrupt entries).
    const ftsCjk = engine.searchSessions('会话恢复', 20);
    expect(ftsCjk.filter((h) => h.sessionId !== 'sess_corrupt_target')).toEqual(healthyBaseline['会话恢复']);
    expect(engine.searchSessions('健康会话标题', 20)).toEqual(healthyBaseline['健康会话标题']);
    expect(engine.searchSessions('损坏条目所属标题', 20).map((h) => h.sessionId)).toEqual(['sess_corrupt_target']);
    expect(engine.searchSessions('专属摘要/预览-标记', 20).map((h) => h.sessionId)).toEqual(['sess_corrupt_target']);

    // Stored payload_json rows must remain untouched on disk (no silent mutation).
    const storedRows = internal.db
      .prepare('SELECT entry_id, payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC')
      .all('sess_corrupt_target');
    const storedMap = Object.fromEntries(storedRows.map((r) => [String(r.entry_id), String(r.payload_json)]));
    expect(storedMap).toEqual(injectedPayloads);
  });

  it('guards NULL, empty, truncated, and non-object payload_json in both lower and unicode_lower SQL builders', () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;

    const db = new sqliteMod.DatabaseSync(':memory:');
    cleanups.push(async () => { db.close(); });
    db.function?.('unicode_lower', { deterministic: true }, (value: unknown) =>
      typeof value === 'string' ? value.toLowerCase() : '',
    );

    db.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        last_preview TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE session_entries (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        payload_json TEXT
      );
      CREATE VIRTUAL TABLE session_fts USING fts5(
        body,
        content = '',
        contentless_delete = 1,
        detail = none,
        tokenize = 'unicode61'
      );
    `);

    db.prepare('INSERT INTO sessions (session_id, title, pinned, updated_at, last_preview) VALUES (?, ?, 0, ?, ?)').run(
      'sess_good',
      'Good Session',
      '2026-12-20T00:00:01Z',
      '',
    );
    db.prepare('INSERT INTO sessions (session_id, title, pinned, updated_at, last_preview) VALUES (?, ?, 0, ?, ?)').run(
      'sess_bad',
      'Bad Session',
      '2026-12-20T00:00:02Z',
      '',
    );

    const insertEntry = db.prepare(
      'INSERT INTO session_entries (session_id, entry_id, seq, payload_json) VALUES (?, ?, ?, ?)',
    );
    const insertFts = db.prepare(
      'INSERT INTO session_fts (rowid, body) VALUES (?, ?)',
    );

    const goodRes = insertEntry.run('sess_good', 'e_good', 0, JSON.stringify({ content: 'hello foo-bar 100% 🚀' }));
    insertFts.run(Number(goodRes.lastInsertRowid), tokenizeForFts('hello foo-bar 100% 🚀'));

    const malformedValues: Array<string | null> = [null, '', '{truncated-json', '123', '[1,2]', 'null'];
    malformedValues.forEach((val, idx) => {
      const res = insertEntry.run('sess_bad', `e_bad_${idx}`, idx, val);
      insertFts.run(Number(res.lastInsertRowid), tokenizeForFts('hello foo-bar 100% 🚀'));
    });

    for (const lowerFn of ['unicode_lower', 'lower'] as const) {
      const ftsLikeRows = db
        .prepare(buildSearchSessionsFtsLikeSql(lowerFn))
        .all('"bar"*', '%foo-bar%', '%foo-bar%', '%foo-bar%', 20, 0);
      expect(ftsLikeRows.map((r) => r.session_id)).toEqual(['sess_good']);
      expect(ftsLikeRows[0]?.matched_content).toBe('hello foo-bar 100% 🚀');

      const likeRows = db
        .prepare(buildSearchSessionsLikeSql(lowerFn))
        .all('%100\\%%', '%100\\%%', '%100\\%%', 20, 0);
      expect(likeRows.map((r) => r.session_id)).toEqual(['sess_good']);
      expect(likeRows[0]?.matched_content).toBe('hello foo-bar 100% 🚀');
    }
  });
});

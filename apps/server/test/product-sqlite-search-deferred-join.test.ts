/**
 * Regression tests for deferred `session_entries` payload joins in FTS5 / FTS-LIKE session search.
 * Verifies ordering, entry selection, snippet parity across CJK / emoji / punctuation / pagination / branch queries,
 * orphaned FTS rowid fallback, and EXPLAIN QUERY PLAN deferred-join structure.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { initProductSqliteSchema, type SqliteDatabaseLike } from '../src/product-sqlite-schema.js';
import {
  buildSearchSessionsFtsLikeSql,
  buildSessionSearchPlan,
  SQL_SEARCH_SESSIONS_FTS,
} from '../src/product-sqlite-search.js';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

const cleanupDirs: string[] = [];
const activeEngines: ProductSqliteEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeEntry(id: string, parentId: string | null, content: string, ts: string): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp: ts,
    kind: parentId === null ? 'user' : 'assistant',
    harnessMode: 'pi-sovereign',
    content,
  };
}

function makeSession(overrides: Partial<PersistentChatSession> & { sessionId: string; title: string }): PersistentChatSession {
  const updatedAt = overrides.updatedAt ?? '2026-12-01T00:00:00.000Z';
  return {
    pinned: false,
    archived: false,
    workspaceLabel: 'osmat',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: overrides.createdAt ?? updatedAt,
    updatedAt,
    todos: [],
    entries: [],
    ...overrides,
  };
}

afterEach(() => {
  while (activeEngines.length > 0) {
    activeEngines.pop()!.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore transient handle release */ }
  }
});

describe('FTS5 & FTS-LIKE deferred session_entries payload join', () => {
  it('stops literal search at the newest match per session, including when its title also matches', () => {
    const engine = new ProductSqliteEngine(makeTempDir('osmat-like-latest-'), { skipLegacyMigration: true });
    activeEngines.push(engine);
    const timestamp = '2026-12-01T00:00:00.000Z';
    engine.scheduleCreateSession(makeSession({
      sessionId: 'history', title: 'lib/', pinned: true,
      entries: [
        makeEntry('old', null, 'lib/old.ts', timestamp),
        makeEntry('latest', 'old', 'LIB/latest.ts', timestamp),
        makeEntry('other', 'latest', 'docs', timestamp),
      ],
    }));
    engine.scheduleCreateSession(makeSession({ sessionId: 'title', title: 'lib/', entries: [] }));
    engine.flushSync();
    const { db } = engine as unknown as { db: SqliteDatabaseLike };
    const inspected: string[] = [];
    db.function!('unicode_lower', { deterministic: true }, value => {
      inspected.push(String(value));
      return String(value).toLowerCase();
    });
    expect(engine.searchSessions('lib/', 1)).toMatchObject([{ sessionId: 'history', entryId: 'latest', snippet: 'LIB/latest.ts' }]);
    expect(inspected).toContain('LIB/latest.ts');
    expect(inspected).not.toContain('lib/old.ts');
    expect(engine.searchSessions('lib/', 1, 1)).toEqual([{ sessionId: 'title', title: 'lib/', updatedAt: timestamp, snippet: 'lib/' }]);
  });

  it('preserves session ordering (pinned DESC, updated_at DESC, session_id ASC), entry preference, latest entry selection, and pagination', () => {
    const engine = new ProductSqliteEngine(makeTempDir('osmat-fts-order-'), { debounceMs: 0, skipLegacyMigration: true });
    activeEngines.push(engine);

    // 1. Pinned session with BOTH title hit and two entry hits -> must prefer latest entry hit (e_pin_2) over e_pin_1 and __title__
    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_pin',
      title: '会话恢复置顶标题',
      pinned: true,
      updatedAt: '2026-12-01T00:01:00.000Z',
      entries: [
        makeEntry('e_pin_1', null, '较早的会话恢复日志片段', '2026-12-01T00:00:10.000Z'),
        makeEntry('e_pin_2', 'e_pin_1', '最新的会话恢复完成报告', '2026-12-01T00:01:00.000Z'),
      ],
    }));

    // 2. Unpinned newer session with title-only match -> entryId omitted, snippet from title
    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_title_only',
      title: '仅标题命中会话恢复',
      updatedAt: '2026-12-01T00:05:00.000Z',
      entries: [
        makeEntry('e_t_1', null, '正文不包含目标关键词', '2026-12-01T00:05:00.000Z'),
      ],
    }));

    // 3 & 4. Tie on updated_at -> must break ties by session_id ASC ('sess_tie_a' before 'sess_tie_b')
    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_tie_b',
      title: '并列时间 B',
      updatedAt: '2026-12-01T00:03:00.000Z',
      entries: [
        makeEntry('e_tb_1', null, '第二条并列会话恢复记录', '2026-12-01T00:03:00.000Z'),
      ],
    }));
    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_tie_a',
      title: '并列时间 A',
      updatedAt: '2026-12-01T00:03:00.000Z',
      entries: [
        makeEntry('e_ta_1', null, '第一条并列会话恢复记录', '2026-12-01T00:03:00.000Z'),
      ],
    }));
    engine.flushSync();

    expect(buildSessionSearchPlan('会话恢复', true).mode).toBe('fts');
    const allHits = engine.searchSessions('会话恢复', 20, 0);
    expect(allHits.map((h) => h.sessionId)).toEqual([
      'sess_pin',
      'sess_title_only',
      'sess_tie_a',
      'sess_tie_b',
    ]);

    // Entry hit preferred over title hit, and latest entry selected
    expect(allHits[0]!.entryId).toBe('e_pin_2');
    expect(allHits[0]!.snippet).toContain('最新的会话恢复完成报告');

    // Title-only hit omits entryId and extracts snippet from title
    expect(allHits[1]!.entryId).toBeUndefined();
    expect(allHits[1]!.snippet).toContain('仅标题命中会话恢复');

    // Pagination parity (limit + offset)
    const page1 = engine.searchSessions('会话恢复', 2, 0);
    const page2 = engine.searchSessions('会话恢复', 2, 2);
    expect(page1).toEqual(allHits.slice(0, 2));
    expect(page2).toEqual(allHits.slice(2, 4));
  });

  it('preserves punctuation (FTS-LIKE), emoji (LIKE fallback), and branch session search parity', () => {
    const engine = new ProductSqliteEngine(makeTempDir('osmat-fts-modes-'), { debounceMs: 0, skipLegacyMigration: true });
    activeEngines.push(engine);

    // Parent session with punctuation and emoji hits
    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_parent',
      title: '主干 会话/恢复 调试',
      updatedAt: '2026-12-01T01:00:00.000Z',
      entries: [
        makeEntry('e_p_1', null, '旧版路径 会话/恢复 方案 alpha', '2026-12-01T00:50:00.000Z'),
        makeEntry('e_p_2', 'e_p_1', '新版路径 会话/恢复 方案 beta 🚀🔥', '2026-12-01T01:00:00.000Z'),
      ],
    }));

    // Title-only punctuation match (exercises LEFT JOIN matched IS NULL branch in FTS-LIKE)
    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_punct_title',
      title: '标题含 会话/恢复 索引',
      pinned: true,
      updatedAt: '2026-12-01T00:30:00.000Z',
      entries: [
        makeEntry('e_pt_1', null, '无斜杠普通正文', '2026-12-01T00:30:00.000Z'),
      ],
    }));

    // Branched session forked from parent entry
    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_branch',
      title: '分支探索',
      parentSessionId: 'sess_parent',
      branchedFromEntryId: 'e_p_1',
      updatedAt: '2026-12-01T02:00:00.000Z',
      entries: [
        makeEntry('e_b_1', 'e_p_1', '分支继续验证 会话/恢复 与 数据库检索 性能', '2026-12-01T02:00:00.000Z'),
      ],
    }));
    engine.flushSync();

    // 1. Punctuation query uses fts-like mode
    expect(buildSessionSearchPlan('会话/恢复', true).mode).toBe('fts-like');
    const punctHits = engine.searchSessions('会话/恢复', 10, 0);
    expect(punctHits.map((h) => h.sessionId)).toEqual(['sess_punct_title', 'sess_branch', 'sess_parent']);
    expect(punctHits[0]!.entryId).toBeUndefined();
    expect(punctHits[0]!.snippet).toContain('标题含 会话/恢复 索引');
    expect(punctHits[1]!.entryId).toBe('e_b_1');
    expect(punctHits[1]!.snippet).toContain('分支继续验证 会话/恢复');
    expect(punctHits[2]!.entryId).toBe('e_p_2');
    expect(punctHits[2]!.snippet).toContain('新版路径 会话/恢复 方案 beta');

    // Pagination on FTS-LIKE
    expect(engine.searchSessions('会话/恢复', 1, 1)).toEqual([punctHits[1]]);

    // 2. Emoji query falls back to LIKE mode and finds exact entry
    expect(buildSessionSearchPlan('🚀🔥', true).mode).toBe('like');
    const emojiHits = engine.searchSessions('🚀🔥', 10, 0);
    expect(emojiHits).toHaveLength(1);
    expect(emojiHits[0]!.sessionId).toBe('sess_parent');
    expect(emojiHits[0]!.entryId).toBe('e_p_2');
    expect(emojiHits[0]!.snippet).toContain('🚀🔥');

    // 3. Branch CJK query hits branched session entry
    const branchHits = engine.searchSessions('数据库检索', 10, 0);
    expect(branchHits).toHaveLength(1);
    expect(branchHits[0]!.sessionId).toBe('sess_branch');
    expect(branchHits[0]!.entryId).toBe('e_b_1');
  });

  it('falls back to session title if an FTS entry rowid is orphaned from session_entries', () => {
    const dir = makeTempDir('osmat-fts-orphan-');
    const engine = new ProductSqliteEngine(dir, { debounceMs: 0, skipLegacyMigration: true });
    activeEngines.push(engine);

    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_orphan',
      title: '孤立索引回退标题',
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [
        makeEntry('e_o_1', null, '孤立全文索引测试词条', '2026-12-01T00:00:00.000Z'),
      ],
    }));
    engine.flushSync();
    engine.close();
    activeEngines.pop();

    // Remove the underlying session_entries row without deleting session_fts to simulate an orphaned FTS rowid
    const sqlite = tryLoadNodeSqlite()!;
    const rawDb = new sqlite.DatabaseSync(join(dir, 'osmat-product.db'));
    rawDb.prepare('DELETE FROM session_entries WHERE session_id = ?').run('sess_orphan');
    rawDb.close();

    const reopened = new ProductSqliteEngine(dir, { debounceMs: 0, skipLegacyMigration: true });
    activeEngines.push(reopened);
    const hits = reopened.searchSessions('孤立全文索引测试词条', 10, 0);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.sessionId).toBe('sess_orphan');
    expect(hits[0]!.entryId).toBeUndefined();
    expect(hits[0]!.snippet).toBe('孤立索引回退标题');
  });

  it('EXPLAIN QUERY PLAN confirms deferred session_entries lookup happens after paged CTE', () => {
    const sqlite = tryLoadNodeSqlite()!;
    const dir = makeTempDir('osmat-fts-eqp-');
    const db = new sqlite.DatabaseSync(join(dir, 'eqp.db'));
    try {
      const mode = initProductSqliteSchema(db);
      expect(mode).toBe('unicode61');
      db.function?.('unicode_lower', { deterministic: true }, (v: unknown) =>
        typeof v === 'string' ? v.toLowerCase() : '',
      );

      // 1. Pure FTS5 query: session_fts_map resolves session_id inside matched, and session_entries is ONLY joined at top-level (parent === 0) after paged
      const ftsPlan = db
        .prepare(`EXPLAIN QUERY PLAN ${SQL_SEARCH_SESSIONS_FTS}`)
        .all('"会话"', 20, 0) as Array<{ id: number; parent: number; detail: string }>;
      const ftsPagedNode = ftsPlan.find((r) => /\bpaged\b/i.test(r.detail));
      expect(ftsPagedNode).toBeDefined();
      expect(ftsPlan.some((r) => /SEARCH fm USING INTEGER PRIMARY KEY/i.test(r.detail))).toBe(true);
      const ftsEntryLookups = ftsPlan.filter((r) => /SEARCH e USING INTEGER PRIMARY KEY/i.test(r.detail));
      expect(ftsEntryLookups).toHaveLength(1);
      expect(ftsEntryLookups[0]!.parent).toBe(0);

      // 2. FTS-LIKE query: outer top-level (parent === 0) scans paged CTE and performs deferred INTEGER PRIMARY KEY lookup on session_entries
      const ftsLikePlan = db
        .prepare(`EXPLAIN QUERY PLAN ${buildSearchSessionsFtsLikeSql('lower')}`)
        .all('"会话"', '%会话/恢复%', '%会话/恢复%', '%会话/恢复%', 20, 0) as Array<{
          id: number;
          parent: number;
          detail: string;
        }>;
      const ftsLikePagedNode = ftsLikePlan.find((r) => /\bpaged\b/i.test(r.detail));
      expect(ftsLikePagedNode).toBeDefined();
      const topLevelFtsLikeEntries = ftsLikePlan.filter(
        (r) => r.parent === 0 && /SEARCH e USING INTEGER PRIMARY KEY/i.test(r.detail),
      );
      expect(topLevelFtsLikeEntries).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

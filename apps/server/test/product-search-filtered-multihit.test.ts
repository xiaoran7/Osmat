/**
 * Unit tests for filtered, pre-pagination, multi-hit cross-session search:
 * - HTTP 400 validation & parsing (`parseSessionSearchRequest`)
 * - SQLite FTS, FTS-LIKE, and LIKE multi-hit queries with role/time/workspace/group/model/archived filters
 * - Pre-pagination workspace filtering (no drop-off behind first 20 global sessions)
 * - In-memory fallback parity (`searchHotSessionsInMemory`)
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionEntryKind, SessionTreeEntry } from '@osmat/protocol';
import { parseSessionSearchRequest } from '../src/product-search-params.js';
import { ProductSqliteEngine } from '../src/product-sqlite.js';
import { buildSessionSearchPlan } from '../src/product-sqlite-search.js';
import { searchHotSessionsInMemory } from '../src/product-store-helpers.js';

const cleanupDirs: string[] = [];
const activeEngines: ProductSqliteEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeEntry(
  id: string,
  parentId: string | null,
  kind: SessionEntryKind,
  content: string,
  ts: string,
): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp: ts,
    kind,
    harnessMode: 'pi-sovereign',
    content,
  };
}

function makeSession(
  overrides: Partial<PersistentChatSession> & { sessionId: string; title: string },
): PersistentChatSession {
  const updatedAt = overrides.updatedAt ?? '2026-12-10T00:00:00.000Z';
  return {
    pinned: false,
    archived: false,
    workspaceLabel: 'osmat',
    workspacePath: '/ws/default',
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
    } catch { /* ignore */ }
  }
});

describe('parseSessionSearchRequest validation', () => {
  it('parses valid filter parameters and preserves backward-compatible defaults', () => {
    const bare = parseSessionSearchRequest(new URLSearchParams({ q: 'sqlite' }));
    expect(bare).toEqual({
      ok: true,
      query: 'sqlite',
      limit: 20,
      offset: 0,
      options: {},
    });

    const full = parseSessionSearchRequest(new URLSearchParams({
      q: '  config snippet  ',
      limit: '15',
      offset: '5',
      role: 'assistant',
      updatedAfter: '2026-12-01T00:00:00.000Z',
      workspacePath: '/ws/alpha',
      groupId: 'grp-1',
      modelId: 'gpt-5',
      includeArchived: 'false',
      hitsPerSession: '5',
    }));
    expect(full).toEqual({
      ok: true,
      query: 'config snippet',
      limit: 15,
      offset: 5,
      options: {
        role: 'assistant',
        updatedAfter: '2026-12-01T00:00:00.000Z',
        workspacePath: '/ws/alpha',
        groupId: 'grp-1',
        modelId: 'gpt-5',
        includeArchived: false,
        hitsPerSession: 5,
      },
    });
  });

  it('rejects invalid role, updatedAfter, includeArchived, and hitsPerSession with 400 error payload while clamping limit/offset', () => {
    const invalidCases: Array<Record<string, string>> = [
      { q: 'x', role: 'system' },
      { q: 'x', updatedAfter: 'not-a-timestamp' },
      { q: 'x', includeArchived: 'maybe' },
      { q: 'x', hitsPerSession: '0' },
      { q: 'x', hitsPerSession: '99' },
      { q: 'x', hitsPerSession: 'abc' },
    ];
    for (const params of invalidCases) {
      const parsed = parseSessionSearchRequest(new URLSearchParams(params));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toBe('invalid_search_param');
      }
    }
    const clamped = parseSessionSearchRequest(new URLSearchParams({ q: 'x', limit: '0', offset: '-5' }));
    expect(clamped).toEqual({ ok: true, query: 'x', limit: 1, offset: 0, options: {} });
  });
});

describe('SQLite filtered multi-hit search across FTS, FTS-LIKE, and LIKE modes', () => {
  it('returns up to hitsPerSession ordered matches plus total matchCount and applies role filters', () => {
    const engine = new ProductSqliteEngine(makeTempDir('osmat-multihit-'), { debounceMs: 0, skipLegacyMigration: true });
    activeEngines.push(engine);

    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_multi',
      title: 'Config tuning alpha/beta 🚀',
      workspacePath: '/ws/alpha',
      groupId: 'grp-infra',
      modelId: 'gpt-5',
      updatedAt: '2026-12-15T10:00:00.000Z',
      entries: [
        makeEntry('e1', null, 'user', 'First config tuning alpha/beta 🚀 prompt', '2026-12-15T09:00:00.000Z'),
        makeEntry('e2', 'e1', 'assistant', 'Second config tuning alpha/beta 🚀 answer', '2026-12-15T09:10:00.000Z'),
        makeEntry('e3', 'e2', 'tool_result', 'Third config tuning alpha/beta 🚀 tool output', '2026-12-15T09:20:00.000Z'),
        makeEntry('e4', 'e3', 'assistant', 'Fourth config tuning alpha/beta 🚀 revised answer', '2026-12-15T09:30:00.000Z'),
      ],
    }));

    engine.scheduleCreateSession(makeSession({
      sessionId: 'sess_title_only',
      title: 'Only title mentions tuning alpha/beta 🚀',
      workspacePath: '/ws/alpha',
      updatedAt: '2026-12-16T10:00:00.000Z',
      entries: [
        makeEntry('et1', null, 'user', 'Unrelated body text', '2026-12-16T10:00:00.000Z'),
      ],
    }));
    engine.flushSync();

    // Test all three query modes: FTS, FTS-LIKE, and LIKE
    const queries = [
      { q: 'tuning', expectedMode: 'fts' as const },
      { q: 'alpha/beta', expectedMode: 'fts-like' as const },
      { q: '🚀', expectedMode: 'like' as const },
    ];

    for (const { q, expectedMode } of queries) {
      expect(buildSessionSearchPlan(q, true).mode).toBe(expectedMode);

      // Unfiltered multi-hit: capped at hitsPerSession=2, newest-first, matchCount=4
      const allHits = engine.searchSessions(q, 10, 0, { hitsPerSession: 2 });
      expect(allHits.map((h) => h.sessionId)).toEqual(['sess_title_only', 'sess_multi']);
      const multi = allHits[1]!;
      expect(multi.matchCount).toBe(4);
      expect(multi.entryId).toBe('e4');
      expect(multi.matches?.map((m) => m.entryId)).toEqual(['e4', 'e3']);

      // Role=assistant excludes title-only session and returns both assistant hits (e4, e2)
      const assistantHits = engine.searchSessions(q, 10, 0, { role: 'assistant', hitsPerSession: 5 });
      expect(assistantHits.map((h) => h.sessionId)).toEqual(['sess_multi']);
      expect(assistantHits[0]!.matchCount).toBe(2);
      expect(assistantHits[0]!.matches?.map((m) => m.entryId)).toEqual(['e4', 'e2']);

      // Role=tool matches tool_result
      const toolHits = engine.searchSessions(q, 10, 0, { role: 'tool', hitsPerSession: 5 });
      expect(toolHits).toHaveLength(1);
      expect(toolHits[0]!.entryId).toBe('e3');
      expect(toolHits[0]!.matchCount).toBe(1);
    }
  });

  it('applies workspacePath, groupId, modelId, updatedAfter, and includeArchived BEFORE pagination', () => {
    const engine = new ProductSqliteEngine(makeTempDir('osmat-prepage-'), { debounceMs: 0, skipLegacyMigration: true });
    activeEngines.push(engine);

    // Insert 25 newer sessions in /ws/other so a naive post-fetch limit=20 would drop /ws/target completely
    for (let i = 0; i < 25; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 20, 12, i, 0)).toISOString();
      engine.scheduleCreateSession(makeSession({
        sessionId: `other_${String(i).padStart(2, '0')}`,
        title: `Other session ${i}`,
        workspacePath: '/ws/other',
        groupId: 'grp-other',
        modelId: 'gpt-4o',
        updatedAt: ts,
        entries: [makeEntry(`eo_${i}`, null, 'assistant', 'Shared migration keyword inside other workspace', ts)],
      }));
    }

    // Older target workspace sessions: one active, one archived
    engine.scheduleCreateSession(makeSession({
      sessionId: 'target_active',
      title: 'Target active',
      workspacePath: '/ws/target',
      groupId: 'grp-target',
      modelId: 'gpt-5',
      archived: false,
      updatedAt: '2026-12-10T10:00:00.000Z',
      entries: [
        makeEntry('ta_1', null, 'assistant', 'Shared migration keyword earlier hit', '2026-12-10T09:00:00.000Z'),
        makeEntry('ta_2', 'ta_1', 'assistant', 'Shared migration keyword latest hit', '2026-12-10T10:00:00.000Z'),
      ],
    }));
    engine.scheduleCreateSession(makeSession({
      sessionId: 'target_archived',
      title: 'Target archived',
      workspacePath: '/ws/target',
      groupId: 'grp-target',
      modelId: 'gpt-5',
      archived: true,
      updatedAt: '2026-12-11T10:00:00.000Z',
      entries: [makeEntry('tar_1', null, 'assistant', 'Shared migration keyword archived hit', '2026-12-11T10:00:00.000Z')],
    }));
    engine.flushSync();

    // Workspace filter applied BEFORE limit=5, offset=0 -> finds target sessions despite 25 newer /ws/other sessions
    const activeOnly = engine.searchSessions('migration', 5, 0, {
      workspacePath: '/ws/target',
      groupId: 'grp-target',
      modelId: 'gpt-5',
      includeArchived: false,
      hitsPerSession: 5,
    });
    expect(activeOnly.map((h) => h.sessionId)).toEqual(['target_active']);
    expect(activeOnly[0]!.matchCount).toBe(2);
    expect(activeOnly[0]!.matches?.map((m) => m.entryId)).toEqual(['ta_2', 'ta_1']);

    // includeArchived: true returns both target_archived and target_active
    const withArchived = engine.searchSessions('migration', 5, 0, {
      workspacePath: '/ws/target',
      includeArchived: true,
    });
    expect(withArchived.map((h) => h.sessionId)).toEqual(['target_archived', 'target_active']);

    // updatedAfter filters out target_active (2026-12-10) while keeping target_archived (2026-12-11)
    const recentOnly = engine.searchSessions('migration', 5, 0, {
      workspacePath: '/ws/target',
      updatedAfter: '2026-12-11T00:00:00.000Z',
    });
    expect(recentOnly.map((h) => h.sessionId)).toEqual(['target_archived']);
  });
});

describe('In-memory fallback searchHotSessionsInMemory parity', () => {
  it('applies filters pre-pagination and returns ordered multi-hit matches with matchCount', () => {
    const sessions: PersistentChatSession[] = [];
    for (let i = 0; i < 22; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 20, 12, i, 0)).toISOString();
      sessions.push(makeSession({
        sessionId: `noise_${i}`,
        title: `Noise ${i}`,
        workspacePath: '/ws/noise',
        updatedAt: ts,
        entries: [makeEntry(`en_${i}`, null, 'user', 'cache invalidation noise', ts)],
      }));
    }
    sessions.push(makeSession({
      sessionId: 'mem_target',
      title: 'Memory Target',
      workspacePath: '/ws/mem',
      groupId: 'grp-mem',
      modelId: 'claude-4',
      updatedAt: '2026-12-12T10:00:00.000Z',
      entries: [
        makeEntry('m1', null, 'user', 'first cache invalidation question', '2026-12-12T09:00:00.000Z'),
        makeEntry('m2', 'm1', 'assistant', 'first cache invalidation answer', '2026-12-12T09:10:00.000Z'),
        makeEntry('m3', 'm2', 'assistant', 'second cache invalidation answer', '2026-12-12T09:20:00.000Z'),
      ],
    }));

    const hits = searchHotSessionsInMemory(sessions, 'cache invalidation', 5, 0, {
      workspacePath: '/ws/mem',
      groupId: 'grp-mem',
      modelId: 'claude-4',
      role: 'assistant',
      includeArchived: false,
      hitsPerSession: 5,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.sessionId).toBe('mem_target');
    expect(hits[0]!.matchCount).toBe(2);
    expect(hits[0]!.matches?.map((m) => m.entryId)).toEqual(['m3', 'm2']);
  });
});

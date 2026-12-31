/**
 * Unit & regression tests for cold linear SQLite session pagination and v12 -> v13 `has_branches` migration.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { ProductStore } from '../src/product-store.js';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import {
  buildSessionPageFromFull,
  hasSessionBranches,
  isStrictlyLinearSessionEntries,
  readColdBranchPage,
  tryBuildColdSessionPage,
} from '../src/session-page-helpers.js';

const TS = '2026-12-27T00:00:00.000Z';

function mkEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
  extra?: Partial<SessionTreeEntry>,
): SessionTreeEntry {
  return { id, parentId, timestamp: TS, kind, harnessMode: 'pi-sovereign', content, ...extra };
}

function makeLinearEntries(count: number, withTodo = false): SessionTreeEntry[] {
  const out: SessionTreeEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `e-${i}`;
    const parentId = i === 0 ? null : `e-${i - 1}`;
    if (withTodo && i === 3) {
      out.push(mkEntry(id, parentId, 'tool_result', JSON.stringify({
        ok: true,
        todos: [{ id: 'todo-1', title: 'Linear task', status: 'in_progress' }],
      }), { toolName: 'todo_write', toolStatus: 'completed' }));
    } else {
      out.push(mkEntry(id, parentId, i % 2 === 0 ? 'user' : 'assistant', `Message ${i}`));
    }
  }
  return out;
}

describe('cold linear SQLite session pagination & v12 -> v13 migration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
    return dir;
  }

  function clearHotCache(store: ProductStore): void {
    for (const id of store['history'].sessions.keys()) store['history'].evict(id);
  }

  function getHotSessionIds(store: ProductStore): string[] {
    return Array.from(store['history'].sessions.keys());
  }

  it('classifies strict linearity consistently with protocol session-tree semantics', () => {
    expect(isStrictlyLinearSessionEntries([])).toBe(true);
    expect(isStrictlyLinearSessionEntries([mkEntry('u1', null, 'user', 'hi')])).toBe(true);
    expect(isStrictlyLinearSessionEntries(makeLinearEntries(5))).toBe(true);
    // Legacy flat with at least one non-user entry is linear
    expect(isStrictlyLinearSessionEntries([
      mkEntry('u1', null, 'user', 'hi'),
      mkEntry('a1', null, 'assistant', 'hello'),
      mkEntry('u2', null, 'user', 'next'),
    ])).toBe(true);
    // All-user flat is NOT linear (root siblings)
    expect(isStrictlyLinearSessionEntries([
      mkEntry('u1', null, 'user', 'root 1'),
      mkEntry('u2', null, 'user', 'root 2'),
    ])).toBe(false);
    // Branched tree is NOT linear
    expect(isStrictlyLinearSessionEntries([
      mkEntry('u1', null, 'user', 'hi'),
      mkEntry('a1', 'u1', 'assistant', 'r1'),
      mkEntry('a2', 'u1', 'assistant', 'r2'),
    ])).toBe(false);
    // Continued flat (flat prefix + tree-linked tail) is NOT strictly linear
    expect(isStrictlyLinearSessionEntries([
      mkEntry('u1', null, 'user', 'hi'),
      mkEntry('a1', null, 'assistant', 'r1'),
      mkEntry('u2', 'a1', 'user', 'next'),
    ])).toBe(false);
    expect(hasSessionBranches(makeLinearEntries(3))).toBe(false);
  });

  it('matches buildSessionPageFromFull byte-for-byte on cold linear, legacy-flat, and empty sessions without populating hotSessions', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await makeTempDir('osmat-cold-linear-parity-');

    const seed = new ProductStore({ dataDir });
    seed.createSession({ sessionId: 's_linear', title: 'Linear', entries: makeLinearEntries(25, true) });
    seed.createSession({
      sessionId: 's_legacy_flat',
      title: 'Legacy Flat',
      entries: [
        mkEntry('f1', null, 'user', 'flat 1'),
        mkEntry('f2', null, 'assistant', 'flat 2'),
        mkEntry('f3', null, 'user', 'flat 3'),
        mkEntry('f4', null, 'assistant', 'flat 4'),
      ],
    });
    seed.createSession({ sessionId: 's_empty', title: 'Empty', entries: [] });
    await seed.flush();
    seed.close();

    const store = new ProductStore({ dataDir });
    cleanups.push(async () => { store.close(); });

    const optionMatrix = [
      { activeBranchOnly: true, tail: true, limit: 10 },
      { activeBranchOnly: true, tail: true, limit: 10, offset: 5 },
      { activeBranchOnly: true, tail: true, limit: 10, offset: 30 },
      { activeBranchOnly: true, tail: false, limit: 10, offset: 0 },
      { activeBranchOnly: true, tail: false, limit: 7, offset: 8 },
      { activeBranchOnly: true, tail: false, limit: 10, offset: 50 },
      { activeBranchOnly: false, tail: true, limit: 10 },
      { activeBranchOnly: false, tail: true, limit: 10, offset: 6 },
      { activeBranchOnly: false, tail: false, limit: 10, offset: 0 },
      { activeBranchOnly: false, tail: false, limit: 6, offset: 9 },
      { activeBranchOnly: true, tail: true },
    ];

    for (const sessionId of ['s_linear', 's_legacy_flat', 's_empty']) {
      // Load reference full session once on a separate store to compare byte-for-byte
      const refStore = new ProductStore({ dataDir });
      const refFull = refStore.getSession(sessionId)!;
      refStore.close();

      for (const opts of optionMatrix) {
        clearHotCache(store);
        const coldPage = store.getSessionPage(sessionId, opts);
        expect(getHotSessionIds(store)).toEqual([]);
        const expected = buildSessionPageFromFull(refFull, opts);
        expect(coldPage).toEqual(expected);
        store.getSession(sessionId);
        expect(store.getSessionPage(sessionId, opts)).toEqual(expected);
      }
    }
  });

  it('bounds large SQLite histories, counts edits once and preserves active runs and persisted attachments', async () => {
    if (!tryLoadNodeSqlite()) return;
    const store = new ProductStore({ dataDir: await makeTempDir('osmat-history-budget-') });
    const photo = mkEntry('photo', null, 'user', 'image', {
      images: [{ mediaType: 'image/png', dataBase64: 'a'.repeat(3 * 1024 * 1024) }],
    });
    try {
      store.createSession({ sessionId: 'active', entries: [photo] });
      store.registerRun('run', 'active');
      store.createSession({ sessionId: 'old', entries: [photo] });
      store.appendSessionEntriesFast('old', [photo, photo]);
      expect(getHotSessionIds(store)).toEqual(['active', 'old']);
      store.createSession({ sessionId: 'next' });
      store.appendSessionEntriesFast('next', [photo]);
      expect(getHotSessionIds(store)).toEqual(['active', 'next']);
      expect(store['history'].indexes.has('old')).toBe(false);
      expect(store.getSession('old')?.entries[0]?.images).toEqual(photo.images);
      expect(getHotSessionIds(store)).toEqual(['active', 'old']);
      store.finishRun('run');
      store.appendSessionEntriesFast('old', [mkEntry('photo', null, 'user', 'edited')]);
      store.getSession('next');
      expect(getHotSessionIds(store)).toEqual(['active', 'old', 'next']);
    } finally {
      store.close();
    }
  });

  it('drops idle SQLite history independently without losing active or memory-only sessions', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await makeTempDir('osmat-idle-sessions-');
    const store = new ProductStore({ dataDir });
    const memory = new ProductStore();
    vi.useFakeTimers();
    try {
      for (const sessionId of ['idle', 'active', 'recent']) {
        store.createSession({ sessionId });
        store.appendSessionEntriesFast(sessionId, makeLinearEntries(10));
      }
      const page = store.getSessionPage('idle', { limit: 2, tail: true });
      memory.createSession({ sessionId: 'memory', entries: makeLinearEntries(10) });
      store.registerRun('run', 'active');
      await store.flush();
      vi.advanceTimersByTime(40_000);
      store.getSession('recent');
      vi.advanceTimersByTime(20_001);
      expect(getHotSessionIds(store)).toEqual(['active', 'recent']);
      expect(store.getSessionPage('idle', { limit: 2, tail: true })).toEqual(page);
      store.finishRun('run');
      vi.advanceTimersByTime(60_000);
      expect(getHotSessionIds(store)).toEqual([]);
      expect(store.appendSessionEntriesFast('idle', [mkEntry('e-9', 'e-8', 'assistant', 'edited')])).toBe(true);
      expect(store.getSession('idle')?.entries).toHaveLength(10);
      expect(store.getSession('idle')?.entries.at(-1)?.content).toBe('edited');
      expect(memory.getSession('memory')?.entries).toHaveLength(10);
      vi.advanceTimersByTime(59_999);
      store.updateSessionTodosFast('idle', []);
      vi.advanceTimersByTime(1);
      expect(getHotSessionIds(store)).toEqual(['idle']);
      vi.advanceTimersByTime(60_000);
      expect(getHotSessionIds(store)).toEqual([]);
    } finally {
      store.close();
      memory.close();
      vi.useRealTimers();
    }
  });

  it('does not populate hotSessions for cold linear active-branch tail-100 reads on 300-entry sessions', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await makeTempDir('osmat-cold-hot-evict-');

    const seed = new ProductStore({ dataDir });
    seed.createSession({ sessionId: 's_big', title: 'Big Linear' });
    seed.appendSessionEntriesFast('s_big', makeLinearEntries(300));
    await seed.flush();
    seed.close();

    const store = new ProductStore({ dataDir });
    cleanups.push(async () => { store.close(); });
    expect(getHotSessionIds(store)).toEqual([]);

    const tailPage = store.getSessionPage('s_big', { activeBranchOnly: true, tail: true, limit: 100 });
    expect(tailPage?.session.entries).toHaveLength(100);
    expect(tailPage?.session.entries[0]?.id).toBe('e-200');
    expect(tailPage?.session.entries[99]?.id).toBe('e-299');
    expect(tailPage?.offset).toBe(200);
    expect(tailPage?.hasMore).toBe(true);
    expect(tailPage?.siblingBranches).toEqual({});
    expect(getHotSessionIds(store)).toEqual([]);

    const olderPage = store.getSessionPage('s_big', { activeBranchOnly: true, offset: 100, limit: 100 });
    expect(olderPage?.session.entries).toHaveLength(100);
    expect(olderPage?.session.entries[0]?.id).toBe('e-100');
    expect(olderPage?.session.entries[99]?.id).toBe('e-199');
    const choice = store.updateSession('s_big', { modelId: 'adjustable', effort: 'high' }, { summary: true });
    expect(choice).toMatchObject({ entryCount: 300, entries: [], effort: 'high', modelId: 'adjustable' });
    await store.flush();
    expect(getHotSessionIds(store)).toEqual([]);
    store.close();
    const reopened = new ProductStore({ dataDir });
    cleanups.push(async () => { reopened.close(); });
    const restored = reopened.getSessionPage('s_big', { activeBranchOnly: true, tail: true, limit: 1 });
    expect(restored?.session).toMatchObject({ modelId: 'adjustable', effort: 'high', entries: [{ id: 'e-299' }] });
    expect(getHotSessionIds(reopened)).toEqual([]);
  });

  it.each([13, 14])('opens a pre-index v%d database and cold-pages the existing fork without rewriting it', async (version) => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = await makeTempDir('osmat-v13-branch-index-');
    const seed = new ProductStore({ dataDir });
    try {
      const entries = [...makeLinearEntries(4), mkEntry('alt', 'e-2', 'assistant', 'alternative')];
      seed.createSession({ sessionId: 'fork', title: 'Fork', entries, activeLeafId: 'alt' });
      await seed.flush();
    } finally {
      seed.close();
    }
    const database = new sqlite.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
      if (version === 13) {
        database.exec('ALTER TABLE sessions DROP COLUMN permission_policy;');
        database.exec('ALTER TABLE sessions DROP COLUMN assistant_id; ALTER TABLE sessions DROP COLUMN assistant_instruction; PRAGMA user_version = 13;');
      }
      database.exec('DROP INDEX idx_entries_branch_nodes');
    } finally {
      database.close();
    }

    const store = new ProductStore({ dataDir });
    cleanups.push(async () => { store.close(); });
    const page = store.getSessionPage('fork', { activeBranchOnly: true, tail: true, limit: 2 });
    expect(page?.session.entries.map(entry => entry.id)).toEqual(['e-2', 'alt']);
    expect(page?.siblingBranches?.alt?.total).toBe(2);
    expect(getHotSessionIds(store)).toEqual([]);
    expect(store.getSession('fork')?.entries.map(entry => entry.id)).toEqual(['e-0', 'e-1', 'e-2', 'e-3', 'alt']);
  });

  it('pages a non-contiguous fork with off-page todos without caching other branches', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await makeTempDir('osmat-branch-pages-');
    const store = new ProductStore({ dataDir });
    cleanups.push(async () => { store.close(); });
    const entries = makeLinearEntries(650, true);
    entries.push(mkEntry('alt', 'e-500', 'assistant', 'new answer'));
    entries.push(mkEntry('other', 'e-649', 'tool_result', '{"todos":[]}', { toolName: 'todo_write' }));
    for (const sessionId of ['old', 'new']) {
      store.createSession({ sessionId, title: sessionId, entries, activeLeafId: sessionId === 'old' ? 'other' : 'alt' });
    }
    await store.flush();
    for (const sessionId of ['old', 'new']) {
      const full = store.getSession(sessionId)!;
      clearHotCache(store);
      for (const options of [{ tail: true }, { tail: true, offset: 100 }, { offset: 480 }, { offset: 800 }]) {
        const opts = { ...options, limit: 100, activeBranchOnly: true };
        const page = store.getSessionPage(sessionId, opts);
        expect(page).toEqual(buildSessionPageFromFull(full, opts));
        expect(getHotSessionIds(store)).toEqual([]);
        if (sessionId === 'new') expect(page?.session.todos[0]?.title).toBe('Linear task');
      }
    }
  });

  it('keeps forks, root siblings and non-tail pages cold, falling back only on malformed data', async () => {
    if (!tryLoadNodeSqlite()) return;
    const sqliteMod = tryLoadNodeSqlite()!;
    const dataDir = await makeTempDir('osmat-cold-fallback-');

    const seed = new ProductStore({ dataDir });
    // 1. Branched session
    seed.createSession({
      sessionId: 's_branched',
      title: 'Branched',
      entries: [
        mkEntry('u1', null, 'user', 'q1'),
        mkEntry('a1', 'u1', 'assistant', 'r1'),
        mkEntry('a2', 'u1', 'assistant', 'r2'),
      ],
      activeLeafId: 'a2',
    });
    // 2. All-user flat session
    seed.createSession({
      sessionId: 's_all_user',
      title: 'All User Flat',
      entries: [
        mkEntry('u1', null, 'user', 'root 1'),
        mkEntry('u2', null, 'user', 'root 2'),
      ],
      activeLeafId: 'u2',
    });
    // 3. Linear session with non-tail activeLeafId
    seed.createSession({
      sessionId: 's_non_tail',
      title: 'Non-tail Leaf',
      entries: makeLinearEntries(6),
      activeLeafId: 'e-2',
    });
    // 4. Linear session with explicit root activeLeafId: null
    seed.createSession({
      sessionId: 's_root_null',
      title: 'Explicit Root',
      entries: makeLinearEntries(4),
      activeLeafId: null,
    });
    // 5. Linear session whose SQLite row will be corrupted with malformed JSON
    seed.createSession({
      sessionId: 's_malformed',
      title: 'Malformed JSON',
      entries: makeLinearEntries(5),
    });
    expect(seed.getSessionPage('s_malformed', { tail: true, limit: 1 })?.contextSummary?.entryCount).toBe(5);
    await seed.flush();
    seed.close();

    // Corrupt one payload_json row in s_malformed directly in SQLite
    const rawDb = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    rawDb.exec("UPDATE session_entries SET payload_json = '{not-json' WHERE session_id = 's_malformed' AND seq = 4;");
    rawDb.close();

    const store = new ProductStore({ dataDir });
    cleanups.push(async () => { store.close(); });

    for (const sessionId of ['s_branched', 's_all_user', 's_non_tail', 's_root_null', 's_malformed']) {
      clearHotCache(store);
      const page = store.getSessionPage(sessionId, { activeBranchOnly: true, tail: true, limit: 10 });
      expect(getHotSessionIds(store)).toEqual(sessionId === 's_malformed' ? [sessionId] : []);
      const full = store.getSession(sessionId)!;
      expect(page).toEqual(buildSessionPageFromFull(full, { activeBranchOnly: true, tail: true, limit: 10 }));
    }

    // Branched session preserves siblingBranches descriptors
    const branchedPage = store.getSessionPage('s_branched', { activeBranchOnly: true, tail: true, limit: 10 });
    expect(branchedPage?.siblingBranches?.a2?.total).toBe(2);
    // All-user flat returns only [u2] and root sibling descriptor
    const allUserPage = store.getSessionPage('s_all_user', { activeBranchOnly: true, tail: true, limit: 10 });
    expect(allUserPage?.session.entries.map((e) => e.id)).toEqual(['u2']);
    expect(allUserPage?.siblingBranches?.u2?.total).toBe(2);
    // Explicit root activeLeafId: null returns empty active branch
    const rootNullPage = store.getSessionPage('s_root_null', { activeBranchOnly: true, tail: true, limit: 10 });
    expect(rootNullPage?.session.entries).toEqual([]);
  });

  it('maintains hasBranches across appendSessionEntriesFast and truncateSessionEntries', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await makeTempDir('osmat-has-branches-lifecycle-');

    const store = new ProductStore({ dataDir });
    cleanups.push(async () => { store.close(); });
    store.createSession({ sessionId: 's_life', title: 'Lifecycle' });
    store.appendSessionEntriesFast('s_life', [
      mkEntry('u1', null, 'user', 'q1'),
      mkEntry('a1', 'u1', 'assistant', 'r1'),
    ]);
    await store.flush();

    clearHotCache(store);
    expect(store.getSessionPage('s_life', { activeBranchOnly: true, tail: true, limit: 10 })?.session.entries).toHaveLength(2);
    expect(getHotSessionIds(store)).toEqual([]);

    // Append a fork from u1 -> becomes branched
    store.appendSessionEntriesFast('s_life', [mkEntry('a2', 'u1', 'assistant', 'r2')]);
    await store.flush();

    clearHotCache(store);
    const branchedPage = store.getSessionPage('s_life', { activeBranchOnly: true, tail: true, limit: 10 });
    expect(branchedPage?.siblingBranches?.a2?.total).toBe(2);
    expect(getHotSessionIds(store)).toEqual([]);

    // Truncate before a2 -> back to strictly linear [u1, a1]
    store.truncateSessionEntries('s_life', { beforeEntryId: 'a2' });
    // Move activeLeafId to tail a1 so cold linear tail fast path applies again
    store.updateSession('s_life', { activeLeafId: 'a1' });
    await store.flush();

    clearHotCache(store);
    const linearAgain = store.getSessionPage('s_life', { activeBranchOnly: true, tail: true, limit: 10 });
    expect(linearAgain?.session.entries.map((e) => e.id)).toEqual(['u1', 'a1']);
    expect(linearAgain?.siblingBranches).toEqual({});
    expect(getHotSessionIds(store)).toEqual([]);
  });

  it('backfills has_branches accurately during SQLite v12 -> v13 migration', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await makeTempDir('osmat-v12-to-v13-');

    const seed = new ProductStore({ dataDir });
    seed.createSession({ sessionId: 's_mig_linear', title: 'Linear', entries: makeLinearEntries(4) });
    seed.createSession({
      sessionId: 's_mig_flat',
      title: 'Legacy Flat',
      entries: [mkEntry('f1', null, 'user', 'hi'), mkEntry('f2', null, 'assistant', 'yo')],
    });
    seed.createSession({
      sessionId: 's_mig_branched',
      title: 'Branched',
      entries: [
        mkEntry('u1', null, 'user', 'q1'),
        mkEntry('a1', 'u1', 'assistant', 'r1'),
        mkEntry('a2', 'u1', 'assistant', 'r2'),
      ],
    });
    seed.createSession({
      sessionId: 's_mig_all_user',
      title: 'All User',
      entries: [mkEntry('u1', null, 'user', 'r1'), mkEntry('u2', null, 'user', 'r2')],
    });
    seed.createSession({ sessionId: 's_mig_malformed', title: 'Malformed', entries: makeLinearEntries(2) });
    await seed.flush();
    seed.close();

    // Downgrade DB to v12 by dropping has_branches and corrupting one entry in s_mig_malformed
    const rawDb = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    rawDb.exec("UPDATE session_entries SET payload_json = 'broken' WHERE session_id = 's_mig_malformed' AND seq = 1;");
    rawDb.exec('ALTER TABLE sessions DROP COLUMN has_branches; PRAGMA user_version = 12;');
    rawDb.close();

    const upgraded = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { upgraded.close(); });

    const internal = upgraded as unknown as {
      db: { prepare: (sql: string) => { get: () => Record<string, unknown> | undefined } };
    };
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
    expect(upgraded.getSessionMeta('s_mig_linear')?.hasBranches).toBe(false);
    expect(upgraded.getSessionMeta('s_mig_flat')?.hasBranches).toBe(false);
    expect(upgraded.getSessionMeta('s_mig_branched')?.hasBranches).toBe(true);
    expect(upgraded.getSessionMeta('s_mig_all_user')?.hasBranches).toBe(true);
    expect(upgraded.getSessionMeta('s_mig_malformed')?.hasBranches).toBe(true);
  });

  it('keeps cold and hot session page todos identical after explicit updateSession and updateSessionTodosFast patches', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await makeTempDir('osmat-cold-hot-todo-parity-');
    const patchedTodos = [{ id: 'todo-1', title: 'Patched linear task', status: 'completed' as const }];

    const seed = new ProductStore({ dataDir });
    seed.createSession({ sessionId: 's_todo_patch', title: 'Todo Patch', entries: makeLinearEntries(12, true) });
    const updated = seed.updateSession('s_todo_patch', { todos: patchedTodos });
    expect(updated?.todos).toEqual(patchedTodos);
    await seed.flush();
    seed.close();

    const store1 = new ProductStore({ dataDir });
    cleanups.push(async () => { store1.close(); });
    const opts = { activeBranchOnly: true, tail: true, limit: 5 };
    const coldPage1 = store1.getSessionPage('s_todo_patch', opts);
    expect(getHotSessionIds(store1)).toEqual([]);
    expect(coldPage1?.session.todos).toEqual(patchedTodos);

    const full1 = store1.getSession('s_todo_patch')!;
    expect(full1.todos).toEqual(patchedTodos);
    const hotPage1 = store1.getSessionPage('s_todo_patch', opts);
    expect(hotPage1).toEqual(coldPage1);
    expect(hotPage1).toEqual(buildSessionPageFromFull(full1, opts));

    // Explicit clear to [] via updateSessionTodosFast must persist across cold and hot reads
    store1.updateSessionTodosFast('s_todo_patch', []);
    await store1.flush();

    const store2 = new ProductStore({ dataDir });
    cleanups.push(async () => { store2.close(); });
    const coldPage2 = store2.getSessionPage('s_todo_patch', opts);
    expect(getHotSessionIds(store2)).toEqual([]);
    expect(coldPage2?.session.todos).toEqual([]);

    const full2 = store2.getSession('s_todo_patch')!;
    expect(full2.todos).toEqual([]);
    const hotPage2 = store2.getSessionPage('s_todo_patch', opts);
    expect(hotPage2).toEqual(coldPage2);
    expect(hotPage2).toEqual(buildSessionPageFromFull(full2, opts));
  });

  it('keeps cold branched session page todos identical to hot reads after explicit patches and [] clears', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await makeTempDir('osmat-cold-branch-todo-parity-');
    const patchedTodos = [{ id: 'todo-b', title: 'Patched branch task', status: 'completed' as const }];
    const entries = [...makeLinearEntries(12, true), mkEntry('alt', 'e-8', 'assistant', 'branched reply')];

    const seed = new ProductStore({ dataDir });
    seed.createSession({ sessionId: 's_branch_todo', title: 'Branched Todo', entries, activeLeafId: 'alt' });
    expect(seed.updateSession('s_branch_todo', { todos: patchedTodos })?.todos).toEqual(patchedTodos);
    await seed.flush();
    seed.close();

    const opts = { activeBranchOnly: true, tail: true, limit: 5 };
    const store1 = new ProductStore({ dataDir });
    cleanups.push(async () => { store1.close(); });
    const coldPage1 = store1.getSessionPage('s_branch_todo', opts);
    expect(getHotSessionIds(store1)).toEqual([]);
    expect(coldPage1?.session.todos).toEqual(patchedTodos);
    const full1 = store1.getSession('s_branch_todo')!;
    expect(store1.getSessionPage('s_branch_todo', opts)).toEqual(coldPage1);
    expect(buildSessionPageFromFull(full1, opts)).toEqual(coldPage1);

    store1.updateSessionTodosFast('s_branch_todo', []);
    await store1.flush();

    const store2 = new ProductStore({ dataDir });
    cleanups.push(async () => { store2.close(); });
    const coldPage2 = store2.getSessionPage('s_branch_todo', opts);
    expect(getHotSessionIds(store2)).toEqual([]);
    expect(coldPage2?.session.todos).toEqual([]);
    const full2 = store2.getSession('s_branch_todo')!;
    expect(store2.getSessionPage('s_branch_todo', opts)).toEqual(coldPage2);
    expect(buildSessionPageFromFull(full2, opts)).toEqual(coldPage2);
  });

  it('deduplicates duplicate entry IDs in writeSessionFullSync so entryCount, seq, and cold paging stay consistent after reopen', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await makeTempDir('osmat-dup-entry-count-');

    const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    seed.scheduleCreateSession({
      sessionId: 's_dup_linear',
      title: 'Dup Linear',
      pinned: false,
      archived: false,
      workspaceLabel: '.osmat-workspace',
      agentId: 'osmat',
      strengthProfile: 'auto',
      effort: '',
      modelId: '',
      harnessMode: 'pi-sovereign',
      createdAt: TS,
      updatedAt: TS,
      todos: [],
      entries: [
        mkEntry('u1', null, 'user', 'q1'),
        mkEntry('a1', 'u1', 'assistant', 'draft reply'),
        mkEntry('a1', 'u1', 'assistant', 'final reply'),
      ],
    });
    seed.scheduleCreateSession({
      sessionId: 's_dup_move',
      title: 'Dup Move',
      pinned: false,
      archived: false,
      workspaceLabel: '.osmat-workspace',
      agentId: 'osmat',
      strengthProfile: 'auto',
      effort: '',
      modelId: '',
      harnessMode: 'pi-sovereign',
      createdAt: TS,
      updatedAt: TS,
      todos: [],
      entries: [
        mkEntry('u1', null, 'user', 'stale prompt'),
        mkEntry('a1', 'u1', 'assistant', 'reply'),
        mkEntry('u1', null, 'user', 'updated prompt'),
      ],
    });
    seed.flushSync();
    seed.close();

    const reopened = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { reopened.close(); });
    const rawDb = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    cleanups.push(async () => { rawDb.close(); });

    const listed = new Map(reopened.listSessionMeta(true).map((m) => [m.sessionId, m]));

    // 1. Linear duplicate: last-write-wins content, contiguous seq, cold linear & branch pages succeed
    const linearMeta = reopened.getSessionMeta('s_dup_linear')!;
    expect(linearMeta.entryCount).toBe(2);
    expect(listed.get('s_dup_linear')?.entryCount).toBe(2);
    const linearRows = rawDb.prepare(
      'SELECT entry_id, seq, payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC',
    ).all('s_dup_linear') as Array<{ entry_id: string; seq: number; payload_json: string }>;
    expect(linearRows.map((r) => [r.entry_id, r.seq])).toEqual([['u1', 0], ['a1', 1]]);
    expect((JSON.parse(linearRows[1]!.payload_json) as SessionTreeEntry).content).toBe('final reply');

    const linearColdPage = tryBuildColdSessionPage(reopened, linearMeta, { activeBranchOnly: true, tail: true, limit: 10 });
    expect(linearColdPage).toBeDefined();
    expect(linearColdPage?.totalEntries).toBe(2);
    expect(linearColdPage?.session.entries.map((e) => e.content)).toEqual(['q1', 'final reply']);
    const linearBranchPage = readColdBranchPage(rawDb, linearMeta, { activeBranchOnly: true, tail: true, limit: 10 });
    expect(linearBranchPage).toBeDefined();
    expect(linearBranchPage?.totalEntries).toBe(2);

    // 2. Non-adjacent duplicate: last-write-wins moves entry to final position with contiguous seq 0..1
    const moveMeta = reopened.getSessionMeta('s_dup_move')!;
    expect(moveMeta.entryCount).toBe(2);
    expect(listed.get('s_dup_move')?.entryCount).toBe(2);
    const moveRows = rawDb.prepare(
      'SELECT entry_id, seq, payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC',
    ).all('s_dup_move') as Array<{ entry_id: string; seq: number; payload_json: string }>;
    expect(moveRows.map((r) => [r.entry_id, r.seq])).toEqual([['a1', 0], ['u1', 1]]);
    expect((JSON.parse(moveRows[1]!.payload_json) as SessionTreeEntry).content).toBe('updated prompt');

    const moveColdPage = tryBuildColdSessionPage(reopened, moveMeta, { activeBranchOnly: true, tail: true, limit: 10 });
    expect(moveColdPage).toBeDefined();
    const moveBranchPage = readColdBranchPage(rawDb, moveMeta, { activeBranchOnly: true, tail: true, limit: 10 });
    expect(moveBranchPage).toBeDefined();
  });

  it('retains distinct entry_${i} keys for entries missing id in writeSessionFullSync', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await makeTempDir('osmat-missing-entry-id-');

    const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    const missing0 = { parentId: null, timestamp: TS, kind: 'user', harnessMode: 'pi-sovereign', content: 'anon 0' } as unknown as SessionTreeEntry;
    const missing1 = { parentId: null, timestamp: TS, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'anon 1' } as unknown as SessionTreeEntry;
    seed.scheduleCreateSession({
      sessionId: 's_missing_ids',
      title: 'Missing IDs',
      pinned: false,
      archived: false,
      workspaceLabel: '.osmat-workspace',
      agentId: 'osmat',
      strengthProfile: 'auto',
      effort: '',
      modelId: '',
      harnessMode: 'pi-sovereign',
      createdAt: TS,
      updatedAt: TS,
      todos: [],
      entries: [missing0, missing1, mkEntry('e-valid', null, 'user', 'named')],
    });
    seed.flushSync();
    seed.close();

    const reopened = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { reopened.close(); });
    const rawDb = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    cleanups.push(async () => { rawDb.close(); });

    expect(reopened.getSessionMeta('s_missing_ids')?.entryCount).toBe(3);
    const rows = rawDb.prepare(
      'SELECT entry_id, seq, payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC',
    ).all('s_missing_ids') as Array<{ entry_id: string; seq: number; payload_json: string }>;
    expect(rows.map((r) => [r.entry_id, r.seq])).toEqual([
      ['entry_0', 0],
      ['entry_1', 1],
      ['e-valid', 2],
    ]);
    expect(rows.map((r) => (JSON.parse(r.payload_json) as SessionTreeEntry).content)).toEqual([
      'anon 0',
      'anon 1',
      'named',
    ]);
  });
});

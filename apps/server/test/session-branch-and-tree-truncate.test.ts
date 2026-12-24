/**
 * Regressions for #126: branch allowedTools & activeLeafId persistence across SQLite reopens,
 * pure O(N) tree-aware truncation preserving sibling branches, and dangling parentId safety.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { truncateSessionTreeEntries, type PersistentChatSession } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Branch allowedTools/activeLeafId persistence & tree-aware truncation (#126)', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('guards against dangling parentId in truncateSessionTreeEntries', () => {
    const now = '2026-12-22T00:00:00.000Z';
    const entries = [
      { id: 'e1', parentId: null, timestamp: now, kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'root' },
      { id: 'e2', parentId: 'missing-parent', timestamp: now, kind: 'assistant' as const, harnessMode: 'pi-sovereign' as const, content: 'orphan' },
      { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'child' },
    ];
    const pruned = truncateSessionTreeEntries(entries, { beforeEntryId: 'e2' });
    expect(pruned?.entries.map((e) => e.id)).toEqual(['e1']);
    expect(pruned?.activeLeafId).toBe('e1');
  });

  it('persists branch allowedTools & activeLeafId and performs tree-aware truncation across SQLite reopens', async () => {
    const dataDir = makeTempDir('osmat-tree-persist-');
    const wsDir = makeTempDir('osmat-tree-ws-');
    const now = '2026-12-22T00:00:00.000Z';

    let branchId = '';
    const store1 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      store1.createSession({ sessionId: 'sess_tree', title: 'Tree Session' });
      store1.allowToolInSession('sess_tree', 'read_file');
      store1.allowToolInSession('sess_tree', 'grep_search');
      store1.appendSessionEntries('sess_tree', [
        { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
        { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A1' },
        { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'A2' },
        { id: 'e4', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'B1' },
        { id: 'e5', parentId: 'e4', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'B2' },
      ]);

      const branched = store1.branchSession('sess_tree', 'e4', 'Branch B1');
      expect(branched).toBeDefined();
      branchId = branched!.sessionId;
      expect(branched!.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
      expect(branched!.allowedTools).toEqual(['read_file', 'grep_search']);
      expect(branched!.activeLeafId).toBe('e4');

      const afterE2 = store1.truncateSessionEntries('sess_tree', { afterEntryId: 'e2' });
      expect(afterE2?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e4', 'e5']);
      expect(afterE2?.activeLeafId).toBe('e2');

      const beforeE2 = store1.truncateSessionEntries('sess_tree', { beforeEntryId: 'e2' });
      expect(beforeE2?.entries.map((e) => e.id)).toEqual(['e1', 'e4', 'e5']);
      expect(beforeE2?.activeLeafId).toBe('e1');

      store1.createSession({
        sessionId: 'sess_root_cut', title: 'Root Cut',
        entries: [
          { id: 'r1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
          { id: 'r2', parentId: 'r1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'child' },
        ],
      });
      const rootCut = store1.truncateSessionEntries('sess_root_cut', { beforeEntryId: 'r1' });
      expect(rootCut?.entries).toEqual([]);
      expect(rootCut?.activeLeafId).toBeNull();

      store1.createSession({
        sessionId: 'sess_keep', title: 'Keep Count',
        entries: [
          { id: 'k1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: '1' },
          { id: 'k2', parentId: 'k1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: '2' },
        ],
      });
      expect(store1.truncateSessionEntries('sess_keep', { keepCount: 1 })?.activeLeafId).toBe('k1');
      const keepZero = store1.truncateSessionEntries('sess_keep', { keepCount: 0 });
      expect(keepZero?.entries).toEqual([]);
      expect(keepZero?.activeLeafId).toBeUndefined();

      await store1.flush();
    } finally {
      store1.close();
    }

    const store2 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      const reopenedBranch = store2.getSession(branchId);
      expect(reopenedBranch?.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
      expect(reopenedBranch?.allowedTools).toEqual(['read_file', 'grep_search']);
      expect(reopenedBranch?.activeLeafId).toBe('e4');

      const reopenedTree = store2.getSession('sess_tree');
      expect(reopenedTree?.entries.map((e) => e.id)).toEqual(['e1', 'e4', 'e5']);
      expect(reopenedTree?.activeLeafId).toBe('e1');
      expect(reopenedTree?.allowedTools).toEqual(['read_file', 'grep_search']);

      expect(store2.getSession('sess_root_cut')?.activeLeafId).toBeNull();
      expect(store2.getSession('sess_keep')?.activeLeafId).toBeUndefined();
    } finally {
      store2.close();
    }
  });

  it('preserves allowedTools & activeLeafId over HTTP branch/truncate endpoints across server restarts', async () => {
    const dataDir = makeTempDir('osmat-v2-tree-data-');
    const workspaceDir = makeTempDir('osmat-v2-tree-ws-');

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const now = '2026-12-22T00:00:00.000Z';
    srv1.productStore.createSession({
      sessionId: 'sess_tree', title: 'Multi-branch Session',
      allowedTools: [' read_file ', 'grep_search', 'read_file'],
    });
    srv1.productStore.appendSessionEntries('sess_tree', [
      { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
      { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'branch A1' },
      { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'branch A2' },
      { id: 'e4', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'branch B1' },
      { id: 'e5', parentId: 'e4', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'branch B2' },
    ]);

    const { session: branched } = (await (await fetch(`${url1}/v1/sessions/sess_tree/branch`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ entryId: 'e4', newTitle: 'Branch B1' }),
    })).json()) as { session: PersistentChatSession };
    expect(branched.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
    expect(branched.allowedTools).toEqual(['read_file', 'grep_search']);
    expect(branched.activeLeafId).toBe('e4');

    const { session: afterE2 } = (await (await fetch(`${url1}/v1/sessions/sess_tree/truncate`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ afterEntryId: 'e2' }),
    })).json()) as { session: PersistentChatSession };
    expect(afterE2.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e4', 'e5']);
    expect(afterE2.activeLeafId).toBe('e2');

    const { session: beforeE4 } = (await (await fetch(`${url1}/v1/sessions/sess_tree/truncate`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ beforeEntryId: 'e4' }),
    })).json()) as { session: PersistentChatSession };
    expect(beforeE4.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(beforeE4.activeLeafId).toBe('e1');

    srv1.productStore.createSession({ sessionId: 'sess_flat', title: 'Legacy Flat' });
    srv1.productStore.appendSessionEntries('sess_flat', [
      { id: 'f1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'flat 1' },
      { id: 'f2', parentId: null, timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'flat 2' },
      { id: 'f3', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'flat 3' },
    ]);
    const { session: flatTrunc } = (await (await fetch(`${url1}/v1/sessions/sess_flat/truncate`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ beforeEntryId: 'f3' }),
    })).json()) as { session: PersistentChatSession };
    expect(flatTrunc.entries.map((e) => e.id)).toEqual(['f1', 'f2']);
    expect(flatTrunc.activeLeafId).toBe('f2');

    await srv1.shutdown();
    activeServers.pop();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const { session: reloadedBranch } = (await (await fetch(`${url2}/v1/sessions/${branched.sessionId}`)).json()) as { session: PersistentChatSession };
    expect(reloadedBranch.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
    expect(reloadedBranch.allowedTools).toEqual(['read_file', 'grep_search']);
    expect(reloadedBranch.activeLeafId).toBe('e4');

    const { session: reloadedTree } = (await (await fetch(`${url2}/v1/sessions/sess_tree`)).json()) as { session: PersistentChatSession };
    expect(reloadedTree.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(reloadedTree.activeLeafId).toBe('e1');
    expect(reloadedTree.allowedTools).toEqual(['read_file', 'grep_search']);
  });

  it('follows activeLeafId on omitted/blank branchSession and filters branch=active when paging (hot & cold SQLite)', async () => {
    const dataDir = makeTempDir('osmat-active-branch-data-');
    const workspaceDir = makeTempDir('osmat-active-branch-ws-');
    const now = '2026-12-23T00:00:00.000Z';

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    // Multi-branch tree: root e1 -> Branch A (e2 -> e3) and Branch B (e4 -> e5)
    srv1.productStore.createSession({ sessionId: 'sess_multi', title: 'Multi Branch' });
    srv1.productStore.appendSessionEntries('sess_multi', [
      { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
      { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A1' },
      { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'A2' },
      { id: 'e4', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'B1' },
      { id: 'e5', parentId: 'e4', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'B2' },
    ]);
    // Switch activeLeafId back to Branch A (e3)
    srv1.productStore.updateSession('sess_multi', { activeLeafId: 'e3' });

    // 1. Omitted entryId branches from activeLeafId (Branch A), not full array / e5
    const branchFromActive = srv1.productStore.branchSession('sess_multi');
    expect(branchFromActive).toBeDefined();
    expect(branchFromActive!.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(branchFromActive!.branchedFromEntryId).toBe('e3');
    expect(branchFromActive!.activeLeafId).toBe('e3');

    // Blank entryId over HTTP behaves identically
    const httpBranchRes = await fetch(`${url1}/v1/sessions/sess_multi/branch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ entryId: '   ', newTitle: 'HTTP Active Branch' }),
    });
    expect(httpBranchRes.status).toBe(200);
    const { session: httpBranched } = (await httpBranchRes.json()) as { session: PersistentChatSession };
    expect(httpBranched.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    expect(httpBranched.branchedFromEntryId).toBe('e3');
    expect(httpBranched.activeLeafId).toBe('e3');

    // Explicit missing entryId still returns undefined / 404
    expect(srv1.productStore.branchSession('sess_multi', 'missing-entry')).toBeUndefined();
    const missingRes = await fetch(`${url1}/v1/sessions/sess_multi/branch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ entryId: 'missing-entry' }),
    });
    expect(missingRes.status).toBe(404);

    // 2. Paginated GET /v1/sessions/:id?branch=active&limit=2&offset=0 returns only Branch A entries
    const page0 = (await (await fetch(`${url1}/v1/sessions/sess_multi?branch=active&limit=2&offset=0`)).json()) as {
      session: PersistentChatSession; totalEntries: number;
    };
    expect(page0.totalEntries).toBe(3);
    expect(page0.session.entries.map((e) => e.id)).toEqual(['e1', 'e2']);

    const page1 = (await (await fetch(`${url1}/v1/sessions/sess_multi?branch=active&limit=2&offset=2`)).json()) as {
      session: PersistentChatSession; totalEntries: number;
    };
    expect(page1.totalEntries).toBe(3);
    expect(page1.session.entries.map((e) => e.id)).toEqual(['e3']);

    // Paginated GET without branch=active still returns full tree
    const fullPage = (await (await fetch(`${url1}/v1/sessions/sess_multi?limit=2&offset=0`)).json()) as {
      session: PersistentChatSession; totalEntries: number;
    };
    expect(fullPage.totalEntries).toBe(5);
    expect(fullPage.session.entries.map((e) => e.id)).toEqual(['e1', 'e2']);

    // 3. Explicit activeLeafId === null (root) branches to empty transcript with activeLeafId: null
    srv1.productStore.createSession({
      sessionId: 'sess_null_leaf',
      title: 'Root Leaf',
      entries: [
        { id: 'n1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'one' },
        { id: 'n2', parentId: 'n1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'two' },
      ],
      activeLeafId: null,
    });
    const branchedNull = srv1.productStore.branchSession('sess_null_leaf');
    expect(branchedNull).toBeDefined();
    expect(branchedNull!.entries).toEqual([]);
    expect(branchedNull!.activeLeafId).toBeNull();
    expect(branchedNull!.branchedFromEntryId).toBeUndefined();

    const nullPage = (await (await fetch(`${url1}/v1/sessions/sess_null_leaf?branch=active&limit=10&offset=0`)).json()) as {
      session: PersistentChatSession; totalEntries: number;
    };
    expect(nullPage.totalEntries).toBe(0);
    expect(nullPage.session.entries).toEqual([]);

    // 4. Stale activeLeafId pointing to deleted/missing entry falls back cleanly to empty branch
    srv1.productStore.createSession({
      sessionId: 'sess_stale_leaf',
      title: 'Stale Leaf',
      entries: [
        { id: 's1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'one' },
      ],
      activeLeafId: 'deleted-leaf-id',
    });
    const branchedStale = srv1.productStore.branchSession('sess_stale_leaf');
    expect(branchedStale).toBeDefined();
    expect(branchedStale!.entries).toEqual([]);
    expect(branchedStale!.branchedFromEntryId).toBeUndefined();
    expect(branchedStale!.activeLeafId).toBeUndefined();

    // 5. Legacy flat session (all parentId: null, activeLeafId: undefined) keeps full history on branchSession()
    srv1.productStore.createSession({
      sessionId: 'sess_legacy_flat',
      title: 'Legacy Flat',
      entries: [
        { id: 'lf1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'flat 1' },
        { id: 'lf2', parentId: null, timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'flat 2' },
      ],
    });
    const branchedFlat = srv1.productStore.branchSession('sess_legacy_flat');
    expect(branchedFlat).toBeDefined();
    expect(branchedFlat!.entries.map((e) => e.id)).toEqual(['lf1', 'lf2']);
    expect(branchedFlat!.branchedFromEntryId).toBe('lf2');
    expect(branchedFlat!.activeLeafId).toBe('lf2');

    // 6. Cold SQLite reopen: getSessionPage with activeBranchOnly walks parent pointers instead of raw seq rows
    await srv1.shutdown();
    activeServers.pop();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const coldPage = (await (await fetch(`${url2}/v1/sessions/sess_multi?branch=active&limit=2&offset=1`)).json()) as {
      session: PersistentChatSession; totalEntries: number;
    };
    expect(coldPage.totalEntries).toBe(3);
    expect(coldPage.session.entries.map((e) => e.id)).toEqual(['e2', 'e3']);
  });

  it('does not leak trunk source.todos when branching from empty root, historical entry, or stale leaf', () => {
    const dataDir = makeTempDir('osmat-branch-todos-data-');
    const wsDir = makeTempDir('osmat-branch-todos-ws-');
    const now = '2026-12-24T00:00:00.000Z';
    const trunkTodos = [{ id: 't1', title: 'Latest trunk task', status: 'in_progress' as const }];

    const store = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      // 1. Legacy session without todo_write entries: only branching at the current effective leaf inherits source.todos
      store.createSession({
        sessionId: 'sess_legacy_todos',
        title: 'Legacy Todos',
        entries: [
          { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
          { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A1' },
          { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'A2' },
        ],
        activeLeafId: 'e3',
        todos: trunkTodos,
      });

      const fromEarlier = store.branchSession('sess_legacy_todos', 'e1', 'Earlier');
      expect(fromEarlier?.entries.map((e) => e.id)).toEqual(['e1']);
      expect(fromEarlier?.todos).toEqual([]);

      const fromCurrentExplicit = store.branchSession('sess_legacy_todos', 'e3', 'Current Explicit');
      expect(fromCurrentExplicit?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
      expect(fromCurrentExplicit?.todos).toEqual(trunkTodos);

      const fromCurrentImplicit = store.branchSession('sess_legacy_todos', undefined, 'Current Implicit');
      expect(fromCurrentImplicit?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
      expect(fromCurrentImplicit?.todos).toEqual(trunkTodos);

      // 2. Explicit empty root (activeLeafId: null) must never inherit source.todos
      store.createSession({
        sessionId: 'sess_null_todos',
        title: 'Null Root Todos',
        entries: [
          { id: 'n1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'one' },
        ],
        activeLeafId: null,
        todos: trunkTodos,
      });
      const fromNullRoot = store.branchSession('sess_null_todos');
      expect(fromNullRoot?.entries).toEqual([]);
      expect(fromNullRoot?.activeLeafId).toBeNull();
      expect(fromNullRoot?.todos).toEqual([]);

      // Historical explicit branch while activeLeafId === null also does not inherit source.todos
      const fromNullExplicit = store.branchSession('sess_null_todos', 'n1');
      expect(fromNullExplicit?.entries.map((e) => e.id)).toEqual(['n1']);
      expect(fromNullExplicit?.todos).toEqual([]);

      // 3. Stale activeLeafId falls back to empty branch with empty todos
      store.createSession({
        sessionId: 'sess_stale_todos',
        title: 'Stale Todos',
        entries: [
          { id: 's1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'one' },
        ],
        activeLeafId: 'missing-leaf',
        todos: trunkTodos,
      });
      const fromStale = store.branchSession('sess_stale_todos');
      expect(fromStale?.entries).toEqual([]);
      expect(fromStale?.todos).toEqual([]);

      // 4. Historical branch with an actual todo_write snapshot on its ancestor path still resolves that snapshot
      const historicTodos = [{ id: 'h1', title: 'Historic task', status: 'completed' as const }];
      store.createSession({
        sessionId: 'sess_historic_todo_write',
        title: 'Historic Todo Write',
        entries: [
          { id: 'h1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'start' },
          {
            id: 'h2', parentId: 'h1', timestamp: now, kind: 'tool_result', harnessMode: 'pi-sovereign',
            toolName: 'todo_write', toolStatus: 'completed',
            content: JSON.stringify({ ok: true, todos: historicTodos }),
          },
          { id: 'h3', parentId: 'h2', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'later' },
        ],
        activeLeafId: 'h3',
        todos: trunkTodos,
      });
      const fromHistoricWrite = store.branchSession('sess_historic_todo_write', 'h2');
      expect(fromHistoricWrite?.todos).toEqual(historicTodos);
    } finally {
      store.close();
    }
  });
});

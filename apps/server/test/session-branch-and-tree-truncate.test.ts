/**
 * Regressions for #126: branch allowedTools & activeLeafId persistence across SQLite reopens,
 * pure O(N) tree-aware truncation preserving sibling branches, and dangling parentId safety.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveBranchPreview,
  projectActiveBranchEntries,
  truncateSessionTreeEntries,
  type PersistentChatSession,
  type SessionTreeEntry,
} from '@osmat/protocol';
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

  it('projects active branch entries and derives branch previews in @osmat/protocol', () => {
    const now = '2026-12-24T00:00:00.000Z';
    const mk = (
      id: string,
      parentId: string | null,
      kind: SessionTreeEntry['kind'],
      content: string,
    ): SessionTreeEntry => ({
      id,
      parentId,
      timestamp: now,
      kind,
      harnessMode: 'pi-sovereign',
      content,
    });

    // Empty and explicit root (activeLeafId: null)
    expect(projectActiveBranchEntries([], undefined)).toEqual([]);
    expect(deriveBranchPreview([], undefined)).toBe('');
    const legacyFlat = [
      mk('f1', null, 'user', 'flat question'),
      mk('f2', null, 'assistant', '  flat   answer\nwith   spaces  '),
    ];
    expect(projectActiveBranchEntries(legacyFlat, null)).toEqual([]);
    expect(deriveBranchPreview(legacyFlat, null)).toBe('');

    // Legacy flat session returns shallow copy and normalized preview
    const projectedFlat = projectActiveBranchEntries(legacyFlat, undefined);
    expect(projectedFlat).toEqual(legacyFlat);
    expect(projectedFlat).not.toBe(legacyFlat);
    expect(deriveBranchPreview(legacyFlat, undefined)).toBe('flat answer with spaces');

    // Missing leaf returns empty
    expect(projectActiveBranchEntries(legacyFlat, 'missing-id')).toEqual([]);
    expect(deriveBranchPreview(legacyFlat, 'missing-id')).toBe('');

    // Cycle protection terminates cleanly
    const cyclic = [
      mk('c1', 'c2', 'user', 'cycle one'),
      mk('c2', 'c1', 'assistant', 'cycle two'),
    ];
    expect(projectActiveBranchEntries(cyclic, 'c2').map((e) => e.id)).toEqual(['c1', 'c2']);

    // Leading flat legacy prefix preserved when continued by parent-linked turns
    const mixedLegacy = [
      mk('u1', null, 'user', 'legacy user'),
      mk('a1', null, 'assistant', 'legacy assistant'),
      mk('u2', 'a1', 'user', 'tree follow-up'),
      mk('t1', 'u2', 'tool_result', 'tool output should not become preview'),
    ];
    expect(projectActiveBranchEntries(mixedLegacy, 't1').map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 't1']);
    expect(deriveBranchPreview(mixedLegacy, 't1')).toBe('tree follow-up');

    // Pure flat legacy history ending on a user entry preserves prior flat prefix
    const pureFlatUserLeaf = [
      mk('user1', null, 'user', 'first question'),
      mk('assistant1', null, 'assistant', 'first reply'),
      mk('user2', null, 'user', 'second question'),
    ];
    expect(projectActiveBranchEntries(pureFlatUserLeaf, 'user2').map((e) => e.id)).toEqual([
      'user1', 'assistant1', 'user2',
    ]);
    // Root-branched user siblings (no non-user entries in prefix) remain isolated
    const rootUserSiblings = [
      mk('ru1', null, 'user', 'root branch v1'),
      mk('ru2', null, 'user', 'root branch v2'),
    ];
    expect(projectActiveBranchEntries(rootUserSiblings, 'ru2').map((e) => e.id)).toEqual(['ru2']);

    // Preview truncates normalized text to 140 chars and skips whitespace-only entries
    const longText = `  ${'a'.repeat(160)}  `;
    const previewEntries = [
      mk('p1', null, 'user', longText),
      mk('p2', 'p1', 'assistant', '   \n\t  '),
    ];
    const preview = deriveBranchPreview(previewEntries, 'p2');
    expect(preview).toHaveLength(140);
    expect(preview).toBe('a'.repeat(140));
  });

  it('keeps nested Markdown fences inside tool results and the following answer outside', () => {
    const store = new ProductStore({
      dataDir: makeTempDir('osmat-export-data-'), workspaceRoot: makeTempDir('osmat-export-ws-'),
    });
    const common = { timestamp: '2026-12-24T00:00:00.000Z', harnessMode: 'pi-sovereign' } as const;
    const output = '```js\n1+1\n```\n## Install';
    try {
      store.createSession({ sessionId: 'nested', title: 'Tool output' });
      store.appendSessionEntries('nested', [
        { ...common, id: 't', parentId: null, kind: 'tool_result', toolName: 'exec_shell', content: output },
        { ...common, id: 'a', parentId: 't', kind: 'assistant', content: 'Answer' },
      ]);
      const { markdown } = store.exportSessionMarkdown('nested')!;
      expect(markdown).toContain(['````text', output, '````', '', '### Assistant'].join('\n'));
      expect(markdown).toMatch(/\n\nAnswer\n$/);
    } finally {
      store.close();
    }
  });

  it('isolates Markdown exports and persists active-branch lastPreview across switches, root truncation, legacy flat sessions, and SQLite cold restarts', async () => {
    const dataDir = makeTempDir('osmat-export-preview-data-');
    const wsDir = makeTempDir('osmat-export-preview-ws-');
    const now = '2026-12-24T00:00:00.000Z';

    const store1 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      // 1. Multi-branch session: Root -> Branch A (with todo_write), Branch B (with todo_write), Aborted Branch C (no todo_write)
      store1.createSession({ sessionId: 'sess_multi_export', title: 'Multi Branch Export' });
      store1.appendSessionEntries('sess_multi_export', [
        { id: 'u0', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'Shared root prompt' },
        {
          id: 'a_todo', parentId: 'u0', timestamp: now, kind: 'tool_result', harnessMode: 'pi-sovereign',
          toolName: 'todo_write', toolStatus: 'completed',
          content: JSON.stringify({ ok: true, todos: [{ id: 'ta1', title: 'Branch A secret todo', status: 'in_progress' }] }),
        },
        { id: 'a1', parentId: 'a_todo', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Branch A final answer' },
        {
          id: 'b_todo', parentId: 'u0', timestamp: now, kind: 'tool_result', harnessMode: 'pi-sovereign',
          toolName: 'todo_write', toolStatus: 'completed',
          content: JSON.stringify({ ok: true, todos: [{ id: 'tb1', title: 'Branch B active todo', status: 'completed' }] }),
        },
        { id: 'b1', parentId: 'b_todo', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Branch B final answer' },
        { id: 'c1', parentId: 'u0', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'Branch C aborted prompt' },
      ], [{ id: 'ta1', title: 'Branch A secret todo', status: 'in_progress' }]);

      // Active leaf is c1 (Aborted Branch C): export must exclude Branch A/B messages and have no Checklist
      expect(store1.listSessionSummaries().find((s) => s.sessionId === 'sess_multi_export')?.lastPreview).toBe('Branch C aborted prompt');
      const exportC = store1.exportSessionMarkdown('sess_multi_export')!;
      expect(exportC.markdown).toContain('Shared root prompt');
      expect(exportC.markdown).toContain('Branch C aborted prompt');
      expect(exportC.markdown).not.toContain('Branch A final answer');
      expect(exportC.markdown).not.toContain('Branch B final answer');
      expect(exportC.markdown).not.toContain('## Checklist');
      expect(exportC.markdown).not.toContain('Branch A secret todo');
      expect(exportC.markdown).not.toContain('Branch B active todo');

      // Switch to Branch B (b1): export only Branch B messages & todos, preview updates immediately
      store1.updateSession('sess_multi_export', { activeLeafId: 'b1' });
      expect(store1.listSessionSummaries().find((s) => s.sessionId === 'sess_multi_export')?.lastPreview).toBe('Branch B final answer');
      const exportB = store1.exportSessionMarkdown('sess_multi_export')!;
      expect(exportB.markdown).toContain('Shared root prompt');
      expect(exportB.markdown).toContain('Branch B final answer');
      expect(exportB.markdown).toContain('## Checklist');
      expect(exportB.markdown).toContain('- [x] Branch B active todo');
      expect(exportB.markdown).not.toContain('Branch A final answer');
      expect(exportB.markdown).not.toContain('Branch A secret todo');
      expect(exportB.markdown).not.toContain('Branch C aborted prompt');

      // Switch to Branch A (a1): preview updates immediately and persists across SQLite cold start
      store1.updateSession('sess_multi_export', { activeLeafId: 'a1' });
      expect(store1.listSessionSummaries().find((s) => s.sessionId === 'sess_multi_export')?.lastPreview).toBe('Branch A final answer');

      // 2. Root-truncated session (activeLeafId: null) with sibling entries and legacy fallback todos
      store1.createSession({
        sessionId: 'sess_root_null',
        title: 'Root Truncated',
        entries: [
          { id: 'r1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'Root prompt 1' },
          { id: 'r2', parentId: 'r1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Branch reply 1' },
          { id: 'r3', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'Root prompt 2' },
        ],
        todos: [{ id: 'legacy-root', title: 'Should not leak at root', status: 'pending' }],
      });
      store1.truncateSessionEntries('sess_root_null', { beforeEntryId: 'r1' });
      expect(store1.listSessionSummaries().find((s) => s.sessionId === 'sess_root_null')?.lastPreview).toBe('');
      const exportNull = store1.exportSessionMarkdown('sess_root_null')!;
      expect(exportNull.markdown).not.toContain('## Checklist');
      expect(exportNull.markdown).not.toContain('Should not leak at root');
      expect(exportNull.markdown).not.toContain('Root prompt 1');
      expect(exportNull.markdown).not.toContain('Root prompt 2');
      expect(exportNull.markdown.trimEnd().endsWith('## Transcript')).toBe(true);

      // 3. Legacy flat session (parentId: null, activeLeafId: undefined) keeps full transcript, todos, and preview
      store1.createSession({
        sessionId: 'sess_flat_export',
        title: 'Legacy Flat Export',
        entries: [
          { id: 'lf1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'Flat user prompt' },
          { id: 'lf2', parentId: null, timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Flat assistant reply' },
        ],
        todos: [{ id: 'lt1', title: 'Legacy fallback task', status: 'in_progress' }],
      });
      expect(store1.listSessionSummaries().find((s) => s.sessionId === 'sess_flat_export')?.lastPreview).toBe('Flat assistant reply');
      const exportFlat = store1.exportSessionMarkdown('sess_flat_export')!;
      expect(exportFlat.markdown).toContain('## Checklist');
      expect(exportFlat.markdown).toContain('- [-] Legacy fallback task');
      expect(exportFlat.markdown).toContain('Flat user prompt');
      expect(exportFlat.markdown).toContain('Flat assistant reply');

      await store1.flush();
    } finally {
      store1.close();
    }

    // Cold-start SQLite reload verification
    const store2 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      const summaries2 = store2.listSessionSummaries();
      expect(summaries2.find((s) => s.sessionId === 'sess_multi_export')?.lastPreview).toBe('Branch A final answer');
      expect(summaries2.find((s) => s.sessionId === 'sess_root_null')?.lastPreview).toBe('');
      expect(summaries2.find((s) => s.sessionId === 'sess_flat_export')?.lastPreview).toBe('Flat assistant reply');

      // Switching activeLeafId on a cold SQLite session also recomputes and persists lastPreview
      store2.updateSession('sess_multi_export', { activeLeafId: 'b1' });
      expect(store2.listSessionSummaries().find((s) => s.sessionId === 'sess_multi_export')?.lastPreview).toBe('Branch B final answer');
      await store2.flush();
    } finally {
      store2.close();
    }

    const store3 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      expect(store3.listSessionSummaries().find((s) => s.sessionId === 'sess_multi_export')?.lastPreview).toBe('Branch B final answer');
    } finally {
      store3.close();
    }
  });

  it('validates session and entry boundaries before aborting active runs or bumping session epochs', async () => {
    const dataDir = makeTempDir('osmat-truncate-guard-data-');
    const workspaceDir = makeTempDir('osmat-truncate-guard-ws-');
    const now = '2026-12-25T00:00:00.000Z';

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    const store = srv.productStore;

    store.createSession({ sessionId: 'sess_guard', title: 'Guard Session' });
    store.appendSessionEntries('sess_guard', [
      { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'first' },
      { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'second' },
    ]);

    const activeRun = store.registerRun('run_guard', 'sess_guard');
    const initialEpoch = store.getSessionEpoch('sess_guard');

    // 1. Missing session: returns undefined without creating orphan epoch or aborting any run
    const missingRun = store.registerRun('run_missing', 'sess_missing');
    expect(store.truncateSessionEntries('sess_missing', { beforeEntryId: 'e1' })).toBeUndefined();
    expect(store.getSessionEpoch('sess_missing')).toBe(0);
    expect(missingRun.abortController.signal.aborted).toBe(false);
    expect(store.getActiveRun('sess_missing')).toBe(missingRun);
    store.finishRun('run_missing', missingRun);

    // 2. Nonexistent beforeEntryId / afterEntryId leave active run unaborted and epoch unchanged
    expect(store.truncateSessionEntries('sess_guard', { beforeEntryId: 'missing-before' })).toBeUndefined();
    expect(store.truncateSessionEntries('sess_guard', { afterEntryId: 'missing-after' })).toBeUndefined();
    expect(activeRun.abortController.signal.aborted).toBe(false);
    expect(store.getActiveRun('sess_guard')).toBe(activeRun);
    expect(store.getSessionEpoch('sess_guard')).toBe(initialEpoch);

    // HTTP POST /v1/sessions/:id/truncate returns 404 without aborting active run or bumping epoch
    const resBefore = await fetch(`${url}/v1/sessions/sess_guard/truncate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ beforeEntryId: 'missing-http-before' }),
    });
    expect(resBefore.status).toBe(404);
    const resAfter = await fetch(`${url}/v1/sessions/sess_guard/truncate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ afterEntryId: 'missing-http-after' }),
    });
    expect(resAfter.status).toBe(404);
    expect(activeRun.abortController.signal.aborted).toBe(false);
    expect(store.getActiveRun('sess_guard')).toBe(activeRun);
    expect(store.getSessionEpoch('sess_guard')).toBe(initialEpoch);

    // Active run can still append with its original expectedEpoch after rejected truncations
    expect(
      store.appendSessionEntriesFast(
        'sess_guard',
        [{ id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'still-alive' }],
        undefined,
        initialEpoch,
      ),
    ).toBe(true);

    // 3. Valid truncation aborts active run, increments epoch, and fences stale appendSessionEntriesFast writes
    const truncated = store.truncateSessionEntries('sess_guard', { beforeEntryId: 'e2' });
    expect(truncated?.entries.map((e) => e.id)).toEqual(['e1']);
    expect(activeRun.abortController.signal.aborted).toBe(true);
    expect(store.getActiveRun('sess_guard')).toBeUndefined();
    expect(store.getSessionEpoch('sess_guard')).toBe(initialEpoch + 1);

    expect(
      store.appendSessionEntriesFast(
        'sess_guard',
        [{ id: 'stale', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'stale-write' }],
        undefined,
        initialEpoch,
      ),
    ).toBe(false);
    expect(store.getSession('sess_guard')?.entries.map((e) => e.id)).toEqual(['e1']);
  });
});

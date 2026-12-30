import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionTreeEntry, TodoChecklistItem } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

const tempDirs: string[] = [];
const openStores: ProductStore[] = [];
const activeServers: OsmatServerHandle[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-branch-todos-'));
  tempDirs.push(dir);
  return dir;
}

function openStore(dataDir: string): ProductStore {
  const store = new ProductStore({ dataDir, workspaceRoot: dataDir });
  openStores.push(store);
  return store;
}

function makeTodoWriteEntry(
  id: string,
  parentId: string | null,
  todos: TodoChecklistItem[],
  timestamp: string,
): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp,
    kind: 'tool_result',
    title: 'Tool Result (todo_write)',
    toolName: 'todo_write',
    toolStatus: 'completed',
    isError: false,
    content: JSON.stringify({ ok: true, todos }),
    harnessMode: 'pi-sovereign',
  };
}

function readAllFourPaths(store: ProductStore, sessionId: string) {
  const summary = store.listSessionSummaries(true).find((s) => s.sessionId === sessionId);
  const coldOrHotPage = store.getSessionPage(sessionId, { offset: 0, limit: 50 });
  const full = store.getSession(sessionId);
  const hotPage = store.getSessionPage(sessionId, { offset: 0, limit: 50 });
  return {
    summaryTodos: summary?.todos,
    firstPageTodos: coldOrHotPage?.session.todos,
    fullTodos: full?.todos,
    hotPageTodos: hotPage?.session.todos,
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown().catch(() => {});
  }
  while (openStores.length > 0) {
    openStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ProductStore branch todos consistency across fast appends and cold SQLite reads', () => {
  it('clears Branch A todos on Branch B fast append without todos and restores them when switching back to Branch A', async () => {
    const dataDir = createTempDir();
    const store1 = openStore(dataDir);
    expect(store1.isSqliteEnabled()).toBe(true);

    const branchATodos: TodoChecklistItem[] = [
      { id: 't-a-1', title: 'Branch A task 1', status: 'in_progress' },
      { id: 't-a-2', title: 'Branch A task 2', status: 'pending' },
    ];

    const created = store1.createSession({ title: 'Branch Todo Consistency' });
    const sessionId = created.sessionId;

    // Root turn + Branch A with todo_write
    expect(
      store1.appendSessionEntriesFast(
        sessionId,
        [
          { id: 'u1', parentId: null, timestamp: '2026-12-26T00:00:00Z', kind: 'user', title: 'User', content: 'start', harnessMode: 'pi-sovereign' },
          { id: 'a1', parentId: 'u1', timestamp: '2026-12-26T00:00:01Z', kind: 'assistant', title: 'Assistant', content: 'ready', harnessMode: 'pi-sovereign' },
          { id: 'u2a', parentId: 'a1', timestamp: '2026-12-26T00:00:02Z', kind: 'user', title: 'User', content: 'branch A', harnessMode: 'pi-sovereign' },
          makeTodoWriteEntry('tr2a', 'u2a', branchATodos, '2026-12-26T00:00:03Z'),
          { id: 'a2a', parentId: 'tr2a', timestamp: '2026-12-26T00:00:04Z', kind: 'assistant', title: 'Assistant', content: 'done A', harnessMode: 'pi-sovereign' },
        ],
        branchATodos,
      ),
    ).toBe(true);

    // Fork Branch B from a1 via fast append with todos omitted (matching streaming onEntry / error recovery)
    expect(
      store1.appendSessionEntriesFast(sessionId, [
        { id: 'u2b', parentId: 'a1', timestamp: '2026-12-26T00:00:05Z', kind: 'user', title: 'User', content: 'branch B', harnessMode: 'pi-sovereign' },
      ]),
    ).toBe(true);

    // Hot reads on Branch B must all return []
    const hotBranchB = readAllFourPaths(store1, sessionId);
    expect(hotBranchB.summaryTodos).toEqual([]);
    expect(hotBranchB.firstPageTodos).toEqual([]);
    expect(hotBranchB.fullTodos).toEqual([]);
    expect(hotBranchB.hotPageTodos).toEqual([]);

    await store1.flush();
    store1.close();

    // Cold reopen from SQLite: listSessionSummaries and cold getSessionPage must also return []
    const store2 = openStore(dataDir);
    expect(store2.isSqliteEnabled()).toBe(true);
    const coldBranchB = readAllFourPaths(store2, sessionId);
    expect(coldBranchB.summaryTodos).toEqual([]);
    expect(coldBranchB.firstPageTodos).toEqual([]);
    expect(coldBranchB.fullTodos).toEqual([]);
    expect(coldBranchB.hotPageTodos).toEqual([]);

    // Switch activeLeafId back to Branch A: restores Branch A todos across all four paths
    const switched = store2.updateSession(sessionId, { activeLeafId: 'a2a' });
    expect(switched?.todos).toEqual(branchATodos);
    const hotBranchA = readAllFourPaths(store2, sessionId);
    expect(hotBranchA.summaryTodos).toEqual(branchATodos);
    expect(hotBranchA.firstPageTodos).toEqual(branchATodos);
    expect(hotBranchA.fullTodos).toEqual(branchATodos);
    expect(hotBranchA.hotPageTodos).toEqual(branchATodos);

    await store2.flush();
    store2.close();

    // Cold reopen after switching back to Branch A
    const store3 = openStore(dataDir);
    const coldBranchA = readAllFourPaths(store3, sessionId);
    expect(coldBranchA.summaryTodos).toEqual(branchATodos);
    expect(coldBranchA.firstPageTodos).toEqual(branchATodos);
    expect(coldBranchA.fullTodos).toEqual(branchATodos);
    expect(coldBranchA.hotPageTodos).toEqual(branchATodos);
  });

  it('preserves fallback todos on fast append when the session has no todo_write entries', async () => {
    const dataDir = createTempDir();
    const store1 = openStore(dataDir);

    const fallbackTodos: TodoChecklistItem[] = [
      { id: 'legacy-1', title: 'Manual checklist item', status: 'pending' },
    ];
    const created = store1.createSession({ title: 'Legacy Fallback Todos' });
    const sessionId = created.sessionId;

    store1.updateSessionTodosFast(sessionId, fallbackTodos);

    // Append entries without todo_write and with todos omitted
    expect(
      store1.appendSessionEntriesFast(sessionId, [
        { id: 'u1', parentId: null, timestamp: '2026-12-26T00:01:00Z', kind: 'user', title: 'User', content: 'hello', harnessMode: 'pi-sovereign' },
        { id: 'a1', parentId: 'u1', timestamp: '2026-12-26T00:01:01Z', kind: 'assistant', title: 'Assistant', content: 'world', harnessMode: 'pi-sovereign' },
      ]),
    ).toBe(true);

    const hot = readAllFourPaths(store1, sessionId);
    expect(hot.summaryTodos).toEqual(fallbackTodos);
    expect(hot.firstPageTodos).toEqual(fallbackTodos);
    expect(hot.fullTodos).toEqual(fallbackTodos);
    expect(hot.hotPageTodos).toEqual(fallbackTodos);

    await store1.flush();
    store1.close();

    const store2 = openStore(dataDir);
    const cold = readAllFourPaths(store2, sessionId);
    expect(cold.summaryTodos).toEqual(fallbackTodos);
    expect(cold.firstPageTodos).toEqual(fallbackTodos);
    expect(cold.fullTodos).toEqual(fallbackTodos);
    expect(cold.hotPageTodos).toEqual(fallbackTodos);
  });

  it('allows explicit todos array on fast append to overwrite meta.todos directly and skips recomputation on empty append', async () => {
    const dataDir = createTempDir();
    const store = openStore(dataDir);
    const created = store.createSession({ title: 'Explicit Todos Override' });
    const sessionId = created.sessionId;

    const explicitTodos: TodoChecklistItem[] = [
      { id: 'exp-1', title: 'Explicit task', status: 'completed' },
    ];

    expect(
      store.appendSessionEntriesFast(
        sessionId,
        [{ id: 'u1', parentId: null, timestamp: '2026-12-26T00:02:00Z', kind: 'user', title: 'User', content: 'hi', harnessMode: 'pi-sovereign' }],
        explicitTodos,
      ),
    ).toBe(true);

    // Empty append with todos omitted keeps existing todos untouched
    expect(store.appendSessionEntriesFast(sessionId, [])).toBe(true);

    const summary = store.listSessionSummaries(true).find((s) => s.sessionId === sessionId);
    expect(summary?.todos).toEqual(explicitTodos);
  });

  it('preserves PATCH /v1/sessions/:id non-empty updates and explicit [] clears across cold and hot reads after SQLite reopen', async () => {
    const dataDir = createTempDir();
    const wsDir = createTempDir();
    const toolTodos: TodoChecklistItem[] = [{ id: 't1', title: 'Tool todo', status: 'in_progress' }];
    const patchedTodos: TodoChecklistItem[] = [{ id: 't1', title: 'Patched todo', status: 'completed' }];

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const created = srv1.productStore.createSession({
      sessionId: 'sess_http_patch_todos',
      title: 'HTTP Patch Todos',
      entries: [
        { id: 'u1', parentId: null, timestamp: '2026-12-28T00:00:00Z', kind: 'user', title: 'User', content: 'start', harnessMode: 'pi-sovereign' },
        makeTodoWriteEntry('tw1', 'u1', toolTodos, '2026-12-28T00:00:01Z'),
        { id: 'a1', parentId: 'tw1', timestamp: '2026-12-28T00:00:02Z', kind: 'assistant', title: 'Assistant', content: 'done', harnessMode: 'pi-sovereign' },
      ],
    });
    expect(created.todos).toEqual(toolTodos);

    const patchRes = await fetch(`${url1}/v1/sessions/${created.sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ todos: patchedTodos }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { ok: boolean; session: { todos: TodoChecklistItem[] } };
    expect(patchJson.ok).toBe(true);
    expect(patchJson.session.todos).toEqual(patchedTodos);

    await srv1.productStore.flush();
    await srv1.shutdown();
    activeServers.pop();

    // Cold reopen: all read paths return patchedTodos without bumping revision
    const store2 = openStore(dataDir);
    const revBefore = store2.getSessionRevision(created.sessionId);
    const coldSummary = store2.listSessionSummaries(true).find((s) => s.sessionId === created.sessionId);
    const coldPage = store2.getSessionPage(created.sessionId, { activeBranchOnly: true, tail: true, limit: 10 });
    const full = store2.getSession(created.sessionId);
    const listed = store2.listSessions(true).find((s) => s.sessionId === created.sessionId);
    const hotPage = store2.getSessionPage(created.sessionId, { activeBranchOnly: true, tail: true, limit: 10 });
    expect(coldSummary?.todos).toEqual(patchedTodos);
    expect(coldPage?.session.todos).toEqual(patchedTodos);
    expect(full?.todos).toEqual(patchedTodos);
    expect(listed?.todos).toEqual(patchedTodos);
    expect(hotPage?.session.todos).toEqual(patchedTodos);
    expect(store2.getSessionRevision(created.sessionId)).toBe(revBefore);
    store2.close();
    openStores.pop();

    // Explicit empty [] clear via PATCH /v1/sessions/:id persists across reopen
    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');
    const clearRes = await fetch(`${url2}/v1/sessions/${created.sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ todos: [] }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as { ok: boolean; session: { todos: TodoChecklistItem[] } };
    expect(clearJson.ok).toBe(true);
    expect(clearJson.session.todos).toEqual([]);

    await srv2.productStore.flush();
    await srv2.shutdown();
    activeServers.pop();

    const store3 = openStore(dataDir);
    const cleared = readAllFourPaths(store3, created.sessionId);
    expect(cleared.summaryTodos).toEqual([]);
    expect(cleared.firstPageTodos).toEqual([]);
    expect(cleared.fullTodos).toEqual([]);
    expect(cleared.hotPageTodos).toEqual([]);
    expect(store3.listSessions(true).find((s) => s.sessionId === created.sessionId)?.todos).toEqual([]);
  });

  it('preserves updateSessionTodosFast non-empty updates and explicit [] clears across SQLite reopens', async () => {
    const dataDir = createTempDir();
    const toolTodos: TodoChecklistItem[] = [{ id: 't1', title: 'Tool todo', status: 'in_progress' }];
    const fastTodos: TodoChecklistItem[] = [{ id: 't1', title: 'Fast patched todo', status: 'completed' }];

    const store1 = openStore(dataDir);
    const created = store1.createSession({
      sessionId: 'sess_fast_todos',
      title: 'Fast Todos',
      entries: [
        { id: 'u1', parentId: null, timestamp: '2026-12-28T00:05:00Z', kind: 'user', title: 'User', content: 'hi', harnessMode: 'pi-sovereign' },
        makeTodoWriteEntry('tw1', 'u1', toolTodos, '2026-12-28T00:05:01Z'),
        { id: 'a1', parentId: 'tw1', timestamp: '2026-12-28T00:05:02Z', kind: 'assistant', title: 'Assistant', content: 'ok', harnessMode: 'pi-sovereign' },
      ],
    });
    store1.updateSessionTodosFast(created.sessionId, fastTodos);
    await store1.flush();
    store1.close();
    openStores.pop();

    const store2 = openStore(dataDir);
    const revBefore = store2.getSessionRevision(created.sessionId);
    const afterUpdate = readAllFourPaths(store2, created.sessionId);
    expect(afterUpdate.summaryTodos).toEqual(fastTodos);
    expect(afterUpdate.firstPageTodos).toEqual(fastTodos);
    expect(afterUpdate.fullTodos).toEqual(fastTodos);
    expect(afterUpdate.hotPageTodos).toEqual(fastTodos);
    expect(store2.listSessions(true).find((s) => s.sessionId === created.sessionId)?.todos).toEqual(fastTodos);
    expect(store2.getSessionRevision(created.sessionId)).toBe(revBefore);

    store2.updateSessionTodosFast(created.sessionId, []);
    await store2.flush();
    store2.close();
    openStores.pop();

    const store3 = openStore(dataDir);
    const afterClear = readAllFourPaths(store3, created.sessionId);
    expect(afterClear.summaryTodos).toEqual([]);
    expect(afterClear.firstPageTodos).toEqual([]);
    expect(afterClear.fullTodos).toEqual([]);
    expect(afterClear.hotPageTodos).toEqual([]);
    expect(store3.listSessions(true).find((s) => s.sessionId === created.sessionId)?.todos).toEqual([]);
  });

  it('retains write-time todo synchronization on createSession, appendSessionEntriesFast, branch switches, and truncateSessionEntries', async () => {
    const dataDir = createTempDir();
    const initialTodos: TodoChecklistItem[] = [{ id: 't1', title: 'Initial tool todo', status: 'pending' }];
    const appendedTodos: TodoChecklistItem[] = [{ id: 't1', title: 'Updated tool todo', status: 'completed' }];

    const store = openStore(dataDir);
    const created = store.createSession({
      sessionId: 'sess_write_sync',
      title: 'Write Sync',
      entries: [
        { id: 'u1', parentId: null, timestamp: '2026-12-28T00:10:00Z', kind: 'user', title: 'User', content: 'start', harnessMode: 'pi-sovereign' },
        makeTodoWriteEntry('tw1', 'u1', initialTodos, '2026-12-28T00:10:01Z'),
      ],
    });
    expect(created.todos).toEqual(initialTodos);

    expect(
      store.appendSessionEntriesFast(created.sessionId, [
        makeTodoWriteEntry('tw2', 'tw1', appendedTodos, '2026-12-28T00:10:02Z'),
      ]),
    ).toBe(true);
    expect(store.getSession(created.sessionId)?.todos).toEqual(appendedTodos);

    const truncated = store.truncateSessionEntries(created.sessionId, { beforeEntryId: 'tw1' });
    expect(truncated?.todos).toEqual([]);
    expect(store.listSessionSummaries(true).find((s) => s.sessionId === created.sessionId)?.todos).toEqual([]);
  });
});

/**
 * Unit & regression tests for the O(1) incremental active-leaf append fast path in `ProductStore`.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as protocol from '@osmat/protocol';
import { deriveBranchPreview, resolveBranchTodos, type SessionTreeEntry, type TodoChecklistItem } from '@osmat/protocol';
import { ProductStore } from '../src/product-store.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { canUseActiveLeafAppendFastPath, deriveIncrementalAppendPreview } from '../src/session-append-helpers.js';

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

function mkTodoWrite(id: string, parentId: string | null, todos: TodoChecklistItem[]): SessionTreeEntry {
  return mkEntry(id, parentId, 'tool_result', JSON.stringify({ ok: true, todos }), {
    toolName: 'todo_write',
    toolStatus: 'completed',
  });
}

describe('O(1) incremental active-leaf append fast path', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  function assertMetaParity(store: ProductStore, sessionId: string): void {
    const full = store.getSession(sessionId)!;
    const summary = store.listSessionSummaries(true).find((s) => s.sessionId === sessionId)!;
    expect(summary.lastPreview).toBe(deriveBranchPreview(full.entries, full.activeLeafId));
    expect(summary.todos).toEqual(resolveBranchTodos(full.entries, full.activeLeafId, full.todos));
    expect(full.todos).toEqual(resolveBranchTodos(full.entries, full.activeLeafId, full.todos));
  }

  it('maintains exact todos and lastPreview parity across active-leaf, tool, surrogate-pair, todo_write, overwrite, compare, and branch-switch appends', () => {
    const store = new ProductStore();
    cleanups.push(async () => { store.close(); });

    const sess = store.createSession({ sessionId: 's_parity', title: 'Parity' });
    assertMetaParity(store, sess.sessionId);

    // 1. Empty session -> new root chain (qualifies for fast path)
    store.appendSessionEntriesFast(sess.sessionId, [
      mkEntry('u1', null, 'user', '  First\n\tmessage  '),
      mkEntry('tc1', 'u1', 'tool_call', 'ignored tool call'),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('First message');

    // 2. Active-leaf append with 140-char surrogate-pair boundary (😀 = 2 UTF-16 code units)
    const boundaryText = `${'a'.repeat(139)}😀tail`;
    store.appendSessionEntriesFast(sess.sessionId, [
      mkEntry('a1', 'tc1', 'assistant', boundaryText),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('a'.repeat(139));

    // 3. Active-leaf append with tool_result only -> preserves prior preview
    store.appendSessionEntriesFast(sess.sessionId, [
      mkEntry('tr1', 'a1', 'tool_result', 'stdout payload', { toolName: 'bash', toolStatus: 'completed' }),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('a'.repeat(139));

    // 4. Valid todo_write append -> falls back and updates branch todos
    store.appendSessionEntriesFast(sess.sessionId, [
      mkTodoWrite('tw1', 'tr1', [{ id: 't1', title: 'Ship fast path', status: 'in_progress' }]),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.getSession(sess.sessionId)?.todos).toEqual([{ id: 't1', title: 'Ship fast path', status: 'in_progress' }]);

    // 5. Subsequent active-leaf append with undefined todos -> preserves branch todos on fast path
    store.appendSessionEntriesFast(sess.sessionId, [
      mkEntry('a2', 'tw1', 'assistant', 'After todo write'),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.getSession(sess.sessionId)?.todos).toEqual([{ id: 't1', title: 'Ship fast path', status: 'in_progress' }]);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('After todo write');

    // 6. preserveActiveLeaf = true (compare run) -> falls back, keeps activeLeafId/preview/todos unchanged
    store.appendSessionEntriesFast(
      sess.sessionId,
      [mkEntry('cmp1', 'u1', 'assistant', 'Compare candidate reply')],
      undefined,
      undefined,
      true,
    );
    assertMetaParity(store, sess.sessionId);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('After todo write');

    // 7. In-place entry overwrite -> falls back and recomputes preview
    store.appendSessionEntriesFast(sess.sessionId, [
      mkEntry('a2', 'tw1', 'assistant', 'Edited reply'),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('Edited reply');

    // 8. Branch switch via append from earlier parentId -> isolates branch todos (empty on fork!) and updates preview
    store.appendSessionEntriesFast(sess.sessionId, [
      mkEntry('u1_fork', 'u1', 'user', 'Forked turn'),
      mkEntry('a1_fork', 'u1_fork', 'assistant', 'Forked reply'),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.getSession(sess.sessionId)?.todos).toEqual([]);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('Forked reply');

    // 9. Switch back to tw1 branch via updateSession, then append on fast path
    store.updateSession(sess.sessionId, { activeLeafId: 'a2' });
    assertMetaParity(store, sess.sessionId);
    store.appendSessionEntriesFast(sess.sessionId, [
      mkEntry('u3', 'a2', 'user', 'Back on todo branch'),
    ]);
    assertMetaParity(store, sess.sessionId);
    expect(store.getSession(sess.sessionId)?.todos).toEqual([{ id: 't1', title: 'Ship fast path', status: 'in_progress' }]);
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('Back on todo branch');
  });

  it('falls back cleanly on legacy flat sessions without parentId links', () => {
    const store = new ProductStore();
    cleanups.push(async () => { store.close(); });

    store.createSession({
      sessionId: 's_flat',
      title: 'Legacy Flat',
      entries: [
        mkEntry('f1', null, 'user', 'Flat user 1'),
        mkEntry('f2', null, 'assistant', 'Flat assistant 1'),
      ],
    });
    assertMetaParity(store, 's_flat');

    // Appending flat entry without parentId disqualifies fast path and preserves exact parity
    store.appendSessionEntriesFast('s_flat', [mkEntry('f3', null, 'user', 'Flat user 2')]);
    assertMetaParity(store, 's_flat');
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('Flat user 2');

    // Appending tree-linked entry onto legacy flat leaf also falls back safely
    store.appendSessionEntriesFast('s_flat', [mkEntry('f4', 'f3', 'assistant', 'Tree reply')]);
    assertMetaParity(store, 's_flat');
    expect(store.listSessionSummaries(true)[0]?.lastPreview).toBe('Tree reply');
  });

  it('initializes meta.todos and meta.lastPreview consistently in createSession and cold getOrLoadSessionRef', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-append-init-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

    // createSession with todo_write entry and omitted todos resolves todos immediately
    const seed = new ProductStore({ dataDir });
    const created = seed.createSession({
      sessionId: 's_init',
      title: 'Init Consistency',
      entries: [
        mkEntry('u1', null, 'user', 'Start'),
        mkTodoWrite('tw1', 'u1', [{ id: 'init-1', title: 'Seeded todo', status: 'completed' }]),
        mkEntry('a1', 'tw1', 'assistant', 'Seeded reply'),
      ],
    });
    expect(created.todos).toEqual([{ id: 'init-1', title: 'Seeded todo', status: 'completed' }]);
    assertMetaParity(seed, 's_init');
    await seed.flush();
    seed.close();

    // Reopen cold from SQLite, then append on fast path (getOrLoadSessionRef must keep todos/preview consistent)
    const reopened = new ProductStore({ dataDir });
    cleanups.push(async () => { reopened.close(); });
    reopened.appendSessionEntriesFast('s_init', [
      mkEntry('tc2', 'a1', 'tool_call', 'checking status'),
    ]);
    assertMetaParity(reopened, 's_init');
    expect(reopened.listSessionSummaries(true)[0]?.lastPreview).toBe('Seeded reply');
    expect(reopened.getSession('s_init')?.todos).toEqual([{ id: 'init-1', title: 'Seeded todo', status: 'completed' }]);
  });

  it('skips tree indexing at the linear tip but respects rewind, explicit root and subsequent forks', () => {
    const store = new ProductStore();
    cleanups.push(async () => { store.close(); });
    const todos: TodoChecklistItem[] = [{ id: 'task', title: 'Review', status: 'pending' }];
    const { sessionId } = store.createSession({ entries: [
      mkEntry('root', null, 'user', 'start'),
      mkEntry('first', 'root', 'assistant', 'first answer'),
      mkTodoWrite('todo', 'first', todos),
      mkEntry('tip', 'todo', 'assistant', 'end'),
    ] });
    const read = () => store.getSessionPage(sessionId, { activeBranchOnly: true, tail: true, limit: 1 })!;
    const project = vi.spyOn(protocol, 'projectActiveBranchEntries');
    const siblings = vi.spyOn(protocol, 'indexSiblingBranches');
    expect(read()).toMatchObject({ totalEntries: 4, session: { entries: [{ id: 'tip' }], todos }, siblingBranches: {} });
    expect(project).not.toHaveBeenCalled();
    expect(siblings).not.toHaveBeenCalled();

    store.updateSession(sessionId, { activeLeafId: null });
    expect(read()).toMatchObject({ totalEntries: 0, session: { entries: [], todos: [] } });
    store.updateSession(sessionId, { activeLeafId: 'root' });
    expect(read()).toMatchObject({ totalEntries: 1, session: { entries: [{ id: 'root' }], todos: [] } });
    store.appendSessionEntriesFast(sessionId, [mkEntry('other', 'root', 'assistant', 'other answer')]);
    expect(read()).toMatchObject({
      totalEntries: 2, session: { entries: [{ id: 'other' }], todos: [] },
      siblingBranches: { other: { total: 2, prevLeafId: 'tip' } },
    });
  });

  it('does not fall back to full-tree rescans on qualifying active-leaf appends onto a large session', () => {
    const store = new ProductStore();
    cleanups.push(async () => { store.close(); });

    const initialEntries: SessionTreeEntry[] = [];
    for (let i = 0; i < 600; i += 1) {
      initialEntries.push(
        i === 5
          ? mkTodoWrite(`e-${i}`, `e-${i - 1}`, [{ id: 'big-1', title: 'Big task', status: 'in_progress' }])
          : mkEntry(`e-${i}`, i === 0 ? null : `e-${i - 1}`, i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}`),
      );
    }
    store.createSession({ sessionId: 's_large', title: 'Large', entries: initialEntries });

    const derivePreviewSpy = vi.spyOn(protocol, 'deriveBranchPreview');
    const resolveTodosSpy = vi.spyOn(protocol, 'resolveBranchTodos');
    const projectBranchSpy = vi.spyOn(protocol, 'projectActiveBranchEntries');

    let prevId = 'e-599';
    for (let k = 0; k < 25; k += 1) {
      const nextId = `stream-${k}`;
      store.appendSessionEntriesFast('s_large', [
        mkEntry(nextId, prevId, k % 2 === 0 ? 'tool_call' : 'assistant', k % 2 === 0 ? '' : `Stream ${k}`),
      ]);
      prevId = nextId;
    }

    expect(derivePreviewSpy).not.toHaveBeenCalled();
    expect(resolveTodosSpy).not.toHaveBeenCalled();
    expect(projectBranchSpy).not.toHaveBeenCalled();

    derivePreviewSpy.mockRestore();
    resolveTodosSpy.mockRestore();
    projectBranchSpy.mockRestore();
    assertMetaParity(store, 's_large');
  });

  it('canUseActiveLeafAppendFastPath and deriveIncrementalAppendPreview enforce strict qualification rules', () => {
    const existing = [
      mkEntry('u1', null, 'user', 'hi'),
      mkEntry('a1', 'u1', 'assistant', 'hello'),
    ];
    const indexById = new Map(existing.map((e, i) => [e.id, i]));

    // Valid active-leaf append
    expect(canUseActiveLeafAppendFastPath({
      existingEntries: existing,
      existingActiveLeafId: 'a1',
      indexById,
      incomingEntries: [mkEntry('u2', 'a1', 'user', 'next')],
      preserveActiveLeaf: false,
    })).toBe(true);

    // Duplicate ID within incomingEntries -> false
    expect(canUseActiveLeafAppendFastPath({
      existingEntries: existing,
      existingActiveLeafId: 'a1',
      indexById,
      incomingEntries: [
        mkEntry('u2', 'a1', 'user', 'next'),
        mkEntry('u2', 'u2', 'user', 'dup'),
      ],
      preserveActiveLeaf: false,
    })).toBe(false);

    // Explicit root activeLeafId: null on non-empty session -> false
    expect(canUseActiveLeafAppendFastPath({
      existingEntries: existing,
      existingActiveLeafId: null,
      indexById,
      incomingEntries: [mkEntry('u2', null, 'user', 'new root')],
      preserveActiveLeaf: false,
    })).toBe(false);

    // deriveIncrementalAppendPreview keeps prevPreview when incoming has no user/assistant text
    expect(deriveIncrementalAppendPreview('prior preview', [
      mkEntry('tc', 'a1', 'tool_call', 'bash'),
      mkEntry('ws', 'tc', 'assistant', '   \n\t  '),
    ])).toBe('prior preview');
  });
});

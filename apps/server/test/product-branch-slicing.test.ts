import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectActiveBranchEntries, type SessionTreeEntry } from '@osmat/protocol';
import { ProductStore } from '../src/product-store.js';
import { sliceEntriesUpToBranch } from '../src/product-store-helpers.js';

function makeEntry(
  id: string,
  kind: SessionTreeEntry['kind'],
  content: string,
  extra: Partial<SessionTreeEntry> = {},
): SessionTreeEntry {
  return {
    id,
    kind,
    content,
    createdAt: '2026-12-25T12:00:00.000Z',
    ...extra,
  };
}

describe('ProductStore branch slicing & shared tree projection parity', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function createFixtureStore(): Promise<ProductStore> {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-branch-slice-'));
    const store = new ProductStore({ dataDir, workspaceRoot: dataDir });
    cleanups.push(async () => {
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    return store;
  }

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('slices multi-branch trees in parity with projectActiveBranchEntries', async () => {
    const store = await createFixtureStore();
    const entries: SessionTreeEntry[] = [
      makeEntry('r1', 'user', '根节点问题'),
      makeEntry('a1', 'assistant', '分支 A 回复 1', { parentId: 'r1' }),
      makeEntry('a2', 'user', '分支 A 追问 2', { parentId: 'a1' }),
      makeEntry('b1', 'assistant', '分支 B 回复 1', { parentId: 'r1' }),
      makeEntry('b2', 'user', '分支 B 追问 2', { parentId: 'b1' }),
    ];
    const source = store.createSession({ title: 'Multi-branch', entries, activeLeafId: 'b2' });

    for (const targetId of ['r1', 'a1', 'a2', 'b1', 'b2']) {
      const branched = store.branchSession(source.sessionId, targetId);
      const projected = projectActiveBranchEntries(source.entries, targetId);
      expect(branched).toBeDefined();
      expect(branched!.entries.map((e) => e.id)).toEqual(projected.map((e) => e.id));
      expect(branched!.activeLeafId).toBe(targetId);
      expect(branched!.branchedFromEntryId).toBe(targetId);
      expect(branched!.parentSessionId).toBe(source.sessionId);
    }
  });

  it('preserves all prior flat entries when branching pure legacy flat sessions at user or assistant turns', async () => {
    const store = await createFixtureStore();
    const entries: SessionTreeEntry[] = [
      makeEntry('f1', 'user', '旧版第一轮问题'),
      makeEntry('f2', 'assistant', '旧版第一轮回复', { parentId: '   ' }),
      makeEntry('f3', 'user', '旧版第二轮问题'),
      makeEntry('f4', 'assistant', '旧版第二轮回复'),
    ];
    const source = store.createSession({ title: 'Legacy flat', entries });

    const atUser = store.branchSession(source.sessionId, 'f3');
    expect(atUser).toBeDefined();
    expect(atUser!.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3']);

    const atAssistant = store.branchSession(source.sessionId, 'f2');
    expect(atAssistant).toBeDefined();
    expect(atAssistant!.entries.map((e) => e.id)).toEqual(['f1', 'f2']);

    const fullDefault = store.branchSession(source.sessionId);
    expect(fullDefault).toBeDefined();
    expect(fullDefault!.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4']);
  });

  it('preserves leading flat legacy prefix in mixed legacy-plus-tree sessions', async () => {
    const store = await createFixtureStore();
    const entries: SessionTreeEntry[] = [
      makeEntry('e1', 'user', '历史扁平用户消息'),
      makeEntry('e2', 'assistant', '历史扁平助手回复'),
      makeEntry('e3', 'user', '升级为树后的追问', { parentId: 'e2' }),
      makeEntry('e4', 'assistant', '升级为树后的回复', { parentId: 'e3' }),
      makeEntry('e5', 'user', '另一条分支追问', { parentId: 'e2' }),
    ];
    const source = store.createSession({ title: 'Mixed legacy+tree', entries, activeLeafId: 'e4' });

    const branchE4 = store.branchSession(source.sessionId, 'e4');
    expect(branchE4).toBeDefined();
    expect(branchE4!.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(branchE4!.entries.map((e) => e.id)).toEqual(
      projectActiveBranchEntries(source.entries, 'e4').map((e) => e.id),
    );

    const branchE5 = store.branchSession(source.sessionId, 'e5');
    expect(branchE5).toBeDefined();
    expect(branchE5!.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e5']);
    expect(branchE5!.entries.map((e) => e.id)).toEqual(
      projectActiveBranchEntries(source.entries, 'e5').map((e) => e.id),
    );
  });

  it('isolates dangling parentId links without leaking earlier sibling branches', async () => {
    const store = await createFixtureStore();
    const entries: SessionTreeEntry[] = [
      makeEntry('a1', 'user', '分支 A 问题'),
      makeEntry('a2', 'assistant', '分支 A 回复', { parentId: 'a1' }),
      makeEntry('b1', 'user', '悬空父节点起始消息', { parentId: 'missing-parent' }),
      makeEntry('b2', 'assistant', '悬空分支后续回复', { parentId: 'b1' }),
    ];
    const source = store.createSession({ title: 'Dangling parent', entries, activeLeafId: 'b2' });

    const branchB1 = store.branchSession(source.sessionId, 'b1');
    expect(branchB1).toBeDefined();
    expect(branchB1!.entries.map((e) => e.id)).toEqual(['b1']);
    expect(branchB1!.entries.map((e) => e.id)).toEqual(
      projectActiveBranchEntries(source.entries, 'b1').map((e) => e.id),
    );

    const branchB2 = store.branchSession(source.sessionId, 'b2');
    expect(branchB2).toBeDefined();
    expect(branchB2!.entries.map((e) => e.id)).toEqual(['b1', 'b2']);
    expect(branchB2!.entries.map((e) => e.id)).toEqual(
      projectActiveBranchEntries(source.entries, 'b2').map((e) => e.id),
    );
  });

  it('trims whitespace-padded parentId values and walks the full parent chain', async () => {
    const store = await createFixtureStore();
    const entries: SessionTreeEntry[] = [
      makeEntry('a1', 'user', '根消息'),
      makeEntry('s1', 'assistant', '旁支消息不应泄漏', { parentId: 'a1' }),
      makeEntry('a2', 'assistant', '带空格父指针回复', { parentId: '  a1  ' }),
      makeEntry('a3', 'user', '带制表符与换行父指针追问', { parentId: '\ta2\n' }),
    ];
    const source = store.createSession({ title: 'Whitespace parentId', entries, activeLeafId: 'a3' });

    const branched = store.branchSession(source.sessionId, '  a3  ');
    expect(branched).toBeDefined();
    expect(branched!.entries.map((e) => e.id)).toEqual(['a1', 'a2', 'a3']);
    expect(branched!.entries.map((e) => e.id)).toEqual(
      projectActiveBranchEntries(source.entries, 'a3').map((e) => e.id),
    );
  });

  it('terminates safely on cyclic parentId links in parity with projectActiveBranchEntries', async () => {
    const store = await createFixtureStore();
    const entries: SessionTreeEntry[] = [
      makeEntry('c1', 'user', '循环节点 1', { parentId: 'c2' }),
      makeEntry('c2', 'assistant', '循环节点 2', { parentId: 'c1' }),
      makeEntry('c3', 'user', '挂在循环上的子节点', { parentId: 'c2' }),
    ];
    const source = store.createSession({ title: 'Cyclic parentId', entries, activeLeafId: 'c3' });

    const branched = store.branchSession(source.sessionId, 'c3');
    const projected = projectActiveBranchEntries(source.entries, 'c3');
    expect(branched).toBeDefined();
    expect(branched!.entries.map((e) => e.id)).toEqual(projected.map((e) => e.id));
    expect(branched!.entries.map((e) => e.id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('preserves Chinese text, emoji, long tool outputs, deep-clone isolation, explicit root, todos, and unknown entryId semantics', async () => {
    const store = await createFixtureStore();
    const longOutput = `工具输出开始：中文日志 🚀🔥 ${'行内容测试-0123456789\n'.repeat(600)}结束`;
    const entries: SessionTreeEntry[] = [
      makeEntry('u1', 'user', '请检查中文、表情 🎉 与超长工具输出'),
      makeEntry('t1', 'tool_call', '', {
        parentId: 'u1',
        toolName: 'read_file',
        toolInput: { path: 'src/中文路径.ts', limit: 200 },
      }),
      makeEntry('tr1', 'tool_result', longOutput, {
        parentId: 't1',
        toolName: 'read_file',
        diffStat: { added: 12, removed: 3 },
      }),
      makeEntry('td1', 'tool_result', JSON.stringify({
        ok: true,
        todos: [{ id: 'todo-a', title: '分支 A 待办', status: 'in_progress' }],
      }), {
        parentId: 'tr1',
        toolName: 'todo_write',
      }),
      makeEntry('a1', 'assistant', '分支 A 总结 ✅', { parentId: 'td1' }),
      makeEntry('td2', 'tool_result', JSON.stringify({
        ok: true,
        todos: [{ id: 'todo-b', title: '分支 B 待办', status: 'completed' }],
      }), {
        parentId: 'u1',
        toolName: 'todo_write',
      }),
      makeEntry('b1', 'assistant', '分支 B 总结 🧪', { parentId: 'td2' }),
    ];
    const source = store.createSession({ title: 'Rich payloads', entries, activeLeafId: 'b1' });

    // Unknown entryId returns undefined / null
    expect(store.branchSession(source.sessionId, 'does-not-exist')).toBeUndefined();
    expect(sliceEntriesUpToBranch(entries, 'does-not-exist')).toBeNull();
    expect(sliceEntriesUpToBranch(entries, '   ')?.map((e) => e.id)).toEqual(entries.map((e) => e.id));

    // Branch A keeps Chinese/emoji/long tool output and branch-scoped todos
    const branchA = store.branchSession(source.sessionId, 'a1');
    expect(branchA).toBeDefined();
    expect(branchA!.entries.map((e) => e.id)).toEqual(['u1', 't1', 'tr1', 'td1', 'a1']);
    expect(branchA!.entries[2]!.content).toBe(longOutput);
    expect(branchA!.entries[4]!.content).toBe('分支 A 总结 ✅');
    expect(branchA!.todos).toEqual([{ id: 'todo-a', title: '分支 A 待办', status: 'in_progress' }]);

    // Deep clone isolation
    const clonedToolCall = branchA!.entries[1]!;
    clonedToolCall.toolInput!.path = 'mutated.ts';
    const clonedToolResult = branchA!.entries[2]!;
    clonedToolResult.diffStat!.added = 999;
    const reloadedSource = store.getSession(source.sessionId)!;
    expect(reloadedSource.entries[1]!.toolInput!.path).toBe('src/中文路径.ts');
    expect(reloadedSource.entries[2]!.diffStat!.added).toBe(12);

    // Explicit root branching (activeLeafId === null)
    const rootSource = store.createSession({ title: 'Explicit root', entries, activeLeafId: null });
    const rootBranch = store.branchSession(rootSource.sessionId);
    expect(rootBranch).toBeDefined();
    expect(rootBranch!.entries).toEqual([]);
    expect(rootBranch!.activeLeafId).toBeNull();
    expect(rootBranch!.branchedFromEntryId).toBeUndefined();
  });
});

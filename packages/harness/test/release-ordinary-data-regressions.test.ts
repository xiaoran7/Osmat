import { expect, it } from 'vitest';
import { resolveBranchTodos, type SessionTreeEntry } from '@osmat/protocol';
import { buildUnifiedDiffPatch } from '../src/unified-diff.js';

it('projects the newest legacy flat todo snapshot without inheriting it at the explicit root', () => {
  const todo = { id: 't1', title: 'Example', status: 'completed' as const };
  const base = { parentId: null, timestamp: '2026-01-01T00:00:00Z', harnessMode: 'pi-sovereign' as const };
  const flat: SessionTreeEntry[] = [
    { ...base, id: 'u1', kind: 'user', content: 'example' },
    { ...base, id: 'r1', kind: 'tool_result', toolName: 'todo_write', toolStatus: 'completed', content: JSON.stringify({ ok: true, todos: [todo] }) },
    { ...base, id: 'a1', kind: 'assistant', content: 'done' },
  ];
  expect(resolveBranchTodos(flat)).toEqual([todo]);
  expect(resolveBranchTodos(flat, 'a1')).toEqual([todo]);
  expect(resolveBranchTodos(flat, null, [todo])).toEqual([]);
  expect(resolveBranchTodos([...flat, { ...base, id: 'a2', parentId: 'a1', kind: 'assistant' }], 'a2')).toEqual([todo]);
});

it('counts empty lines as real lines for creation, deletion and changes', () => {
  const create = buildUnifiedDiffPatch('blank.txt', '', '\n', false);
  const remove = buildUnifiedDiffPatch('blank.txt', '\n', '', true);
  expect(create).toMatchObject({ additions: 1, deletions: 0 });
  expect(remove).toMatchObject({ additions: 0, deletions: 1 });
  expect(buildUnifiedDiffPatch('blank.txt', '\n', '\n\n', true)).toMatchObject({ additions: 1, deletions: 0 });
  expect(buildUnifiedDiffPatch('blank.txt', '\n\n', '\n', true)).toMatchObject({ additions: 0, deletions: 1 });
});

/**
 * Unit regressions for `@osmat/protocol` session-tree helpers:
 * - `resolveBranchParentIdForEntry`
 * - `normalizeLegacyFlatEntryParents`
 * - `projectActiveBranchEntries` (legacy flat forks, pure-flat, continued-flat, root siblings)
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  deriveBranchPreview,
  formatSessionEntryPreview,
  indexSiblingBranches,
  isValidTodoWriteEntry,
  normalizeLegacyFlatEntryParents,
  projectActiveBranchEntries,
  resolveBranchParentIdForEntry,
  resolveBranchTodos,
  sameBranchSiblingInfo,
  truncateSessionTreeEntries,
  type BranchSiblingInfo,
  type SessionTreeEntry,
} from '../src/index.js';

const NOW = '2026-12-26T00:00:00.000Z';

function mk(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
): SessionTreeEntry {
  return { id, parentId, timestamp: NOW, kind, harnessMode: 'pi-sovereign', content };
}

describe('session-tree legacy flat branch helpers', () => {
  const legacyFlat: SessionTreeEntry[] = [
    mk('u1', null, 'user', 'Remember secret ALPHA-42'),
    mk('a1', null, 'assistant', 'Saved ALPHA-42'),
    mk('u2', null, 'user', 'Turn 2 original'),
    mk('a2', null, 'assistant', 'Turn 2 original reply'),
  ];

  it('resolveBranchParentIdForEntry resolves explicit parentId and derives flat predecessors', () => {
    expect(resolveBranchParentIdForEntry(legacyFlat, 'u2', undefined)).toBe('a1');
    expect(resolveBranchParentIdForEntry(legacyFlat, 'u2', 'a2')).toBe('a1');
    expect(resolveBranchParentIdForEntry(legacyFlat, 'a2', undefined)).toBe('u2');
    expect(resolveBranchParentIdForEntry(legacyFlat, 'u1', undefined)).toBeNull();
    expect(resolveBranchParentIdForEntry(legacyFlat, 'missing', undefined)).toBeNull();
    expect(resolveBranchParentIdForEntry([], 'u1', undefined)).toBeNull();

    const continuedFlat: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u3', 'a2', 'user', 'Turn 3 tree-linked'),
      mk('a3', 'u3', 'assistant', 'Turn 3 reply'),
    ];
    expect(resolveBranchParentIdForEntry(continuedFlat, 'u3', 'a3')).toBe('a2');
    expect(resolveBranchParentIdForEntry(continuedFlat, 'u2', 'a3')).toBe('a1');

    const rootSiblings: SessionTreeEntry[] = [
      mk('ru1', null, 'user', 'Root v1'),
      mk('ru2', null, 'user', 'Root v2'),
    ];
    expect(resolveBranchParentIdForEntry(rootSiblings, 'ru2', 'ru2')).toBeNull();
    expect(resolveBranchParentIdForEntry(rootSiblings, 'ru1', 'ru2')).toBeNull();
  });

  it('normalizeLegacyFlatEntryParents links leading flat runs and returns same reference otherwise', () => {
    const normalized = normalizeLegacyFlatEntryParents(legacyFlat);
    expect(normalized).not.toBe(legacyFlat);
    expect(normalized.map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['a1', 'u1'],
      ['u2', 'a1'],
      ['a2', 'u2'],
    ]);
    // Idempotent: already-linked session returns exact same reference
    expect(normalizeLegacyFlatEntryParents(normalized)).toBe(normalized);

    const continuedFlat: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u3', 'a2', 'user', 'Turn 3'),
      mk('a3', 'u3', 'assistant', 'Reply 3'),
    ];
    const normalizedContinued = normalizeLegacyFlatEntryParents(continuedFlat);
    expect(normalizedContinued.map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['a1', 'u1'],
      ['u2', 'a1'],
      ['a2', 'u2'],
      ['u3', 'a2'],
      ['a3', 'u3'],
    ]);
    expect(normalizedContinued[4]).toBe(continuedFlat[4]);
    expect(normalizedContinued[5]).toBe(continuedFlat[5]);

    const modernTree: SessionTreeEntry[] = [
      mk('m1', null, 'user', 'Root'),
      mk('m2', 'm1', 'assistant', 'Reply'),
    ];
    expect(normalizeLegacyFlatEntryParents(modernTree)).toBe(modernTree);

    const rootSiblings: SessionTreeEntry[] = [
      mk('ru1', null, 'user', 'Root v1'),
      mk('ru2', null, 'user', 'Root v2'),
    ];
    expect(normalizeLegacyFlatEntryParents(rootSiblings)).toBe(rootSiblings);

    const empty: SessionTreeEntry[] = [];
    expect(normalizeLegacyFlatEntryParents(empty)).toBe(empty);
    const single: SessionTreeEntry[] = [mk('only', null, 'user', 'Only')];
    expect(normalizeLegacyFlatEntryParents(single)).toBe(single);
  });

  it('projectActiveBranchEntries isolates root user subtrees while preserving flat and root-sibling invariants', () => {
    // Unnormalized legacy flat prefix + newly appended root user subtree must NOT prepend old flat prefix
    const unnormalizedRootFork: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u1_new', null, 'user', 'Fresh Turn 1'),
      mk('a1_new', 'u1_new', 'assistant', 'Fresh Reply 1'),
    ];
    expect(projectActiveBranchEntries(unnormalizedRootFork, 'a1_new').map((e) => e.id)).toEqual([
      'u1_new',
      'a1_new',
    ]);

    // Materialized legacy flat session forked at Turn 2 isolates both sibling branches cleanly
    const turn2Fork: SessionTreeEntry[] = [
      ...normalizeLegacyFlatEntryParents(legacyFlat),
      mk('u2_new', 'a1', 'user', 'Edited Turn 2'),
      mk('a2_new', 'u2_new', 'assistant', 'Edited Reply 2'),
    ];
    expect(projectActiveBranchEntries(turn2Fork, 'a2_new').map((e) => e.id)).toEqual([
      'u1',
      'a1',
      'u2_new',
      'a2_new',
    ]);
    expect(projectActiveBranchEntries(turn2Fork, 'a2').map((e) => e.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
    ]);

    // Pure-flat and continued-flat projection remain intact
    expect(projectActiveBranchEntries(legacyFlat, undefined).map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(projectActiveBranchEntries(legacyFlat, 'u2').map((e) => e.id)).toEqual(['u1', 'a1', 'u2']);
    const continued: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u3', 'a2', 'user', 'Turn 3'),
      mk('a3', 'u3', 'assistant', 'Reply 3'),
    ];
    expect(projectActiveBranchEntries(continued, 'a3').map((e) => e.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
      'u3',
      'a3',
    ]);

    // Root-branched user siblings remain isolated
    const rootSiblings: SessionTreeEntry[] = [
      mk('ru1', null, 'user', 'Root v1'),
      mk('ru2', null, 'user', 'Root v2'),
    ];
    expect(projectActiveBranchEntries(rootSiblings, 'ru2').map((e) => e.id)).toEqual(['ru2']);
  });

  it('preserves existing independent root branches during materialization and keeps projection/todos invariant across roundtrip', () => {
    const oldTodo: SessionTreeEntry = {
      id: 't_old',
      parentId: null,
      timestamp: NOW,
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolName: 'todo_write',
      toolStatus: 'completed',
      content: JSON.stringify({
        ok: true,
        todos: [{ id: 'old-1', title: 'Old flat task', status: 'in_progress' }],
      }),
    };
    const unnormalizedRootFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Remember secret ALPHA-42'),
      oldTodo,
      mk('a1', null, 'assistant', 'Saved ALPHA-42'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Turn 2 original reply'),
      mk('u1_new', null, 'user', 'Fresh Turn 1'),
      mk('a1_new', 'u1_new', 'assistant', 'Fresh Reply 1'),
    ];

    const normalized = normalizeLegacyFlatEntryParents(unnormalizedRootFork);
    expect(normalized.map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['t_old', 'u1'],
      ['a1', 't_old'],
      ['u2', 'a1'],
      ['a2', 'u2'],
      ['u1_new', null],
      ['a1_new', 'u1_new'],
    ]);
    // Existing independent root branch entries keep exact object references (not rewritten/persisted)
    expect(normalized[5]).toBe(unnormalizedRootFork[5]);
    expect(normalized[6]).toBe(unnormalizedRootFork[6]);

    // Single user followed by independent root branch has no legacy flat prefix to materialize
    const singleUserWithRootFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Single root v1'),
      mk('u2', null, 'user', 'Single root v2'),
      mk('a2', 'u2', 'assistant', 'Reply v2'),
    ];
    expect(normalizeLegacyFlatEntryParents(singleUserWithRootFork)).toBe(singleUserWithRootFork);

    // Roundtrip parity: projection and branch todos match before and after materialization for every leaf
    const fixtures: readonly SessionTreeEntry[][] = [
      legacyFlat,
      [...legacyFlat, mk('u3', 'a2', 'user', 'Turn 3'), mk('a3', 'u3', 'assistant', 'Reply 3')],
      unnormalizedRootFork,
      [mk('ru1', null, 'user', 'Root v1'), mk('ru2', null, 'user', 'Root v2')],
      singleUserWithRootFork,
    ];

    for (const fixture of fixtures) {
      const materialized = normalizeLegacyFlatEntryParents(fixture);
      const leafIds: Array<string | null | undefined> = [
        undefined,
        null,
        'missing-id',
        ...fixture.map((e) => e.id),
      ];
      for (const leafId of leafIds) {
        expect(projectActiveBranchEntries(materialized, leafId).map((e) => e.id)).toEqual(
          projectActiveBranchEntries(fixture, leafId).map((e) => e.id),
        );
        expect(resolveBranchTodos(materialized, leafId)).toEqual(resolveBranchTodos(fixture, leafId));
      }
    }

    // Independent root branch does not inherit old flat todos either before or after materialization
    expect(resolveBranchTodos(unnormalizedRootFork, 'a1_new')).toEqual([]);
    expect(resolveBranchTodos(normalized, 'a1_new')).toEqual([]);
    expect(resolveBranchTodos(normalized, 'a2')).toEqual([
      { id: 'old-1', title: 'Old flat task', status: 'in_progress' },
    ]);
  });

  it('truncateSessionTreeEntries normalizes leading legacy flat prefixes for beforeEntryId and afterEntryId', () => {
    const mixed: SessionTreeEntry[] = [
      mk('e0', null, 'user', 'Legacy turn 1'),
      mk('e1', null, 'assistant', 'Legacy reply 1'),
      mk('e2', 'e1', 'user', 'Tree-linked turn 2'),
      mk('e3', 'e2', 'assistant', 'Tree-linked reply 2'),
    ];

    // beforeEntryId at flat-prefix root removes the entire chain cleanly
    const beforeRoot = truncateSessionTreeEntries(mixed, { beforeEntryId: 'e0' });
    expect(beforeRoot).toEqual({ entries: [], activeLeafId: null });

    // afterEntryId at flat-prefix root removes all flat + tree-linked descendants
    const afterRoot = truncateSessionTreeEntries(mixed, { afterEntryId: 'e0' });
    expect(afterRoot?.entries.map((e) => e.id)).toEqual(['e0']);
    expect(afterRoot?.activeLeafId).toBe('e0');

    // beforeEntryId inside flat prefix keeps predecessor and sets activeLeafId to e0
    const beforeE1 = truncateSessionTreeEntries(mixed, { beforeEntryId: 'e1' });
    expect(beforeE1?.entries.map((e) => e.id)).toEqual(['e0']);
    expect(beforeE1?.activeLeafId).toBe('e0');
    expect(projectActiveBranchEntries(beforeE1!.entries, beforeE1!.activeLeafId).map((e) => e.id)).toEqual(['e0']);

    // Mid-session fork preserves unrelated sibling branch when truncating inside legacy flat prefix
    const mixedFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1'),
      mk('a1', null, 'assistant', 'Reply 1'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Reply 2 original'),
      mk('u2b', 'a1', 'user', 'Turn 2 edited'),
      mk('a2b', 'u2b', 'assistant', 'Reply 2 edited'),
    ];
    const beforeU2 = truncateSessionTreeEntries(mixedFork, { beforeEntryId: 'u2' });
    expect(beforeU2?.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2b', 'a2b']);
    expect(beforeU2?.activeLeafId).toBe('a1');

    const afterU2 = truncateSessionTreeEntries(mixedFork, { afterEntryId: 'u2' });
    expect(afterU2?.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'u2b', 'a2b']);
    expect(afterU2?.activeLeafId).toBe('u2');

    // Pure flat sessions and numeric keepCount remain backward compatible
    const pureFlatBefore = truncateSessionTreeEntries(legacyFlat, { beforeEntryId: 'u2' });
    expect(pureFlatBefore?.entries.map((e) => e.id)).toEqual(['u1', 'a1']);
    expect(pureFlatBefore?.activeLeafId).toBe('a1');

    const keepTwo = truncateSessionTreeEntries(mixed, { keepCount: 2 });
    expect(keepTwo?.entries.map((e) => e.id)).toEqual(['e0', 'e1']);
    expect(keepTwo?.activeLeafId).toBe('e1');
  });

  it('indexSiblingBranches normalizes legacy flat sessions, filters includedEntryIds, and guards cycles', () => {
    // Pure legacy flat session has no branches
    expect(indexSiblingBranches(legacyFlat).size).toBe(0);
    expect(indexSiblingBranches([mk('only', null, 'user', 'Only')]).size).toBe(0);

    // Root user-only siblings remain paired
    const rootUsers: SessionTreeEntry[] = [
      mk('ru1', null, 'user', 'Root v1'),
      mk('ru2', null, 'user', 'Root v2'),
    ];
    expect(indexSiblingBranches(rootUsers).get('ru2')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'ru1',
      nextLeafId: null,
      siblings: [
        { entryId: 'ru1', leafId: 'ru1' },
        { entryId: 'ru2', leafId: 'ru2' },
      ],
    });

    // Legacy flat root fork resolves deepest leaf on inactive flat prefix
    const rootFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1 original'),
      mk('a1', null, 'assistant', 'Reply 1 original'),
      mk('u1_new', null, 'user', 'Turn 1 edited'),
      mk('a1_new', 'u1_new', 'assistant', 'Reply 1 edited'),
    ];
    const rootForkIndex = indexSiblingBranches(rootFork);
    expect(rootForkIndex.get('u1_new')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a1',
      nextLeafId: null,
      siblings: [
        { entryId: 'u1', leafId: 'a1' },
        { entryId: 'u1_new', leafId: 'a1_new' },
      ],
    });

    // Legacy flat mid-session fork pairs u2/u2b without falsely pairing u1 and supports includedEntryIds filtering
    const midFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1'),
      mk('a1', null, 'assistant', 'Reply 1'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Reply 2 original'),
      mk('u2b', 'a1', 'user', 'Turn 2 edited'),
      mk('a2b', 'u2b', 'assistant', 'Reply 2 edited'),
    ];
    const filtered = indexSiblingBranches(midFork, new Set(['u1', 'a1', 'u2b', 'a2b']));
    expect(filtered.has('u1')).toBe(false);
    expect(filtered.has('u2')).toBe(false);
    expect(filtered.get('u2b')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a2',
      nextLeafId: null,
      siblings: [
        { entryId: 'u2', leafId: 'a2' },
        { entryId: 'u2b', leafId: 'a2b' },
      ],
    });
    expect(indexSiblingBranches(midFork, new Set()).size).toBe(0);

    // Cycle in parentId links (a1 -> c1 -> c2 -> c1) terminates cleanly without hanging
    const directCycle: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Root'),
      mk('a1', 'u1', 'assistant', 'Branch A'),
      mk('a2', 'u1', 'assistant', 'Branch B'),
      mk('c1', 'a1', 'user', 'C1'),
      mk('c2', 'c1', 'assistant', 'C2'),
      mk('c1', 'c2', 'user', 'C1 loop'),
    ];
    const cycIndex = indexSiblingBranches(directCycle);
    expect(cycIndex.get('a2')?.prevLeafId).toBe('c2');
  });

  it('indexSiblingBranches groups tool-using compare/regenerated siblings under owning user without false linear siblings', () => {
    // Case A: Compare run where Model A calls read_file and Model B answers directly
    const compareMixed: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Inspect config'),
      mk('tc1', 'u1', 'tool_call', '{"path":"config.json"}'),
      mk('tr1', 'tc1', 'tool_result', '{"ok":true}'),
      mk('a1', 'tr1', 'assistant', 'Model A answer after read_file'),
      mk('a2', 'u1', 'assistant', 'Model B direct answer'),
    ];
    const mixedIndex = indexSiblingBranches(compareMixed);
    expect(mixedIndex.size).toBe(2);
    expect(mixedIndex.get('a1')).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a2',
      siblings: [
        { entryId: 'a1', leafId: 'a1' },
        { entryId: 'a2', leafId: 'a2' },
      ],
    });
    expect(mixedIndex.get('a2')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a1',
      nextLeafId: null,
      siblings: [
        { entryId: 'a1', leafId: 'a1' },
        { entryId: 'a2', leafId: 'a2' },
      ],
    });
    // Active-branch includedEntryIds filtering on Model A preserves switcher to Model B
    const mixedActiveA = indexSiblingBranches(compareMixed, new Set(['u1', 'tc1', 'tr1', 'a1']));
    expect(mixedActiveA.size).toBe(1);
    expect(mixedActiveA.get('a1')?.nextLeafId).toBe('a2');

    // Case B: Regenerated turn where both Attempt 1 and Attempt 2 call tools (plus follow-up on Attempt 1)
    const regenBothTools: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Check status'),
      mk('tc1', 'u1', 'tool_call', '{"cmd":"git status"}'),
      mk('tr1', 'tc1', 'tool_result', 'clean'),
      mk('a1', 'tr1', 'assistant', 'Attempt 1 reply'),
      mk('u2', 'a1', 'user', 'Follow-up on attempt 1'),
      mk('a1_follow', 'u2', 'assistant', 'Follow-up reply'),
      mk('tc2', 'u1', 'tool_call', '{"cmd":"git status -s"}'),
      mk('tr2', 'tc2', 'tool_result', 'clean'),
      mk('a2', 'tr2', 'assistant', 'Attempt 2 reply'),
    ];
    const regenIndex = indexSiblingBranches(regenBothTools);
    expect(regenIndex.size).toBe(2);
    expect(regenIndex.get('a1')).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a2',
      siblings: [
        { entryId: 'a1', leafId: 'a1_follow' },
        { entryId: 'a2', leafId: 'a2' },
      ],
    });
    expect(regenIndex.get('a2')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a1_follow',
      nextLeafId: null,
      siblings: [
        { entryId: 'a1', leafId: 'a1_follow' },
        { entryId: 'a2', leafId: 'a2' },
      ],
    });

    // Intermediate system_delta, compaction, and context_edit entries are walked through cleanly
    const withNonDialogue: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Summarize repo'),
      mk('sd1', 'u1', 'system_delta', 'delta'),
      mk('cmp1', 'sd1', 'compaction', 'compact'),
      mk('ce1', 'cmp1', 'context_edit', 'fold'),
      mk('a1', 'ce1', 'assistant', 'Branch 1 reply'),
      mk('a2', 'u1', 'assistant', 'Branch 2 reply'),
    ];
    expect(indexSiblingBranches(withNonDialogue).get('a1')?.nextLeafId).toBe('a2');

    // Linear multi-step tool loop MUST NOT produce false sibling groups
    const linearToolLoop: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Fix the bug'),
      mk('a_pre', 'u1', 'assistant', 'Let me inspect the file first.'),
      mk('tc1', 'a_pre', 'tool_call', '{"path":"a.ts"}'),
      mk('tr1', 'tc1', 'tool_result', 'file content'),
      mk('a_mid', 'tr1', 'assistant', 'Now running tests.'),
      mk('tc2', 'a_mid', 'tool_call', '{"cmd":"npm test"}'),
      mk('tr2', 'tc2', 'tool_result', 'ok'),
      mk('a_final', 'tr2', 'assistant', 'All tests pass.'),
    ];
    expect(indexSiblingBranches(linearToolLoop).size).toBe(0);

    // Multi-step tool branch alongside a direct sibling groups only branch-terminal replies (a_final & a2)
    const multiStepPlusDirect: SessionTreeEntry[] = [
      ...linearToolLoop,
      mk('a2', 'u1', 'assistant', 'Direct answer from Model B'),
    ];
    const multiStepIndex = indexSiblingBranches(multiStepPlusDirect);
    expect(multiStepIndex.size).toBe(2);
    expect(multiStepIndex.has('a_pre')).toBe(false);
    expect(multiStepIndex.has('a_mid')).toBe(false);
    expect(multiStepIndex.get('a_final')).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a2',
      siblings: [
        { entryId: 'a_final', leafId: 'a_final' },
        { entryId: 'a2', leafId: 'a2' },
      ],
    });

    // Cycle in intermediate tool entries terminates cleanly without hanging
    const toolCycle: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Root'),
      mk('tc1', 'tr1', 'tool_call', 'loop'),
      mk('tr1', 'tc1', 'tool_result', 'loop'),
      mk('a1', 'tr1', 'assistant', 'Cycled branch'),
      mk('a2', 'u1', 'assistant', 'Direct branch'),
    ];
    expect(indexSiblingBranches(toolCycle).size).toBe(0);
  });

  it('indexSiblingBranches keeps active-path terminal assistant when another branch continues a tool loop', () => {
    // u1 -> a1 -> u2 -> a3 (user follow-up path)
    // u1 -> a1 -> tc -> tr -> a1b (inactive tool-loop continuation off a1)
    // u1 -> a2 (sibling reply to u1)
    const forkedAssistant: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Question 1'),
      mk('a1', 'u1', 'assistant', 'Reply 1'),
      mk('u2', 'a1', 'user', 'Follow-up on Reply 1'),
      mk('a3', 'u2', 'assistant', 'Follow-up answer'),
      mk('a2', 'u1', 'assistant', 'Reply 2'),
      mk('tc', 'a1', 'tool_call', '{"path":"a.ts"}'),
      mk('tr', 'tc', 'tool_result', 'ok'),
      mk('a1b', 'tr', 'assistant', 'Tool-continued Reply 1b'),
    ];

    // Active path u1 -> a1 -> u2 -> a3: a1 is terminal on this path and must keep 2-item nav to a2
    const userPathIndex = indexSiblingBranches(forkedAssistant, new Set(['u1', 'a1', 'u2', 'a3']));
    expect(userPathIndex.size).toBe(1);
    expect(userPathIndex.get('a1')).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a2',
      siblings: [
        { entryId: 'a1', leafId: 'a1b' },
        { entryId: 'a2', leafId: 'a2' },
      ],
    });

    // Active path u1 -> a1 -> tc -> tr -> a1b: a1 is intermediate, a1b is terminal and pairs with a2
    const toolPathIndex = indexSiblingBranches(forkedAssistant, new Set(['u1', 'a1', 'tc', 'tr', 'a1b']));
    expect(toolPathIndex.size).toBe(1);
    expect(toolPathIndex.has('a1')).toBe(false);
    expect(toolPathIndex.get('a1b')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a2',
      nextLeafId: null,
      siblings: [
        { entryId: 'a2', leafId: 'a2' },
        { entryId: 'a1b', leafId: 'a1b' },
      ],
    });

    // Active path u1 -> a2: pairs with terminal leaf a1b on the sibling branch
    const siblingPathIndex = indexSiblingBranches(forkedAssistant, new Set(['u1', 'a2']));
    expect(siblingPathIndex.size).toBe(1);
    expect(siblingPathIndex.get('a2')).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a1b',
      siblings: [
        { entryId: 'a2', leafId: 'a2' },
        { entryId: 'a1b', leafId: 'a1b' },
      ],
    });

    // Without sibling a2, neither active path produces a false sibling group between a1 and a1b
    const noOtherSibling = forkedAssistant.filter((e) => e.id !== 'a2');
    expect(indexSiblingBranches(noOtherSibling, new Set(['u1', 'a1', 'u2', 'a3'])).size).toBe(0);
    expect(indexSiblingBranches(noOtherSibling, new Set(['u1', 'a1', 'tc', 'tr', 'a1b'])).size).toBe(0);

    // Shared tool_result branching into two assistant replies still excludes ancestor a1
    const sharedToolResultFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Inspect'),
      mk('a1', 'u1', 'assistant', 'Running tool'),
      mk('tc', 'a1', 'tool_call', '{"path":"x.ts"}'),
      mk('tr', 'tc', 'tool_result', 'data'),
      mk('a1b', 'tr', 'assistant', 'Interpretation B'),
      mk('a1c', 'tr', 'assistant', 'Interpretation C'),
    ];
    const sharedForkIndex = indexSiblingBranches(
      sharedToolResultFork,
      new Set(['u1', 'a1', 'tc', 'tr', 'a1c']),
    );
    expect(sharedForkIndex.size).toBe(1);
    expect(sharedForkIndex.has('a1')).toBe(false);
    expect(sharedForkIndex.get('a1c')?.prevLeafId).toBe('a1b');
  });

  it('sameBranchSiblingInfo compares fields and sibling targets structurally', () => {
    const base: BranchSiblingInfo = {
      index: 1,
      total: 2,
      prevLeafId: 'a2',
      nextLeafId: null,
      siblings: [
        { entryId: 'u2', leafId: 'a2' },
        { entryId: 'u2b', leafId: 'a2b' },
      ],
    };
    const equalCopy: BranchSiblingInfo = {
      ...base,
      siblings: base.siblings.map((s) => ({ ...s })),
    };

    expect(sameBranchSiblingInfo(base, base)).toBe(true);
    expect(sameBranchSiblingInfo(base, equalCopy)).toBe(true);
    expect(sameBranchSiblingInfo(base, { ...equalCopy, index: 0 })).toBe(false);
    expect(sameBranchSiblingInfo(base, { ...equalCopy, total: 3 })).toBe(false);
    expect(sameBranchSiblingInfo(base, { ...equalCopy, prevLeafId: 'other' })).toBe(false);
    expect(sameBranchSiblingInfo(base, { ...equalCopy, nextLeafId: 'a3' })).toBe(false);
    expect(sameBranchSiblingInfo(base, { ...equalCopy, siblings: [equalCopy.siblings[0]!] })).toBe(false);
    expect(
      sameBranchSiblingInfo(base, {
        ...equalCopy,
        siblings: [
          { entryId: 'u2', leafId: 'a2' },
          { entryId: 'u2c', leafId: 'a2b' },
        ],
      }),
    ).toBe(false);
    expect(
      sameBranchSiblingInfo(base, {
        ...equalCopy,
        siblings: [
          { entryId: 'u2', leafId: 'a2' },
          { entryId: 'u2b', leafId: 'a2_other' },
        ],
      }),
    ).toBe(false);
  });

  it('formatSessionEntryPreview matches deriveBranchPreview including 140-char surrogate-pair truncation', () => {
    expect(formatSessionEntryPreview(mk('u1', null, 'user', '  hello\n\tworld  '))).toBe('hello world');
    expect(formatSessionEntryPreview(mk('a1', 'u1', 'assistant', '   \n\t '))).toBe('');
    expect(formatSessionEntryPreview(mk('tc1', 'u1', 'tool_call', 'ignored'))).toBe('');
    expect(formatSessionEntryPreview(mk('tr1', 'tc1', 'tool_result', 'ignored'))).toBe('');

    const exact140 = 'x'.repeat(140);
    expect(formatSessionEntryPreview(mk('a2', 'u1', 'assistant', exact140))).toBe(exact140);

    const over140 = `${'y'.repeat(140)}zzz`;
    expect(formatSessionEntryPreview(mk('a3', 'u1', 'assistant', over140))).toBe('y'.repeat(140));

    // Surrogate pair straddling index 139-140 must not split the high surrogate
    const surrogateBoundary = mk('a4', 'u1', 'assistant', `${'z'.repeat(139)}😀end`);
    expect(formatSessionEntryPreview(surrogateBoundary)).toBe('z'.repeat(139));
    expect(deriveBranchPreview([surrogateBoundary], 'a4')).toBe('z'.repeat(139));
    const spaced = '\n '.repeat(90) + '开头\u3000\t' + '字'.repeat(136) + ' \n尾部';
    expect(formatSessionEntryPreview(mk('a5', 'u1', 'assistant', spaced))).toBe(`开头 ${'字'.repeat(136)} `);
    expect(formatSessionEntryPreview(mk('a6', 'u1', 'assistant', 'end' + '\t'.repeat(200)))).toBe('end');
  });

  it('isValidTodoWriteEntry accepts only valid non-error todo_write tool results', () => {
    const valid: SessionTreeEntry = {
      id: 'tw_ok',
      parentId: 'u1',
      timestamp: NOW,
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolName: 'todo_write',
      toolStatus: 'completed',
      content: JSON.stringify({ ok: true, todos: [{ id: '1', title: 'Task', status: 'pending' }] }),
    };
    expect(isValidTodoWriteEntry(valid)).toBe(true);
    expect(isValidTodoWriteEntry({ ...valid, isError: true })).toBe(false);
    expect(isValidTodoWriteEntry({ ...valid, toolStatus: 'failed' })).toBe(false);
    expect(isValidTodoWriteEntry({ ...valid, toolStatus: 'blocked' })).toBe(false);
    expect(isValidTodoWriteEntry({ ...valid, toolName: 'bash' })).toBe(false);
    expect(isValidTodoWriteEntry({ ...valid, kind: 'assistant' })).toBe(false);
    expect(isValidTodoWriteEntry({ ...valid, content: '{invalid' })).toBe(false);
    expect(isValidTodoWriteEntry({ ...valid, content: JSON.stringify({ ok: false, todos: [] }) })).toBe(false);
    expect(isValidTodoWriteEntry({ ...valid, content: JSON.stringify({ ok: true }) })).toBe(false);
  });
});

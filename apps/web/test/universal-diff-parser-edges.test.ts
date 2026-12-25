/**
 * Osmat — Universal Diff Parser Edge Cases Regression Suite.
 * Covers leading header stripping (-- / ++ comment preservation), non-diff log rejection,
 * and Codex apply_patch hunk header normalization.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  extractAllToolDiffs,
  extractSessionDiffsFromItems,
  parseAllUnifiedDiffs,
  parseCodexApplyPatch,
  parseJsonToolDiff,
  parseSearchReplaceBlocks,
} from '../src/lib/universalDiffParser';

describe('synthesized diffs preserve -- and ++ body lines', () => {
  it('preserves deleted -- comments and added ++ lines in parseJsonToolDiff single edit and multi-edit', () => {
    const single = parseJsonToolDiff(
      {
        file_path: 'migrations/001.sql',
        old_string: 'SELECT 1;\n-- old comment\nSELECT 2;',
        new_string: 'SELECT 1;\n++ new comment\nSELECT 2;',
      },
      'Edit: migrations/001.sql',
    );
    expect(single).toHaveLength(1);
    expect(single[0]!.added).toBe(1);
    expect(single[0]!.removed).toBe(1);
    expect(single[0]!.patch).toContain('--- old comment');
    expect(single[0]!.patch).toContain('+++ new comment');
    expect(single[0]!.lines.find((l) => l.text === '--- old comment')).toEqual({
      kind: 'del',
      text: '--- old comment',
      oldLine: 2,
    });
    expect(single[0]!.lines.find((l) => l.text === '+++ new comment')).toEqual({
      kind: 'add',
      text: '+++ new comment',
      newLine: 2,
    });

    const multi = parseJsonToolDiff(
      {
        file_path: 'migrations/002.sql',
        edits: [
          { old_string: '-- first old', new_string: '++ first new' },
          { old_string: '-- second old', new_string: '++ second new' },
        ],
      },
      'MultiEdit: migrations/002.sql',
    );
    expect(multi).toHaveLength(1);
    expect(multi[0]!.added).toBe(2);
    expect(multi[0]!.removed).toBe(2);
    expect(multi[0]!.lines.filter((l) => l.kind === 'del').map((l) => l.text)).toEqual([
      '--- first old',
      '--- second old',
    ]);
    expect(multi[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.text)).toEqual([
      '+++ first new',
      '+++ second new',
    ]);
  });

  it('preserves deleted -- comments and added ++ lines in parseSearchReplaceBlocks', () => {
    const block = [
      '<<<<<<< SEARCH',
      'SELECT 1;',
      '-- old comment',
      'SELECT 2;',
      '=======',
      'SELECT 1;',
      '++ new comment',
      'SELECT 2;',
      '>>>>>>> REPLACE',
    ].join('\n');

    const parsed = parseSearchReplaceBlocks(block, 'search_replace: migrations/003.sql');
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.filePath).toBe('migrations/003.sql');
    expect(parsed[0]!.added).toBe(1);
    expect(parsed[0]!.removed).toBe(1);
    expect(parsed[0]!.lines.find((l) => l.text === '--- old comment')).toEqual({
      kind: 'del',
      text: '--- old comment',
      oldLine: 2,
    });
    expect(parsed[0]!.lines.find((l) => l.text === '+++ new comment')).toEqual({
      kind: 'add',
      text: '+++ new comment',
      newLine: 2,
    });
  });
});

describe('non-diff Bash and Read logs are rejected as diffs', () => {
  it('returns null from extractAllToolDiffs and empty from extractSessionDiffsFromItems for ordinary tool logs', () => {
    const bashLogItem = {
      kind: 'tool',
      title: 'Bash: npm test',
      command: 'npm test',
      output: [
        '--- test summary ---',
        '+++ all checks passed',
        '@@suite: unit',
        'Done in 1.2s',
      ].join('\n'),
    };
    const readDocItem = {
      kind: 'tool',
      title: 'Read: docs/notes.md',
      outputText: [
        '--- title: Notes',
        '+++ section header',
        '@@mention user',
        'Plain markdown body',
      ].join('\n'),
    };
    const loneMarkersItem = {
      kind: 'tool',
      title: 'Bash: echo markers',
      text: '--- not a diff header\n+++ also not a diff header\n@@ not a hunk range',
    };

    expect(parseAllUnifiedDiffs(bashLogItem.output, bashLogItem.title)).toEqual([]);
    expect(extractAllToolDiffs(bashLogItem)).toBeNull();
    expect(extractAllToolDiffs(readDocItem)).toBeNull();
    expect(extractAllToolDiffs(loneMarkersItem)).toBeNull();
    expect(extractSessionDiffsFromItems([bashLogItem, readDocItem, loneMarkersItem])).toEqual([]);
  });

  it('still accepts valid headerless hunks and binary placeholder diffs', () => {
    const headerless = parseAllUnifiedDiffs('@@ -1,2 +1,2 @@\n-old\n+new\n keep', 'src/a.ts');
    expect(headerless).toHaveLength(1);
    expect(headerless[0]!.added).toBe(1);
    expect(headerless[0]!.removed).toBe(1);

    const binaryPlaceholder = parseAllUnifiedDiffs(
      '--- a/logo.png\n+++ b/logo.png\n@@ -0,0 +0,0 @@\n(binary file)',
      'logo.png',
    );
    expect(binaryPlaceholder).toHaveLength(1);
    expect(binaryPlaceholder[0]!.filePath).toBe('logo.png');
  });
});

describe('parseCodexApplyPatch hunk header normalization', () => {
  it('emits accurate range headers for Add File, empty Add File, and Delete File', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: migrations/new.sql',
      '+SELECT 1;',
      '+++ added comment',
      '+SELECT 2;',
      '+SELECT 3;',
      '*** Add File: empty.txt',
      '*** Delete File: migrations/old.sql',
      '-SELECT 0;',
      '--- removed comment',
      '-SELECT 9;',
      '*** End Patch',
    ].join('\n');

    const diffs = parseCodexApplyPatch(patch);
    expect(diffs).toHaveLength(3);

    const added = diffs[0]!;
    expect(added.filePath).toBe('migrations/new.sql');
    expect(added.status).toBe('added');
    expect(added.added).toBe(4);
    expect(added.removed).toBe(0);
    expect(added.patch).toContain('@@ -0,0 +1,4 @@');
    expect(added.lines.find((l) => l.text === '+++ added comment')).toEqual({
      kind: 'add',
      text: '+++ added comment',
      newLine: 2,
    });

    const emptyAdded = diffs[1]!;
    expect(emptyAdded.filePath).toBe('empty.txt');
    expect(emptyAdded.status).toBe('added');
    expect(emptyAdded.added).toBe(0);
    expect(emptyAdded.removed).toBe(0);
    expect(emptyAdded.patch).toContain('@@ -0,0 +0,0 @@');

    const deleted = diffs[2]!;
    expect(deleted.filePath).toBe('migrations/old.sql');
    expect(deleted.status).toBe('deleted');
    expect(deleted.added).toBe(0);
    expect(deleted.removed).toBe(3);
    expect(deleted.patch).toContain('@@ -1,3 +0,0 @@');
    expect(deleted.lines.find((l) => l.text === '--- removed comment')).toEqual({
      kind: 'del',
      text: '--- removed comment',
      oldLine: 2,
    });
  });

  it('normalizes bare @@ and context-anchored @@ hunks while preserving valid range headers unchanged', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: migrations/mixed.sql',
      '@@ -10,3 +10,3 @@',
      ' SELECT 1;',
      '--- existing range del',
      '+++ existing range add',
      ' SELECT 2;',
      '@@ fn apply_migration()',
      ' BEGIN;',
      '--- context del comment',
      '+++ context add comment',
      ' COMMIT;',
      '@@',
      '--- bare del comment',
      '+++ bare add comment',
      '+SELECT 3;',
      '*** End Patch',
    ].join('\n');

    const diffs = parseCodexApplyPatch(patch);
    expect(diffs).toHaveLength(1);
    const diff = diffs[0]!;
    expect(diff.filePath).toBe('migrations/mixed.sql');
    expect(diff.status).toBe('modified');
    expect(diff.added).toBe(4);
    expect(diff.removed).toBe(3);

    const hunkTexts = diff.lines.filter((l) => l.kind === 'hunk').map((l) => l.text);
    expect(hunkTexts).toEqual([
      '@@ -10,3 +10,3 @@',
      '@@ -13,3 +13,3 @@ fn apply_migration()',
      '@@ -16,1 +16,2 @@',
    ]);

    expect(diff.lines.find((l) => l.text === '--- existing range del')).toEqual({
      kind: 'del',
      text: '--- existing range del',
      oldLine: 11,
    });
    expect(diff.lines.find((l) => l.text === '+++ existing range add')).toEqual({
      kind: 'add',
      text: '+++ existing range add',
      newLine: 11,
    });
    expect(diff.lines.find((l) => l.text === '--- context del comment')).toEqual({
      kind: 'del',
      text: '--- context del comment',
      oldLine: 14,
    });
    expect(diff.lines.find((l) => l.text === '+++ context add comment')).toEqual({
      kind: 'add',
      text: '+++ context add comment',
      newLine: 14,
    });
    expect(diff.lines.find((l) => l.text === '--- bare del comment')).toEqual({
      kind: 'del',
      text: '--- bare del comment',
      oldLine: 16,
    });
    expect(diff.lines.find((l) => l.text === '+++ bare add comment')).toEqual({
      kind: 'add',
      text: '+++ bare add comment',
      newLine: 16,
    });
  });
});

/**
 * Osmat — Universal Diff Parser Edge Cases Regression Suite.
 * Covers leading header stripping (-- / ++ comment preservation), non-diff log rejection,
 * and Codex apply_patch hunk header normalization.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UnifiedDiffViewer } from '../src/components/UnifiedDiffViewer';
import {
  annotateUnifiedLines,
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

describe('tool diff file identity', () => {
  it('preserves real directories when both unified headers use the same path', () => {
    const patches = ['a/x.ts', 'b/x.ts', 'x.ts'].map(path => `--- ${path}\n+++ ${path}\n@@ -1 +1 @@\n-old\n+new`);
    expect(parseAllUnifiedDiffs(patches.join('\n')).map(item => item.filePath)).toEqual(['a/x.ts', 'b/x.ts', 'x.ts']);
  });

  it('keeps real a/ and b/ directories distinct from the root when aggregating edits', () => {
    const diffs = extractSessionDiffsFromItems(['a/x.ts', 'b\\x.ts', 'x.ts'].map((file_path) => ({
      kind: 'tool',
      title: 'Edit',
      rawInput: { file_path, old_string: 'old', new_string: 'new' },
    })));
    expect(diffs).toMatchObject([
      { filePath: 'a/x.ts', added: 1, removed: 1 },
      { filePath: 'b/x.ts', added: 1, removed: 1 },
      { filePath: 'x.ts', added: 1, removed: 1 },
    ]);
  });

  it('strips only the Git header prefix when reading back a Codex patch', () => {
    const diffs = parseCodexApplyPatch([
      '*** Begin Patch',
      '*** Delete File: a/x.ts',
      '*** Add File: b/x.ts',
      '+new',
      '*** End Patch',
    ].join('\n'));
    expect(diffs.map((d) => d.filePath)).toEqual(['a/x.ts', 'b/x.ts']);
    expect(diffs[0]!.patch).toContain('--- a/a/x.ts');
    expect(diffs[1]!.patch).toContain('+++ b/b/x.ts');
    const parsed = parseAllUnifiedDiffs(diffs.map((d) => d.patch).join('\n'));
    expect(parsed.map((d) => d.filePath)).toEqual(['a/x.ts', 'b/x.ts']);
  });

  it('preserves drive letters in headerless hunks while still removing tool title prefixes', () => {
    const patch = '@@ -1 +1 @@\n-old\n+new';
    const diffs = extractSessionDiffsFromItems([
      { rawInput: { file_path: 'C:\\src\\x.ts', patch } },
      { rawInput: { file_path: 'D:/src/x.ts', patch } },
      { title: 'Edit: c:/src/x.ts', diff: patch },
    ]);
    expect(diffs).toMatchObject([
      { filePath: 'C:/src/x.ts', added: 2, removed: 2 },
      { filePath: 'D:/src/x.ts', added: 1, removed: 1 },
    ]);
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

  it('preserves context-anchored and bare @@ hunks with real body budgets and no fabricated line numbers', () => {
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
      '@@ fn apply_migration()',
      '@@',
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
    expect(diff.lines.find((l) => l.text === ' BEGIN;')).toEqual({
      kind: 'ctx',
      text: ' BEGIN;',
    });
    expect(diff.lines.find((l) => l.text === '--- context del comment')).toEqual({
      kind: 'del',
      text: '--- context del comment',
    });
    expect(diff.lines.find((l) => l.text === '+++ context add comment')).toEqual({
      kind: 'add',
      text: '+++ context add comment',
    });
    expect(diff.lines.find((l) => l.text === '--- bare del comment')).toEqual({
      kind: 'del',
      text: '--- bare del comment',
    });
    expect(diff.lines.find((l) => l.text === '+++ bare add comment')).toEqual({
      kind: 'add',
      text: '+++ bare add comment',
    });
    expect(diff.lines.find((l) => l.text === '+SELECT 3;')).toEqual({
      kind: 'add',
      text: '+SELECT 3;',
    });
  });

  it('clears line numbers when annotateUnifiedLines enters a non-numeric @@ anchor after a numeric hunk', () => {
    const annotated = annotateUnifiedLines([
      '@@ -50,2 +50,2 @@',
      '-old50',
      '+new50',
      ' ctx51',
      '@@ function farAway()',
      '-oldFar',
      '+newFar',
    ]);
    expect(annotated.lines.find((l) => l.text === '-old50')).toEqual({
      kind: 'del',
      text: '-old50',
      oldLine: 50,
    });
    expect(annotated.lines.find((l) => l.text === '-oldFar')).toEqual({
      kind: 'del',
      text: '-oldFar',
    });
    expect(annotated.lines.find((l) => l.text === '+newFar')).toEqual({
      kind: 'add',
      text: '+newFar',
    });
  });
});

function parseRenderedDiffRows(html: string): Array<{
  kind: string;
  hasGutter: boolean;
  lineNums: string[];
  code: string;
}> {
  const rowRe =
    /<div class="ah-diff-line is-(\w+)( has-gutter)?">(?:<span class="ah-diff-gutter[^"]*"[^>]*><span class="ah-diff-ln">([^<]*)<\/span><span class="ah-diff-ln">([^<]*)<\/span><\/span>)?<span class="ah-diff-code">([^<]*)<\/span><\/div>/g;
  const rows: Array<{ kind: string; hasGutter: boolean; lineNums: string[]; code: string }> = [];
  let m: RegExpExecArray | null = rowRe.exec(html);
  while (m !== null) {
    rows.push({
      kind: m[1]!,
      hasGutter: Boolean(m[2]),
      lineNums: m[2] ? [m[3] ?? '', m[4] ?? ''] : [],
      code: m[5] ?? '',
    });
    m = rowRe.exec(html);
  }
  return rows;
}

describe('UnifiedDiffViewer line numbers for Codex context-anchored hunks', () => {
  it('omits gutter line numbers for a standalone unnumbered context-anchor patch', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/sample.ts',
      '@@ function farFromStart()',
      '-old',
      '+new',
      '*** End Patch',
    ].join('\n');

    const diffs = parseCodexApplyPatch(patch);
    expect(diffs).toHaveLength(1);
    const diff = diffs[0]!;
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.lines.find((l) => l.text === '-old')).toEqual({ kind: 'del', text: '-old' });
    expect(diff.lines.find((l) => l.text === '+new')).toEqual({ kind: 'add', text: '+new' });

    const html = renderToStaticMarkup(
      createElement(UnifiedDiffViewer, { lines: diff.lines, patch: diff.patch, isEn: true }),
    );
    expect(html).not.toContain('ah-diff-gutter');
    expect(html).not.toContain('@@ -1,1 +1,1 @@');

    const rows = parseRenderedDiffRows(html);
    expect(rows).toEqual([
      { kind: 'meta', hasGutter: false, lineNums: [], code: '--- a/src/sample.ts' },
      { kind: 'meta', hasGutter: false, lineNums: [], code: '+++ b/src/sample.ts' },
      { kind: 'hunk', hasGutter: false, lineNums: [], code: '@@ function farFromStart()' },
      { kind: 'del', hasGutter: false, lineNums: [], code: '-old' },
      { kind: 'add', hasGutter: false, lineNums: [], code: '+new' },
    ]);
  });

  it('shows absolute line numbers only for numeric hunks and blank gutter cells for a far-away anchor hunk', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/sample.ts',
      '@@ -10,3 +10,3 @@',
      ' const keep = 1;',
      '-const oldVal = 2;',
      '+const newVal = 2;',
      ' const tail = 3;',
      '@@ function farFromStart()',
      '--- old comment',
      '+++ new comment',
      '*** End Patch',
    ].join('\n');

    const diffs = parseCodexApplyPatch(patch);
    expect(diffs).toHaveLength(1);
    const diff = diffs[0]!;

    const html = renderToStaticMarkup(
      createElement(UnifiedDiffViewer, { lines: diff.lines, patch: diff.patch, isEn: true }),
    );
    const rows = parseRenderedDiffRows(html);
    expect(rows).toEqual([
      { kind: 'meta', hasGutter: true, lineNums: ['', ''], code: '--- a/src/sample.ts' },
      { kind: 'meta', hasGutter: true, lineNums: ['', ''], code: '+++ b/src/sample.ts' },
      { kind: 'hunk', hasGutter: true, lineNums: ['', ''], code: '@@ -10,3 +10,3 @@' },
      { kind: 'ctx', hasGutter: true, lineNums: ['10', '10'], code: ' const keep = 1;' },
      { kind: 'del', hasGutter: true, lineNums: ['11', ''], code: '-const oldVal = 2;' },
      { kind: 'add', hasGutter: true, lineNums: ['', '11'], code: '+const newVal = 2;' },
      { kind: 'ctx', hasGutter: true, lineNums: ['12', '12'], code: ' const tail = 3;' },
      { kind: 'hunk', hasGutter: true, lineNums: ['', ''], code: '@@ function farFromStart()' },
      { kind: 'del', hasGutter: true, lineNums: ['', ''], code: '--- old comment' },
      { kind: 'add', hasGutter: true, lineNums: ['', ''], code: '+++ new comment' },
    ]);
  });
});

describe('passive unified diff preview preserves final hunk whitespace', () => {
  it.each(['\n', '\r\n'])('keeps spaces, tabs and blank context across entry paths (%j)', (eol) => {
    const tails = [
      ['@@ -1 +1 @@', '-old', '+new  \t'],
      ['@@ -1,2 +1,2 @@', '-old', '+new  \t', ' '],
      ['@@ -1,2 +1,2 @@', '-old', '+new', ' \t'],
    ];
    for (const tail of tails) for (const suffix of ['', eol, eol + eol]) {
      const lines = ['--- a/sample.txt', '+++ b/sample.txt', ...tail];
      const patch = lines.join(eol) + suffix;
      const results = [
        parseAllUnifiedDiffs(patch),
        parseJsonToolDiff({ patch }),
        parseJsonToolDiff(JSON.stringify({ patch })),
        extractAllToolDiffs({ output: patch })?.diffs,
        extractAllToolDiffs({ diff: patch })?.diffs,
      ];
      for (const diffs of results) {
        expect(diffs).toHaveLength(1);
        expect(diffs?.[0]?.patch).toBe(lines.join('\n'));
        expect(diffs?.[0]?.lines.at(-1)?.text).toBe(lines.at(-1));
        expect(diffs?.[0]).toMatchObject({ added: 1, removed: 1 });
      }
    }
  });

  it('retains content whitespace in both sections of a multi-file preview', () => {
    const first = ['--- a/one.txt', '+++ b/one.txt', '@@ -1 +1 @@', '-old', '+new  '].join('\n');
    const second = ['--- a/two.txt', '+++ b/two.txt', '@@ -1,2 +1,2 @@', '-old', '+new', ' '].join('\n');
    const result = parseAllUnifiedDiffs(first + '\n' + second + '\n');
    expect(result.map((entry) => entry.patch)).toEqual([first, second]);
    expect(result[1]?.lines.at(-1)).toEqual({ kind: 'ctx', text: ' ', oldLine: 2, newLine: 2 });
  });
});

describe('SEARCH/REPLACE block parsing edge cases', () => {
  it('parses pure deletions (empty REPLACE) and pure insertions (empty SEARCH)', () => {
    const deletionBlock = [
      '<<<<<<< SEARCH',
      'const legacy = true;',
      'const unused = 42;',
      '=======',
      '>>>>>>> REPLACE',
    ].join('\n');
    const delResult = parseSearchReplaceBlocks(deletionBlock, 'Edit: src/cleanup.ts');
    expect(delResult).toHaveLength(1);
    expect(delResult[0]).toMatchObject({
      filePath: 'src/cleanup.ts',
      added: 0,
      removed: 2,
      status: 'modified',
    });
    expect(delResult[0]!.lines.filter((l) => l.kind === 'del').map((l) => l.text)).toEqual([
      '-const legacy = true;',
      '-const unused = 42;',
    ]);

    const insertionBlock = [
      '<<<<<<< SEARCH',
      '=======',
      'export const added = 1;',
      '>>>>>>> REPLACE',
    ].join('\n');
    const addResult = parseSearchReplaceBlocks(insertionBlock, 'Edit: src/insert.ts');
    expect(addResult).toHaveLength(1);
    expect(addResult[0]).toMatchObject({
      filePath: 'src/insert.ts',
      added: 1,
      removed: 0,
      status: 'modified',
    });
    expect(addResult[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.text)).toEqual([
      '+export const added = 1;',
    ]);
  });

  it('skips empty SEARCH+REPLACE blocks and parses multi-block LF/CRLF without marker bleed', () => {
    for (const eol of ['\n', '\r\n']) {
      const multi = [
        '<<<<<<< SEARCH',
        '=======',
        '>>>>>>> REPLACE',
        '<<<<<<< SEARCH',
        'removeMe();',
        '=======',
        '>>>>>>> REPLACE',
        '<<<<<<< SEARCH',
        'const a = 1;',
        '=======',
        'const a = 2;',
        '>>>>>>> REPLACE',
        '<<<<<<< SEARCH',
        '=======',
        'const inserted = true;',
        '>>>>>>> REPLACE',
      ].join(eol);

      const parsed = parseSearchReplaceBlocks(multi, 'search_replace: src/multi.ts');
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({
        filePath: 'src/multi.ts',
        added: 2,
        removed: 2,
      });
      expect(parsed[0]!.patch).not.toContain('<<<<<<< SEARCH');
      expect(parsed[0]!.patch).not.toContain('>>>>>>> REPLACE');
      expect(parsed[0]!.patch).not.toContain('=======');
      expect(parsed[0]!.lines.filter((l) => l.kind === 'del').map((l) => l.text)).toEqual([
        '-removeMe();',
        '-const a = 1;',
      ]);
      expect(parsed[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.text)).toEqual([
        '+const a = 2;',
        '+const inserted = true;',
      ]);
    }
  });

  it('resets state on malformed or unclosed SEARCH blocks so markers never bleed into later blocks', () => {
    const malformed = [
      '=======',
      '>>>>>>> REPLACE',
      '<<<<<<< SEARCH',
      'unclosed without separator',
      '<<<<<<< SEARCH',
      'unclosed after separator',
      '=======',
      'dangling replacement',
      '<<<<<<< SEARCH',
      'const before = 1;',
      '=======',
      'const after = 2;',
      '>>>>>>> REPLACE',
      '<<<<<<< SEARCH',
      'trailing unclosed',
    ].join('\n');

    const parsed = parseSearchReplaceBlocks(malformed, 'Edit: src/recover.ts');
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      filePath: 'src/recover.ts',
      added: 1,
      removed: 1,
    });
    expect(parsed[0]!.patch).not.toContain('unclosed');
    expect(parsed[0]!.patch).not.toContain('dangling');
    expect(parsed[0]!.lines.filter((l) => l.kind === 'del').map((l) => l.text)).toEqual(['-const before = 1;']);
    expect(parsed[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.text)).toEqual(['+const after = 2;']);
  });
});

describe('Claude Code structuredPatch precedence over synthetic edits', () => {
  it('preserves real hunk line numbers and context for Edit and MultiEdit across native and AgentHub shapes', () => {
    const editPayload = {
      file_path: 'src/app.ts',
      old_string: 'const count = 1;',
      new_string: 'const count = 2;',
      structuredPatch: [
        {
          oldStart: 141,
          oldLines: 3,
          newStart: 141,
          newLines: 3,
          lines: [' function render() {', '-const count = 1;', '+const count = 2;', '   return count;'],
        },
      ],
    };

    const multiEditPayload = {
      file_path: 'src/multi.ts',
      edits: [
        { old_string: 'alpha()', new_string: 'alphaV2()' },
        { old_string: 'beta()', new_string: 'betaV2()' },
      ],
      structuredPatch: [
        {
          oldStart: 42,
          oldLines: 2,
          newStart: 42,
          newLines: 2,
          lines: ['-alpha()', '+alphaV2()', ' keepA()'],
        },
        {
          oldStart: 210,
          oldLines: 2,
          newStart: 210,
          newLines: 2,
          lines: [' keepB()', '-beta()', '+betaV2()'],
        },
      ],
    };

    // Native rawInput shape
    const nativeEdit = extractAllToolDiffs({
      kind: 'tool',
      toolName: 'Edit',
      rawInput: editPayload,
    });
    expect(nativeEdit?.diffs).toHaveLength(1);
    expect(nativeEdit?.diffs[0]!.patch).toContain('@@ -141,3 +141,3 @@');
    expect(nativeEdit?.diffs[0]!.lines.find((l) => l.text === '-const count = 1;')).toEqual({
      kind: 'del',
      text: '-const count = 1;',
      oldLine: 142,
    });
    expect(nativeEdit?.diffs[0]!.lines.find((l) => l.text === '+const count = 2;')).toEqual({
      kind: 'add',
      text: '+const count = 2;',
      newLine: 142,
    });

    // AgentHub output/text JSON shape
    const agentHubMulti = extractAllToolDiffs({
      kind: 'tool',
      title: 'MultiEdit: src/multi.ts',
      outputText: JSON.stringify(multiEditPayload),
    });
    expect(agentHubMulti?.diffs).toHaveLength(1);
    expect(agentHubMulti?.diffs[0]!.patch).toContain('@@ -42,2 +42,2 @@');
    expect(agentHubMulti?.diffs[0]!.patch).toContain('@@ -210,2 +210,2 @@');
    expect(agentHubMulti?.diffs[0]!.lines.find((l) => l.text === '-beta()')).toEqual({
      kind: 'del',
      text: '-beta()',
      oldLine: 211,
    });
    expect(agentHubMulti?.diffs[0]!.lines.find((l) => l.text === '+betaV2()')).toEqual({
      kind: 'add',
      text: '+betaV2()',
      newLine: 211,
    });
  });

  it('falls back to edits and old_string/new_string when structuredPatch is missing, empty, or invalid', () => {
    const emptyStructured = parseJsonToolDiff(
      {
        file_path: 'src/fallback-single.ts',
        structuredPatch: [],
        old_string: 'oldVal',
        new_string: 'newVal',
      },
      'Edit: src/fallback-single.ts',
    );
    expect(emptyStructured).toHaveLength(1);
    expect(emptyStructured[0]).toMatchObject({ filePath: 'src/fallback-single.ts', added: 1, removed: 1 });

    const invalidStructured = parseJsonToolDiff(
      {
        file_path: 'src/fallback-multi.ts',
        structuredPatch: [{ invalid: true }],
        edits: [{ old_string: 'a', new_string: 'b' }],
      },
      'MultiEdit: src/fallback-multi.ts',
    );
    expect(invalidStructured).toHaveLength(1);
    expect(invalidStructured[0]).toMatchObject({ filePath: 'src/fallback-multi.ts', added: 1, removed: 1 });

    // Empty hunk lines array with non-zero header counts must fall back to old_string/new_string
    const emptyLinesStructured = parseJsonToolDiff(
      {
        file_path: 'src/fallback-empty-lines.ts',
        structuredPatch: [{ oldStart: 42, oldLines: 1, newStart: 42, newLines: 1, lines: [] }],
        old_string: 'old',
        new_string: 'new',
      },
      'Edit: src/fallback-empty-lines.ts',
    );
    expect(emptyLinesStructured).toHaveLength(1);
    expect(emptyLinesStructured[0]).toMatchObject({
      filePath: 'src/fallback-empty-lines.ts',
      added: 1,
      removed: 1,
    });
    expect(emptyLinesStructured[0]!.lines.filter((l) => l.kind === 'del').map((l) => l.text)).toEqual(['-old']);
    expect(emptyLinesStructured[0]!.lines.filter((l) => l.kind === 'add').map((l) => l.text)).toEqual(['+new']);

    // Truncated hunk whose body line counts do not match declared oldLines/newLines must fall back
    const truncatedStructured = parseJsonToolDiff(
      {
        file_path: 'src/fallback-truncated.ts',
        structuredPatch: [{ oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, lines: ['-old'] }],
        old_string: 'old',
        new_string: 'new',
      },
      'Edit: src/fallback-truncated.ts',
    );
    expect(truncatedStructured).toHaveLength(1);
    expect(truncatedStructured[0]).toMatchObject({
      filePath: 'src/fallback-truncated.ts',
      added: 1,
      removed: 1,
    });

    // Context-only structuredPatch (0+/0-) must fall back to valid edits
    const contextOnlyStructured = parseJsonToolDiff(
      {
        file_path: 'src/fallback-context-only.ts',
        structuredPatch: [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, lines: [' const same = true;'] }],
        edits: [{ old_string: 'before', new_string: 'after' }],
      },
      'MultiEdit: src/fallback-context-only.ts',
    );
    expect(contextOnlyStructured).toHaveLength(1);
    expect(contextOnlyStructured[0]).toMatchObject({
      filePath: 'src/fallback-context-only.ts',
      added: 1,
      removed: 1,
    });
  });
});

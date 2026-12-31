import { describe, expect, it } from 'vitest';
import { buildUnifiedDiffPatch } from '../src/unified-diff.js';

describe('Myers multi-hunk unified diff engine (buildUnifiedDiffPatch)', () => {
  it('produces separate hunks with exact counts for distant multi-hunk edits', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const before = `${lines.join('\n')}\n`;
    const modified = [...lines];
    modified[1] = 'line 2 UPDATED';
    modified[37] = 'line 38 UPDATED';
    const after = `${modified.join('\n')}\n`;

    const res = buildUnifiedDiffPatch('src/demo.ts', before, after, true);
    expect(res.additions).toBe(2);
    expect(res.deletions).toBe(2);
    const hunkHeaders = res.patch.split('\n').filter((l) => l.startsWith('@@ '));
    expect(hunkHeaders.length).toBe(2);
    expect(res.patch).toContain('-line 2');
    expect(res.patch).toContain('+line 2 UPDATED');
    expect(res.patch).toContain('-line 38');
    expect(res.patch).toContain('+line 38 UPDATED');
    // Unchanged middle lines must NOT appear as deleted/added
    expect(res.patch).not.toContain('-line 20');
    expect(res.patch).not.toContain('+line 20');
  });

  it('handles pure file creation and pure file deletion cleanly', () => {
    const created = buildUnifiedDiffPatch('src/new.ts', '', 'export const a = 1;\nexport const b = 2;\n', false);
    expect(created.additions).toBe(2);
    expect(created.deletions).toBe(0);
    expect(created.patch).toContain('--- /dev/null');
    expect(created.patch).toContain('+++ b/src/new.ts');

    const deleted = buildUnifiedDiffPatch('src/old.ts', 'one\ntwo\nthree\n', '', true);
    expect(deleted.additions).toBe(0);
    expect(deleted.deletions).toBe(3);
    expect(deleted.patch).toContain('--- a/src/old.ts');
    expect(deleted.patch).toContain('+++ /dev/null');
  });

  it.each([
    ['a\n', 'a', '-a\n+a\n\\ No newline at end of file'],
    ['a', 'a\n', '-a\n\\ No newline at end of file\n+a'],
    ['a', 'b', '-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file'],
  ])('keeps the final line terminator in a change from %j to %j', (before, after, expected) => {
    const result = buildUnifiedDiffPatch('demo', before, after, true);
    expect(result).toMatchObject({ additions: 1, deletions: 1 });
    expect(result.patch).toBe('--- a/demo\n+++ b/demo\n@@ -1,1 +1,1 @@\n' + expected + '\n');
  });

  it('marks unterminated context and file creation without counting the marker as a line', () => {
    const context = buildUnifiedDiffPatch('demo', 'old\nend', 'new\nend', true);
    expect(context.patch).toContain('@@ -1,2 +1,2 @@\n-old\n+new\n end\n\\ No newline at end of file');
    expect(buildUnifiedDiffPatch('demo', '', 'new', false).patch).toContain('+new\n\\ No newline at end of file');
    expect(buildUnifiedDiffPatch('demo', 'old', '', true).patch).toContain('-old\n\\ No newline at end of file');
  });

  it('handles identical content and CRLF normalization', () => {
    const same = buildUnifiedDiffPatch('a.txt', 'hello\r\nworld\r\n', 'hello\nworld\n', true);
    expect(same.additions).toBe(0);
    expect(same.deletions).toBe(0);
  });

  it('respects maxPatchLines while keeping accurate addition/deletion totals', () => {
    const after = Array.from({ length: 120 }, (_, i) => `added line ${i + 1}`).join('\n');
    const res = buildUnifiedDiffPatch('big.txt', '', after, false, { maxPatchLines: 25 });
    expect(res.additions).toBe(120);
    expect(res.deletions).toBe(0);
    expect(res.patch.endsWith('\n... (diff patch truncated)')).toBe(true);
  });

  it('handles single-line insertion and deletion (d = 1)', () => {
    const base = ['alpha', 'beta', 'gamma', 'delta'].join('\n') + '\n';
    const inserted = ['alpha', 'beta', 'INSERTED', 'gamma', 'delta'].join('\n') + '\n';
    const deleted = ['alpha', 'gamma', 'delta'].join('\n') + '\n';

    const insRes = buildUnifiedDiffPatch('src/one.ts', base, inserted, true);
    expect(insRes.additions).toBe(1);
    expect(insRes.deletions).toBe(0);
    expect(insRes.patch).toBe(
      [
        '--- a/src/one.ts',
        '+++ b/src/one.ts',
        '@@ -1,4 +1,5 @@',
        ' alpha',
        ' beta',
        '+INSERTED',
        ' gamma',
        ' delta',
        '',
      ].join('\n'),
    );

    const delRes = buildUnifiedDiffPatch('src/one.ts', base, deleted, true);
    expect(delRes.additions).toBe(0);
    expect(delRes.deletions).toBe(1);
    expect(delRes.patch).toBe(
      [
        '--- a/src/one.ts',
        '+++ b/src/one.ts',
        '@@ -1,4 +1,3 @@',
        ' alpha',
        '-beta',
        ' gamma',
        ' delta',
        '',
      ].join('\n'),
    );
  });

  it('handles asymmetric pure insertions (k = -d) and pure deletions (k = +d)', () => {
    const compact = ['head', 'mid-1', 'mid-2', 'tail'].join('\n') + '\n';
    const expanded = [
      'head',
      'ins-a',
      'ins-b',
      'ins-c',
      'mid-1',
      'mid-2',
      'ins-d',
      'ins-e',
      'tail',
    ].join('\n') + '\n';

    // Pure insertions across multiple positions: n = 2, m = 7, d = 5, final diagonal k = -d = -5
    const insRes = buildUnifiedDiffPatch('src/asym.ts', compact, expanded, true);
    expect(insRes.additions).toBe(5);
    expect(insRes.deletions).toBe(0);
    expect(insRes.patch).toContain('+ins-a');
    expect(insRes.patch).toContain('+ins-e');
    expect(insRes.patch).toContain(' mid-1');
    expect(insRes.patch).toContain(' mid-2');
    expect(insRes.patch).not.toContain('-mid-1');

    // Pure deletions across multiple positions: n = 7, m = 2, d = 5, final diagonal k = +d = +5
    const delRes = buildUnifiedDiffPatch('src/asym.ts', expanded, compact, true);
    expect(delRes.additions).toBe(0);
    expect(delRes.deletions).toBe(5);
    expect(delRes.patch).toContain('-ins-a');
    expect(delRes.patch).toContain('-ins-e');
    expect(delRes.patch).toContain(' mid-1');
    expect(delRes.patch).toContain(' mid-2');
    expect(delRes.patch).not.toContain('+mid-1');
  });

  it('computes exact multi-hunk Myers diff at d = maxEditDistance and falls back when d > maxEditDistance', () => {
    const base = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`);
    const after = [...base];
    // 3 distant single-line replacements => edit distance D = 6
    after[2] = 'row 3 CHANGED';
    after[14] = 'row 15 CHANGED';
    after[26] = 'row 27 CHANGED';

    const beforeStr = `${base.join('\n')}\n`;
    const afterStr = `${after.join('\n')}\n`;

    // Exact boundary: d === maxEditDistance (6)
    const exact = buildUnifiedDiffPatch('src/boundary.ts', beforeStr, afterStr, true, {
      maxEditDistance: 6,
    });
    expect(exact.additions).toBe(3);
    expect(exact.deletions).toBe(3);
    const exactHunks = exact.patch.split('\n').filter((l) => l.startsWith('@@ '));
    expect(exactHunks.length).toBe(3);
    expect(exact.patch).not.toContain('-row 10');
    expect(exact.patch).not.toContain('+row 10');

    // Exceeds boundary: d = 6 > maxEditDistance (5) => triggers bounded fallback
    const fallback = buildUnifiedDiffPatch('src/boundary.ts', beforeStr, afterStr, true, {
      maxEditDistance: 5,
    });
    const midLen = 25; // rows 3..27 inclusive
    expect(fallback.additions).toBe(midLen);
    expect(fallback.deletions).toBe(midLen);
    const fallbackHunks = fallback.patch.split('\n').filter((l) => l.startsWith('@@ '));
    expect(fallbackHunks.length).toBe(1);
    expect(fallback.patch).toContain('-row 10');
    expect(fallback.patch).toContain('+row 10');
  });
});

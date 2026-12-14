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
    expect(res.patch).toContain('... (diff patch truncated)');
  });
});

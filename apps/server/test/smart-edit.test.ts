import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applySmartEdit } from '../src/code-intel-and-edit.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

describe('smart edits', () => {
  it('shifts fuzzy blocks relative to each match, including cuts through either side of a tab', () => {
    const source = '\tstart\n\t\tbody\n\tend\n    start\n      body\n    end\n';
    const edit = { oldText: ' start\n   body\n end', newText: 'open\n\tinner\n\n end' };
    expect(applySmartEdit(source, 'a.py', [edit])).toMatchObject({ ok: false, error: expect.stringContaining('replaceAll=true') });
    expect(applySmartEdit(source, 'a.py', [{ ...edit, replaceAll: true }])).toEqual({
      ok: true, nextLf: ' open\n\t inner\n\n\tend\n   open\n     inner\n\n    end\n',
    });
    expect(applySmartEdit('\tx\n\t\t y\n', 'a.py', [{ oldText: '     x\n        y', newText: 'z' }]))
      .toEqual({ ok: true, nextLf: 'z\n' });
  });

  it('replaces non-overlapping fuzzy hits left to right without spreading large arrays', () => {
    const gap = 'keep\n'.repeat(160_000);
    const edit = { oldText: 'x\nx\n', newText: 'y\n', replaceAll: true };
    expect(applySmartEdit('x \nx \nx \n', 'a.txt', [{ ...edit, replaceAll: false }]))
      .toMatchObject({ ok: false, error: expect.stringContaining('replaceAll=true') });
    expect(applySmartEdit('x  \nx  \nx  \n' + gap + 'x \nx \n', 'a.txt', [edit]))
      .toEqual({ ok: true, nextLf: 'y\nx  \n' + gap + 'y\n' });
    expect(applySmartEdit('\tx\n\tx\n\tx\n\tx\n', 'a.txt', [edit]))
      .toEqual({ ok: true, nextLf: '\ty\n\ty\n' });
  });

  it('keeps disk intact when a later hunk fails after fuzzy replaceAll', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'osmat-edit-'));
    onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const ws = new NodeWorkspaceOperations(root);
    const source = '\tx\r\n\tx\r\n';
    await writeFile(join(ws.rootDir, 'a.txt'), source);
    const result = await ws.editFile({ path: 'a.txt', edits: [
      { oldText: '    x', newText: '    y', replaceAll: true },
      { oldText: 'missing', newText: 'z' },
    ] });
    expect(result.error).toContain('Atomic edit aborted at hunk #2/2');
    expect(await readFile(join(ws.rootDir, 'a.txt'), 'utf8')).toBe(source);
  });
});

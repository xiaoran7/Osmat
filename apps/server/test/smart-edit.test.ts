import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applySmartEdit, checkPostEditSyntaxAndLines } from '../src/code-intel-and-edit.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

describe('smart edits', () => {
  it('shifts fuzzy blocks relative to each match without mixing tabs and spaces', () => {
    const source = '\tstart\n\t\tbody\n\tend\n    start\n      body\n    end\n';
    const edit = { oldText: ' start\n   body\n end', newText: 'open\n\tinner\n\n end' };
    expect(applySmartEdit(source, 'a.py', [edit])).toMatchObject({ ok: false, error: expect.stringContaining('replaceAll=true') });
    expect(applySmartEdit(source, 'a.py', [{ ...edit, replaceAll: true }])).toEqual({
      ok: true, nextLf: 'open\n\t\tinner\n\n\tend\n   open\n     inner\n\n    end\n',
    });
    expect(applySmartEdit('\tx\n\t\t y\n', 'a.py', [{ oldText: '     x\n        y', newText: 'z' }]))
      .toEqual({ ok: true, nextLf: 'z\n' });
  });

  it('normalizes tab-indented Python, Go, and Makefile blocks edited with spaces', () => {
    const pySource = 'def greet(name):\n\tif not name:\n\t\treturn "hi"\n\treturn f"hi {name}"\n';
    const pyRes = applySmartEdit(pySource, 'greet.py', [{
      oldText: 'def greet(name):\n  if not name:\n    return "hi"\n  return f"hi {name}"',
      newText: 'def greet(name):\n  if not name:\n    return "hello"\n\n  return f"hello {name}"',
    }]);
    expect(pyRes).toEqual({
      ok: true,
      nextLf: 'def greet(name):\n\tif not name:\n\t\treturn "hello"\n\n\treturn f"hello {name}"\n',
    });

    const goSource = 'func add(a, b int) int {\n\treturn a + b\n}\n';
    const goRes = applySmartEdit(goSource, 'calc.go', [{
      oldText: 'func add(a, b int) int {\n  return a + b\n}',
      newText: 'func add(a, b int) int {\n  if a == 0 {\n    return b\n  }\n  return a + b\n}',
    }]);
    expect(goRes).toEqual({
      ok: true,
      nextLf: 'func add(a, b int) int {\n\tif a == 0 {\n\t\treturn b\n\t}\n\treturn a + b\n}\n',
    });

    const mkSource = 'build:\n\tgo build ./...\n';
    const mkRes = applySmartEdit(mkSource, 'Makefile', [{
      oldText: 'build:\n  go build ./...',
      newText: 'build:\n  go build -v ./...\n  go test ./...',
    }]);
    expect(mkRes).toEqual({
      ok: true,
      nextLf: 'build:\n\tgo build -v ./...\n\tgo test ./...\n',
    });

    const dedentRes = applySmartEdit('\tif ok:\n\t\trun()\n', 'a.py', [{
      oldText: '    if ok:\n      run()',
      newText: 'top()\n  mid()\n    if ok:\n     run()\n',
    }]);
    expect(dedentRes).toEqual({
      ok: true,
      nextLf: 'top()\nmid()\n\tif ok:\n\t\trun()\n\n',
    });
  });

  it('normalizes space-indented Python blocks edited with tabs and clamps dedents', () => {
    const pySource = 'def run(flag):\n    if flag:\n        return 1\n    return 0\n';
    const res = applySmartEdit(pySource, 'run.py', [{
      oldText: '\tif flag:\n\t\t\treturn 1\n\treturn 0',
      newText: '\tif flag:\n\t\tval = 2\n\n\t\treturn val\n\treturn 0',
    }]);
    expect(res).toEqual({
      ok: true,
      nextLf: 'def run(flag):\n    if flag:\n      val = 2\n\n      return val\n    return 0\n',
    });

    const dedentRes = applySmartEdit('  if flag:\n    return 1\n', 'run.py', [{
      oldText: '\t\t\tif flag:\n\t\t\t\treturn 1',
      newText: 'reset()\n\t\t\tif flag:\n\t\t\t\treturn 2',
    }]);
    expect(dedentRes).toEqual({
      ok: true,
      nextLf: 'reset()\n  if flag:\n    return 2\n',
    });

    const blankTabSource = "def f(flag):\n    if flag:\n        return 1\n\t\n    return 0\n    print('kept')\n";
    const blankTabRes = applySmartEdit(blankTabSource, 'blank_tab.py', [{
      oldText: '  if flag:\n      return 1\n\n  return 0',
      newText: '  if flag:\n      return 2\n\n  return 0',
    }]);
    expect(blankTabRes).toEqual({
      ok: true,
      nextLf: "def f(flag):\n    if flag:\n        return 2\n\n    return 0\n    print('kept')\n",
    });
  });

  it('checks TS/JS/JSX syntax without false TS6046 warnings and surfaces real syntax errors', () => {
    for (const file of ['src/a.ts', 'src/b.js', 'src/c.mjs', 'src/d.cjs']) {
      const valid = checkPostEditSyntaxAndLines(file, 'export const value = 1 + 2;\n');
      expect(valid.syntaxWarning).toBeUndefined();

      const broken = checkPostEditSyntaxAndLines(file, 'export const value = ;\n');
      expect(broken.syntaxWarning).toBeDefined();
      expect(broken.syntaxWarning).toContain('(line 1, col 22)');
      expect(broken.syntaxWarning).not.toContain('--jsx');
    }

    for (const file of ['src/App.tsx', 'src/App.jsx']) {
      const valid = checkPostEditSyntaxAndLines(file, 'export const App = () => <div>ok</div>;\n');
      expect(valid.syntaxWarning).toBeUndefined();

      const broken = checkPostEditSyntaxAndLines(file, 'export const App = () => <div><span></div>;\n');
      expect(broken.syntaxWarning).toBeDefined();
      expect(broken.syntaxWarning).toContain('(line 1,');
      expect(broken.syntaxWarning).not.toContain('--jsx');
    }
  });

  it('rejects overlapping exact matches unless replaceAll is explicit', () => {
    const edit = { oldText: 'aa', newText: 'z' };
    expect(applySmartEdit('aaa', 'a.txt', [edit]))
      .toMatchObject({ ok: false, error: expect.stringContaining('replaceAll=true') });
    expect(applySmartEdit('aaa', 'a.txt', [{ ...edit, replaceAll: true }]))
      .toEqual({ ok: true, nextLf: 'za' });
  });

  it('leaves disk intact when overlapping lines make a single edit or a later hunk ambiguous', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'osmat-edit-'));
    onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const ws = new NodeWorkspaceOperations(root);
    const path = 'a.txt';
    const source = 'x\nx\nx\n';
    await writeFile(join(root, path), source);
    const single = await ws.editFile({ path, oldText: 'x\nx\n', newText: 'y\n' });
    expect(single).toMatchObject({ ok: false, error: expect.stringContaining('replaceAll=true') });
    expect(await readFile(join(root, path), 'utf8')).toBe(source);

    const batch = await ws.editFile({ path, edits: [
      { oldText: 'x', newText: 'y', replaceAll: true },
      { oldText: 'y\ny\n', newText: 'z\n' },
    ] });
    expect(batch).toMatchObject({ ok: false, error: expect.stringContaining('Atomic edit aborted at hunk #2/2') });
    expect(await readFile(join(root, path), 'utf8')).toBe(source);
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

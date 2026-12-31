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

  it('validates UTF-8 BOM JSON without false syntaxWarning and still reports real JSON errors', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'osmat-bom-json-'));
    onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const ws = new NodeWorkspaceOperations(root);
    const bomPrefix = Buffer.from([0xef, 0xbb, 0xbf]);

    const validJson = '\uFEFF{\r\n  "name": "osmat",\r\n  "port": 3100\r\n}\r\n';
    await writeFile(join(ws.rootDir, 'config.json'), validJson, 'utf8');

    const editRes = await ws.editFile({
      path: 'config.json',
      oldText: '  "port": 3100',
      newText: '  "port": 3200',
    });
    expect(editRes.ok).toBe(true);
    expect(editRes.syntaxWarning).toBeUndefined();
    expect(editRes.lineEndingPreserved).toBe('CRLF');

    const diskBytes = await readFile(join(ws.rootDir, 'config.json'));
    expect(diskBytes.subarray(0, 3).equals(bomPrefix)).toBe(true);
    expect(diskBytes.toString('utf8')).toBe('\uFEFF{\r\n  "name": "osmat",\r\n  "port": 3200\r\n}\r\n');

    expect(checkPostEditSyntaxAndLines('config.json', '\uFEFF{"ok": true}\n').syntaxWarning).toBeUndefined();

    const invalidBom = checkPostEditSyntaxAndLines('broken.json', '\uFEFF{"ok": true,}\n');
    expect(invalidBom.syntaxWarning).toBeDefined();
    expect(invalidBom.syntaxWarning).toContain('JSON syntax error in "broken.json"');
    expect(invalidBom.syntaxWarning).not.toContain('\uFEFF');

    const invalidEdit = await ws.editFile({
      path: 'config.json',
      oldText: '  "port": 3200',
      newText: '  "port": 3200,',
    });
    expect(invalidEdit.ok).toBe(true);
    expect(invalidEdit.syntaxWarning).toBeDefined();
    expect(invalidEdit.syntaxWarning).not.toContain('\uFEFF');
  });

  it('preserves UTF-8 BOM on Tier-3 indent-fuzzy line-1 edits for .ts and .json and keeps non-BOM files unchanged', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'osmat-bom-tier3-'));
    onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const ws = new NodeWorkspaceOperations(root);
    const bomPrefix = Buffer.from([0xef, 0xbb, 0xbf]);

    // Tier-3 line-1 edit on UTF-8 BOM .ts file (omitting BOM in oldText/newText, keeping interior \uFEFF)
    const tsSource = '\uFEFF  export const ver = 1;\n  export const marker = "\uFEFF";\n';
    await writeFile(join(ws.rootDir, 'mod.ts'), tsSource, 'utf8');
    const tsRes = await ws.editFile({
      path: 'mod.ts',
      oldText: '    export const ver = 1;',
      newText: '    export const ver = 2;',
    });
    expect(tsRes.ok).toBe(true);
    expect(tsRes.syntaxWarning).toBeUndefined();
    const tsBytes = await readFile(join(ws.rootDir, 'mod.ts'));
    expect(tsBytes.subarray(0, 3).equals(bomPrefix)).toBe(true);
    expect(tsBytes.toString('utf8')).toBe('\uFEFF  export const ver = 2;\n  export const marker = "\uFEFF";\n');

    // Tier-3 line-1 edit on UTF-8 BOM .json file (also works when caller includes BOM in hunk)
    const jsonSource = '\uFEFF{\r\n  "enabled": false\r\n}\r\n';
    await writeFile(join(ws.rootDir, 'settings.json'), jsonSource, 'utf8');
    const jsonRes = await ws.editFile({
      path: 'settings.json',
      oldText: '  {\n    "enabled": false\n  }',
      newText: '  {\n    "enabled": true\n  }',
    });
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.syntaxWarning).toBeUndefined();
    expect(jsonRes.lineEndingPreserved).toBe('CRLF');
    const jsonBytes = await readFile(join(ws.rootDir, 'settings.json'));
    expect(jsonBytes.subarray(0, 3).equals(bomPrefix)).toBe(true);
    expect(jsonBytes.toString('utf8')).toBe('\uFEFF{\r\n  "enabled": true\r\n}\r\n');

    const withExplicitBom = applySmartEdit('\uFEFFconst a = 1;\n', 'a.ts', [
      { oldText: '\uFEFFconst a = 1;', newText: '\uFEFFconst a = 2;' },
    ]);
    expect(withExplicitBom).toEqual({ ok: true, nextLf: '\uFEFFconst a = 2;\n' });

    // Non-BOM files remain unchanged (no BOM added)
    await writeFile(join(ws.rootDir, 'plain.json'), '{\n  "v": 1\n}\n', 'utf8');
    const plainRes = await ws.editFile({
      path: 'plain.json',
      oldText: '  {\n    "v": 1\n  }',
      newText: '  {\n    "v": 2\n  }',
    });
    expect(plainRes.ok).toBe(true);
    expect(plainRes.syntaxWarning).toBeUndefined();
    const plainBytes = await readFile(join(ws.rootDir, 'plain.json'));
    expect(plainBytes.subarray(0, 3).equals(bomPrefix)).toBe(false);
    expect(plainBytes.toString('utf8')).toBe('{\n  "v": 2\n}\n');
  });
});

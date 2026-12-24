/**
 * Regression tests for NodeWorkspaceOperations guards, empty anchor-range deletion, and shell cache invalidation.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeLineHash2 } from '@osmat/harness';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];

function createWorkspace(): { root: string; ws: NodeWorkspaceOperations } {
  const root = mkdtempSync(join(tmpdir(), 'osmat-ws-guards-'));
  tempDirs.push(root);
  return { root, ws: new NodeWorkspaceOperations(root) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('NodeWorkspaceOperations guards, range deletion, and shell cache', () => {
  it('skips binary checkpoint reads without U+FFFD corruption while preserving existence signal', async () => {
    const { root, ws } = createWorkspace();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xfe]);
    const binBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x41, 0x42, 0x43]);
    writeFileSync(join(root, 'logo.png'), pngBytes);
    writeFileSync(join(root, 'blob.bin'), binBytes);
    writeFileSync(join(root, 'notes.txt'), 'hello\nworld\n', 'utf8');

    const pngCp = await ws.readFile({ path: 'logo.png', forCheckpoint: true });
    expect(pngCp.ok).toBe(true);
    expect(pngCp.truncated).toBe(true);
    expect(pngCp.content).toBe('');
    expect(pngCp.totalLines).toBe(0);
    expect(pngCp.returnedLines).toBe(0);

    const binCp = await ws.readFile({ path: 'blob.bin', forCheckpoint: true });
    expect(binCp.ok).toBe(true);
    expect(binCp.truncated).toBe(true);
    expect(binCp.content).toBe('');

    const textCp = await ws.readFile({ path: 'notes.txt', forCheckpoint: true });
    expect(textCp.ok).toBe(true);
    expect(textCp.truncated).toBe(false);
    expect(textCp.content).toBe('hello\nworld\n');
    expect(textCp.totalLines).toBe(3);

    // Normal readFile still rejects binary files.
    const pngNormal = await ws.readFile({ path: 'logo.png' });
    expect(pngNormal.ok).toBe(false);
    expect(pngNormal.error).toMatch(/binary/i);
  });

  it('rejects binary, non-regular, and over-16-MiB files in editFile without modifying disk bytes', async () => {
    const { root, ws } = createWorkspace();

    const binPath = join(root, 'asset.bin');
    const binOriginal = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x66, 0x6f, 0x6f, 0xff]);
    writeFileSync(binPath, binOriginal);
    const binEdit = await ws.editFile({ path: 'asset.bin', oldText: 'foo', newText: 'bar' });
    expect(binEdit.ok).toBe(false);
    expect(binEdit.error).toMatch(/binary/i);
    expect(readFileSync(binPath).equals(binOriginal)).toBe(true);

    mkdirSync(join(root, 'subdir'));
    const dirEdit = await ws.editFile({ path: 'subdir', oldText: 'a', newText: 'b' });
    expect(dirEdit.ok).toBe(false);
    expect(dirEdit.error).toMatch(/not a regular file/i);

    const bigPath = join(root, 'oversized.txt');
    const seventeenMiB = Buffer.alloc(17 * 1024 * 1024, 0x61); // 'a' * 17 MiB
    writeFileSync(bigPath, seventeenMiB);
    const bigEdit = await ws.editFile({ path: 'oversized.txt', oldText: 'aaaa', newText: 'bbbb' });
    expect(bigEdit.ok).toBe(false);
    expect(bigEdit.error).toMatch(/16 MiB/i);
    expect(readFileSync(bigPath).length).toBe(seventeenMiB.length);
  });

  it('deletes anchor ranges cleanly when newText is empty without inserting stray blank lines', async () => {
    const { root, ws } = createWorkspace();
    const anchor = (lineNum: number, text: string) => `${lineNum}#${computeLineHash2(text)}`;

    // Middle range deletion (lines 2..3 of 4)
    writeFileSync(join(root, 'middle.txt'), 'line1\nline2\nline3\nline4', 'utf8');
    const midRes = await ws.editFile({
      path: 'middle.txt',
      startAnchor: anchor(2, 'line2'),
      endAnchor: anchor(3, 'line3'),
      newText: '',
    });
    expect(midRes.ok).toBe(true);
    expect(readFileSync(join(root, 'middle.txt'), 'utf8')).toBe('line1\nline4');

    // Leading range deletion (lines 1..2 of 4)
    writeFileSync(join(root, 'leading.txt'), 'line1\nline2\nline3\nline4', 'utf8');
    const leadRes = await ws.editFile({
      path: 'leading.txt',
      startAnchor: anchor(1, 'line1'),
      endAnchor: anchor(2, 'line2'),
      newText: '',
    });
    expect(leadRes.ok).toBe(true);
    expect(readFileSync(join(root, 'leading.txt'), 'utf8')).toBe('line3\nline4');

    // Full file range deletion (lines 1..3 of 3)
    writeFileSync(join(root, 'full.txt'), 'alpha\nbeta\ngamma', 'utf8');
    const fullRes = await ws.editFile({
      path: 'full.txt',
      startAnchor: anchor(1, 'alpha'),
      endAnchor: anchor(3, 'gamma'),
      newText: '',
    });
    expect(fullRes.ok).toBe(true);
    expect(readFileSync(join(root, 'full.txt'), 'utf8')).toBe('');

    // Non-empty range replacement still works as expected
    writeFileSync(join(root, 'replace.txt'), 'a\nb\nc\nd', 'utf8');
    const repRes = await ws.editFile({
      path: 'replace.txt',
      startAnchor: anchor(2, 'b'),
      endAnchor: anchor(3, 'c'),
      newText: 'B\nC',
    });
    expect(repRes.ok).toBe(true);
    expect(readFileSync(join(root, 'replace.txt'), 'utf8')).toBe('a\nB\nC\nd');
  });

  it('invalidates filePathsCache immediately after execShell completes on success, non-zero exit, and timeout', async () => {
    const { root, ws } = createWorkspace();
    writeFileSync(join(root, 'initial.txt'), 'init\n', 'utf8');

    // Prime the 2-second filePathsCache
    expect(await ws.listFilePaths()).toEqual(['initial.txt']);

    // 1. Successful shell command creates a file
    const createCmd = process.platform === 'win32'
      ? "Set-Content -Path 'created.txt' -Value 'ok'"
      : "printf 'ok' > created.txt";
    const createRes = await ws.execShell({ command: createCmd });
    expect(createRes.ok).toBe(true);
    expect(await ws.listFilePaths()).toEqual(['created.txt', 'initial.txt']);

    // 2. Non-zero exit after modifying filesystem still invalidates cache
    const failAfterDeleteCmd = process.platform === 'win32'
      ? "Remove-Item -Force 'created.txt'; exit 1"
      : 'rm -f created.txt && exit 1';
    const failRes = await ws.execShell({ command: failAfterDeleteCmd });
    expect(failRes.ok).toBe(false);
    expect(await ws.listFilePaths()).toEqual(['initial.txt']);

    // 3. Timed-out command that wrote a file before timing out still invalidates cache
    const timeoutCmd = process.platform === 'win32'
      ? "Set-Content -Path 'before-timeout.txt' -Value 'x'; Start-Sleep -Seconds 5"
      : "printf 'x' > before-timeout.txt && sleep 5";
    const timeoutRes = await ws.execShell({ command: timeoutCmd, timeoutMs: 120 });
    expect(timeoutRes.timedOut).toBe(true);
    expect(await ws.listFilePaths()).toEqual(['before-timeout.txt', 'initial.txt']);
  });
});

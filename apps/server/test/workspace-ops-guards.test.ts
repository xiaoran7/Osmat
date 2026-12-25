/**
 * Regression tests for NodeWorkspaceOperations guards, empty anchor-range deletion, and shell cache invalidation.
 * Author: Tanner
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeLineHash2 } from '@osmat/harness';
import { createProtectedDataDirContext, hasForbiddenSegment, resolveJailedWorkspacePath } from '../src/workspace-jail.js';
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
    const timeoutCmd = `node -e "require('node:fs').writeFileSync('before-timeout.txt','x');setTimeout(()=>{},10000)"`;
    const timeoutMs = process.platform === 'win32' ? 1800 : 400;
    const timeoutRes = await ws.execShell({ command: timeoutCmd, timeoutMs });
    expect(timeoutRes.timedOut).toBe(true);
    expect(await ws.listFilePaths()).toEqual(['before-timeout.txt', 'initial.txt']);
  }, 15_000);

  it('blocks all 7 cloud and agent credential paths via canonical workspace-path-guard', async () => {
    const { root, ws } = createWorkspace();
    const ctx = createProtectedDataDirContext();
    const forbiddenPaths = [
      '.aws/credentials',
      '.kube/config',
      '.gnupg/secring.gpg',
      '.docker/config.json',
      '.azure/accessTokens.json',
      '.agenthub/token',
      '.config/gcloud/credentials.db',
    ];

    for (const relPath of forbiddenPaths) {
      expect(hasForbiddenSegment(relPath)).toBe(true);
      expect(() => resolveJailedWorkspacePath(ws.rootDir, relPath, ctx)).toThrow(/WorkspaceBoundaryError.*forbidden/i);

      const readRes = await ws.readFile({ path: relPath });
      expect(readRes.ok).toBe(false);
      expect(readRes.error).toMatch(/WorkspaceBoundaryError.*forbidden/i);
      expect(readRes.error).not.toContain(root);
      expect(readRes.error).not.toContain(ws.rootDir);

      const writeRes = await ws.writeFile({ path: relPath, content: 'redacted-fixture\n' });
      expect(writeRes.ok).toBe(false);
      expect(writeRes.error).toMatch(/WorkspaceBoundaryError.*forbidden/i);
    }
  });

  it('sanitizes ELOOP and ENOTDIR errors without leaking host paths while keeping broken symlink rejection', async () => {
    const { root, ws } = createWorkspace();
    const ctx = createProtectedDataDirContext();

    writeFileSync(join(root, 'plain.txt'), 'content\n', 'utf8');
    let enotdirMsg = '';
    try {
      resolveJailedWorkspacePath(ws.rootDir, 'plain.txt/nested', ctx);
    } catch (err) {
      enotdirMsg = err instanceof Error ? err.message : String(err);
    }
    expect(enotdirMsg).toMatch(/^WorkspaceBoundaryError:.*non-directory/i);
    expect(enotdirMsg).toContain('plain.txt/nested');
    expect(enotdirMsg).not.toContain(root);
    expect(enotdirMsg).not.toContain(ws.rootDir);

    if (process.platform !== 'win32') {
      symlinkSync('cycle-b', join(root, 'cycle-a'));
      symlinkSync('cycle-a', join(root, 'cycle-b'));
      let eloopMsg = '';
      try {
        resolveJailedWorkspacePath(ws.rootDir, 'cycle-a/sub', ctx);
      } catch (err) {
        eloopMsg = err instanceof Error ? err.message : String(err);
      }
      expect(eloopMsg).toMatch(/^WorkspaceBoundaryError:.*ELOOP/i);
      expect(eloopMsg).toContain('cycle-a/sub');
      expect(eloopMsg).not.toContain(root);
      expect(eloopMsg).not.toContain(ws.rootDir);

      symlinkSync('does-not-exist', join(root, 'dangling-link'));
      expect(() => resolveJailedWorkspacePath(ws.rootDir, 'dangling-link', ctx)).toThrow(
        'WorkspaceBoundaryError: broken symlink "dangling-link" rejected.',
      );
    }
  });

  it('preserves POSIX 0o755 file mode across writeFile and editFile while leaving new files at default mode', async () => {
    if (process.platform === 'win32') return;
    const { root, ws } = createWorkspace();
    const scriptPath = join(root, 'deploy.sh');
    writeFileSync(scriptPath, '#!/bin/sh\necho v1\n', 'utf8');
    chmodSync(scriptPath, 0o755);

    const writeRes = await ws.writeFile({ path: 'deploy.sh', content: '#!/bin/sh\necho v2\n' });
    expect(writeRes.ok).toBe(true);
    expect(statSync(scriptPath).mode & 0o777).toBe(0o755);

    const editRes = await ws.editFile({ path: 'deploy.sh', oldText: 'echo v2', newText: 'echo v3' });
    expect(editRes.ok).toBe(true);
    expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
    expect(readFileSync(scriptPath, 'utf8')).toBe('#!/bin/sh\necho v3\n');

    const createRes = await ws.writeFile({ path: 'fresh.txt', content: 'hello\n' });
    expect(createRes.ok).toBe(true);
    expect(statSync(join(root, 'fresh.txt')).mode & 0o111).toBe(0);
  });
});

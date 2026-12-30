/**
 * Osmat — Strict UTF-8 Binary Detection & Truncated Prefix Boundary Tests.
 * Covers `decodeUtf8Prefix`, `isBinaryBuffer`, `readBoundedTextFile`,
 * `NodeWorkspaceOperations`, `WorkspaceBrowser.readWorkspaceFilePreview`,
 * `collectWorkspaceGitDiff`, and `resolvePromptMentions`.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolvePromptMentions } from '../src/prompt-mention-resolver.js';
import { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';
import { decodeUtf8Prefix } from '../src/workspace-fs-helpers.js';
import { collectWorkspaceGitDiff } from '../src/workspace-git-diff.js';
import { BINARY_CHECK_BYTES, isBinaryBuffer, readBoundedTextFile } from '../src/workspace-jail.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'osmat-utf8-bin-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: dir, windowsHide: true });
}

// NUL-free invalid UTF-8 payload (e.g. compressed/raw binary bytes without 0x00).
const NUL_FREE_BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0xc0, 0xaf, 0x80, 0x91]);

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('decodeUtf8Prefix', () => {
  it('trims 1, 2, or 3 incomplete trailing UTF-8 bytes when truncated=true and rejects them when truncated=false', () => {
    const twoByte = Buffer.from('aé', 'utf8'); // 61 c3 a9
    const threeByte = Buffer.from('你好', 'utf8'); // e4 bd a0 e5 a5 bd
    const fourByte = Buffer.from('x😀', 'utf8'); // 78 f0 9f 98 80

    // 1 incomplete byte at end (2-byte lead, 3-byte lead, 4-byte lead)
    expect(decodeUtf8Prefix(twoByte.subarray(0, 2), true)).toBe('a');
    expect(decodeUtf8Prefix(twoByte.subarray(0, 2), false)).toBeNull();

    expect(decodeUtf8Prefix(threeByte.subarray(0, 4), true)).toBe('你');
    expect(decodeUtf8Prefix(threeByte.subarray(0, 4), false)).toBeNull();

    expect(decodeUtf8Prefix(fourByte.subarray(0, 2), true)).toBe('x');
    expect(decodeUtf8Prefix(fourByte.subarray(0, 2), false)).toBeNull();

    // 2 incomplete bytes at end (3-byte char, 4-byte char)
    expect(decodeUtf8Prefix(threeByte.subarray(0, 5), true)).toBe('你');
    expect(decodeUtf8Prefix(threeByte.subarray(0, 5), false)).toBeNull();

    expect(decodeUtf8Prefix(fourByte.subarray(0, 3), true)).toBe('x');
    expect(decodeUtf8Prefix(fourByte.subarray(0, 3), false)).toBeNull();

    // 3 incomplete bytes at end (4-byte char)
    expect(decodeUtf8Prefix(fourByte.subarray(0, 4), true)).toBe('x');
    expect(decodeUtf8Prefix(fourByte.subarray(0, 4), false)).toBeNull();

    // Complete sequences decode identically regardless of truncated flag
    expect(decodeUtf8Prefix(fourByte, true)).toBe('x😀');
    expect(decodeUtf8Prefix(fourByte, false)).toBe('x😀');
  });

  it('rejects NUL bytes, NUL-free invalid UTF-8, overlongs, surrogates, and stray continuations even when truncated=true', () => {
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0x00, 0x62]), false)).toBeNull();
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0x00, 0x62]), true)).toBeNull();
    expect(decodeUtf8Prefix(NUL_FREE_BINARY, false)).toBeNull();
    expect(decodeUtf8Prefix(NUL_FREE_BINARY, true)).toBeNull();
    // Invalid trailing byte 0xFF must not be silently trimmed
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0x62, 0xff]), true)).toBeNull();
    // Stray continuation byte after ASCII must not be silently trimmed
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0x80]), true)).toBeNull();
    // Overlong lead 0xC0 and UTF-16 surrogate prefix 0xED 0xA0 must be rejected even when truncated
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0xc0]), true)).toBeNull();
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0xed, 0xa0]), true)).toBeNull();
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0xe0, 0x80]), true)).toBeNull();
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0xf0, 0x80]), true)).toBeNull();
    expect(decodeUtf8Prefix(Buffer.from([0x61, 0xf4, 0x90]), true)).toBeNull();
  });

  it('preserves valid empty, ASCII, CJK, emoji, and UTF-8 BOM buffers', () => {
    expect(decodeUtf8Prefix(Buffer.alloc(0), false)).toBe('');
    expect(decodeUtf8Prefix(Buffer.alloc(0), true)).toBe('');
    const bomText = '\uFEFF你好, Osmat 🚀';
    expect(decodeUtf8Prefix(Buffer.from(bomText, 'utf8'), false)).toBe(bomText);
  });
});

describe('isBinaryBuffer & readBoundedTextFile', () => {
  it('rejects NUL-free invalid UTF-8 and accepts valid multi-byte UTF-8 split across BINARY_CHECK_BYTES', async () => {
    expect(isBinaryBuffer(NUL_FREE_BINARY)).toBe(true);

    // Put a 3-byte CJK char straddling the 8192-byte sniff boundary (8191 ASCII bytes + '中' + more text)
    const straddlingBuf = Buffer.concat([
      Buffer.alloc(BINARY_CHECK_BYTES - 1, 0x61),
      Buffer.from('中文内容继续\n', 'utf8'),
    ]);
    expect(isBinaryBuffer(straddlingBuf)).toBe(false);

    // Invalid UTF-8 after BINARY_CHECK_BYTES is still caught by full-buffer readBoundedTextFile
    const dir = makeTempDir();
    const lateInvalidPath = join(dir, 'late-invalid.dat');
    writeFileSync(
      lateInvalidPath,
      Buffer.concat([Buffer.alloc(BINARY_CHECK_BYTES + 16, 0x61), Buffer.from([0xff, 0xfe])]),
    );
    const bounded = await readBoundedTextFile(lateInvalidPath, 'late-invalid.dat', 'edit');
    expect(bounded.ok).toBe(false);
    if (!bounded.ok) {
      expect(bounded.error).toMatch(/invalid UTF-8/i);
    }
  });
});

describe('NodeWorkspaceOperations strict UTF-8 binary guards', () => {
  it('rejects NUL-free binary files in readFile, writeFile, editFile, and skips checkpoint in deleteFile', async () => {
    const dir = makeTempDir();
    const ops = new NodeWorkspaceOperations(dir);
    const binPath = join(dir, 'blob.dat');
    writeFileSync(binPath, NUL_FREE_BINARY);

    const readNormal = await ops.readFile({ path: 'blob.dat' });
    expect(readNormal.ok).toBe(false);
    expect(readNormal.error).toMatch(/NUL bytes or invalid UTF-8/i);

    const readCp = await ops.readFile({ path: 'blob.dat', forCheckpoint: true });
    expect(readCp.ok).toBe(true);
    expect(readCp.truncated).toBe(true);
    expect(readCp.content).toBe('');

    const writeRes = await ops.writeFile({ path: 'blob.dat', content: 'overwrite attempt' });
    expect(writeRes.ok).toBe(false);
    expect(writeRes.error).toMatch(/NUL bytes or invalid UTF-8/i);
    expect(readFileSync(binPath).equals(NUL_FREE_BINARY)).toBe(true);

    const editRes = await ops.editFile({ path: 'blob.dat', oldText: 'PNG', newText: 'TXT' });
    expect(editRes.ok).toBe(false);
    expect(editRes.error).toMatch(/NUL bytes or invalid UTF-8/i);
    expect(readFileSync(binPath).equals(NUL_FREE_BINARY)).toBe(true);

    const delRes = await ops.deleteFile('blob.dat');
    expect(delRes.ok).toBe(true);
    expect(delRes.checkpointSkipped).toBe(true);
    expect(delRes.checkpointSkippedReason).toBe('binary_file_checkpoint_skipped');
    expect(delRes.beforeContent).toBe('');
  });
});

describe('RegisteredWorkspaceBrowser.readWorkspaceFilePreview strict UTF-8 & boundary trimming', () => {
  it('returns HTTP 415 binary_file for NUL-free invalid UTF-8 and trims split multi-byte chars at MAX_PREVIEW_BYTES', async () => {
    const dir = makeTempDir();
    const browser = new RegisteredWorkspaceBrowser({ defaultWorkspaceRoot: dir });

    writeFileSync(join(dir, 'raw.bin'), NUL_FREE_BINARY);
    const binPreview = await browser.readWorkspaceFilePreview(dir, 'raw.bin');
    expect(binPreview.ok).toBe(false);
    expect(binPreview.status).toBe(415);
    expect(binPreview.error).toBe('binary_file');

    // MAX_PREVIEW_BYTES is 64 KiB (65536). Repeat 3-byte '汉' (21846 * 3 = 65538 bytes),
    // so byte 65536 splits the 21846th character after 1 byte (65536 % 3 === 1).
    // Note: 21845 chars < MAX_PREVIEW_CHARS (24000), so truncation happens strictly at the byte cap.
    writeFileSync(join(dir, 'cjk-large.txt'), '汉'.repeat(21_850), 'utf8');
    const cjkPreview = await browser.readWorkspaceFilePreview(dir, 'cjk-large.txt');
    expect(cjkPreview.ok).toBe(true);
    expect(cjkPreview.status).toBe(200);
    expect(cjkPreview.truncated).toBe(true);
    expect(cjkPreview.content).not.toContain('\uFFFD');
    expect(cjkPreview.content.endsWith('\n… (已截断)')).toBe(true);
  });
});

describe('collectWorkspaceGitDiff strict UTF-8 & boundary trimming', () => {
  it('emits binary patches for NUL-free invalid UTF-8 untracked/recreated files and avoids U+FFFD at MAX_UNTRACKED_BYTES', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'recreated.dat'), 'old text\n', 'utf8');
    writeFileSync(join(dir, 'recreated-cjk.txt'), 'init\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    // Stage deletion (D) and recreate in working tree (??) -> triggers readRecreatedFileDiff
    execFileSync('git', ['rm', '--cached', 'recreated.dat', 'recreated-cjk.txt'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'recreated.dat'), NUL_FREE_BINARY);
    // MAX_UNTRACKED_BYTES is 48 KiB (49152). Put 1 ASCII byte + 3-byte '中' chars so 49152 splits a char.
    const splitCjk = `a${'中'.repeat(17_000)}\n`;
    writeFileSync(join(dir, 'recreated-cjk.txt'), splitCjk, 'utf8');

    // Untracked NUL-free binary and untracked large multi-byte UTF-8
    writeFileSync(join(dir, 'untracked.dat'), NUL_FREE_BINARY);
    writeFileSync(join(dir, 'untracked-cjk.txt'), splitCjk, 'utf8');

    const diff = await collectWorkspaceGitDiff(dir);
    expect(diff.ok).toBe(true);

    const untrackedBin = diff.files.find((f) => f.filePath === 'untracked.dat');
    expect(untrackedBin?.patch).toContain('(binary file)');

    const recreatedBin = diff.files.find((f) => f.filePath === 'recreated.dat');
    expect(recreatedBin?.patch).toContain('(binary file)');

    const untrackedCjk = diff.files.find((f) => f.filePath === 'untracked-cjk.txt');
    expect(untrackedCjk?.truncated).toBe(true);
    expect(untrackedCjk?.patch).not.toContain('\uFFFD');

    const recreatedCjk = diff.files.find((f) => f.filePath === 'recreated-cjk.txt');
    expect(recreatedCjk?.truncated).toBe(true);
    expect(recreatedCjk?.patch).not.toContain('\uFFFD');
  });
});

describe('resolvePromptMentions strict UTF-8 & boundary trimming', () => {
  it('skips NUL-free binary files and trims split multi-byte UTF-8 at mention maxBytes without U+FFFD', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'asset.dat'), NUL_FREE_BINARY);
    // maxCharsPerMention = 100_000 -> maxBytes = 256 KiB (262144). 87382 * '中' = 262146 bytes,
    // so byte 262144 splits the 87382nd char after 1 byte while total chars (87381) stay under 100_000.
    writeFileSync(join(dir, 'notes.txt'), '中'.repeat(87_382), 'utf8');

    const binRes = await resolvePromptMentions({
      prompt: 'Inspect @file:asset.dat',
      workspaceRoot: dir,
      hasWorkspace: true,
    });
    expect(binRes.mentions).toHaveLength(1);
    expect(binRes.mentions[0]?.ok).toBe(false);
    expect(binRes.mentions[0]?.error).toContain('Binary file skipped');

    const cjkRes = await resolvePromptMentions({
      prompt: 'Inspect @file:notes.txt',
      workspaceRoot: dir,
      hasWorkspace: true,
      maxCharsPerMention: 100_000,
      maxTotalChars: 100_000,
    });
    expect(cjkRes.mentions).toHaveLength(1);
    expect(cjkRes.mentions[0]?.ok).toBe(true);
    expect(cjkRes.mentions[0]?.truncated).toBe(true);
    expect(cjkRes.mentions[0]?.content).not.toContain('\uFFFD');
    expect(cjkRes.mentions[0]?.content?.endsWith('中\n...[truncated: file byte limit reached]')).toBe(true);
  });
});

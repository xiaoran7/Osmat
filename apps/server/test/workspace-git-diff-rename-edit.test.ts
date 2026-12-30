import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectWorkspaceGitDiff } from '../src/workspace-git-diff.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-git-diff-rm-'));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: dir, windowsHide: true });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup race */
    }
  }
});

describe('collectWorkspaceGitDiff split RM renames and sensitive rename filters', () => {
  it('merges root CJK and spaced low-similarity RM renames into a single renamed entry without phantom modified duplicates', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    const oldName = '旧 文档 草案.md';
    const newName = '新 方案 终稿.md';
    writeFileSync(join(dir, oldName), '旧内容第一行\n旧内容第二行\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', oldName, newName], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, newName), 'completely rewritten alpha\nbeta\ngamma\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({
      filePath: newName,
      oldPath: oldName,
      status: 'renamed',
      added: 3,
      removed: 2,
    });
    expect(res.files[0]!.patch).toContain('-旧内容第一行');
    expect(res.files[0]!.patch).toContain('+completely rewritten alpha');
    expect(res.totalAdded).toBe(3);
    expect(res.totalRemoved).toBe(2);
  });

  it('merges subdirectory low-similarity RM renames with workspace-relative paths and accurate counts', async () => {
    const dir = makeTempDir();
    const subDir = join(dir, 'packages', 'sub-ws');
    mkdirSync(subDir, { recursive: true });
    initGitRepo(dir);

    writeFileSync(join(subDir, 'before.txt'), 'alpha-1\nalpha-2\nalpha-3\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', 'packages/sub-ws/before.txt', 'packages/sub-ws/after.txt'], { cwd: dir, windowsHide: true });
    writeFileSync(join(subDir, 'after.txt'), 'omega-1\nomega-2\n', 'utf8');

    const res = await collectWorkspaceGitDiff(subDir);
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({
      filePath: 'after.txt',
      oldPath: 'before.txt',
      status: 'renamed',
      added: 2,
      removed: 3,
    });
    expect(res.files[0]!.patch).toContain('-alpha-1');
    expect(res.files[0]!.patch).toContain('+omega-1');
    expect(res.totalAdded).toBe(2);
    expect(res.totalRemoved).toBe(3);
  });

  it('emits a single clean binary rename patch for low-similarity binary RM renames', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'old-asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]));
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', 'old-asset.bin', 'new-asset.bin'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'new-asset.bin'), Buffer.from([0x00, 0xfe, 0xed, 0xfa, 0xce, 0xca, 0xfe, 0xba, 0xbe]));

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({
      filePath: 'new-asset.bin',
      oldPath: 'old-asset.bin',
      status: 'renamed',
      added: 0,
      removed: 0,
    });
    expect(res.files[0]!.patch).toBe('--- a/old-asset.bin\n+++ b/new-asset.bin\n@@ -0,0 +0,0 @@\n(binary file)');
    expect(res.files[0]!.patch.match(/\(binary file\)/g)).toHaveLength(1);
  });

  it('keeps recreated untracked oldPath separate from RM renamed entry without merging or hiding it', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'old.txt'), 'original-1\noriginal-2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', 'old.txt', 'new.txt'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'new.txt'), 'brand-new-1\nbrand-new-2\nbrand-new-3\n', 'utf8');
    writeFileSync(join(dir, 'old.txt'), 'recreated-untracked-line\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(2);

    const renamed = res.files.find((f) => f.filePath === 'new.txt');
    const untracked = res.files.find((f) => f.filePath === 'old.txt');
    expect(renamed).toMatchObject({
      filePath: 'new.txt',
      oldPath: 'old.txt',
      status: 'renamed',
      added: 3,
      removed: 0,
    });
    expect(renamed?.patch).toContain('+brand-new-1');
    expect(renamed?.patch).not.toContain('recreated-untracked-line');

    expect(untracked).toMatchObject({
      filePath: 'old.txt',
      status: 'untracked',
      added: 1,
      removed: 0,
    });
    expect(untracked?.patch).toContain('+recreated-untracked-line');
  });

  it('suppresses low-similarity RM renames from .env to notes.txt without leaking content', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, '.env'), 'API_KEY=placeholder_old_secret_value\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', '.env', 'notes.txt'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'notes.txt'), 'API_TOKEN=placeholder_leaked_secret_value\nEXTRA=1\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toEqual([]);
    expect(JSON.stringify(res)).not.toContain('placeholder_leaked_secret_value');
    expect(JSON.stringify(res)).not.toContain('placeholder_old_secret_value');
  });

  it('suppresses low-similarity RM renames from notes.txt to .env without emitting phantom notes.txt', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'notes.txt'), 'public-note-line-1\npublic-note-line-2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', 'notes.txt', '.env'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, '.env'), 'SECRET_KEY=placeholder_sensitive_dest\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toEqual([]);
    expect(JSON.stringify(res)).not.toContain('placeholder_sensitive_dest');
  });

  it('merges split RM chunks when oversized bulk diff triggers collectSingleFileFallbackDiff', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'huge.txt'), 'seed\n', 'utf8');
    writeFileSync(join(dir, 'rm-old.txt'), 'old-1\nold-2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'huge.txt'), `${'0123456789abcdef'.repeat(300_000)}\n`, 'utf8');
    execFileSync('git', ['mv', 'rm-old.txt', 'rm-new.txt'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'rm-new.txt'), 'new-1\nnew-2\nnew-3\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(2);
    const renamed = res.files.find((f) => f.filePath === 'rm-new.txt');
    expect(renamed).toMatchObject({
      filePath: 'rm-new.txt',
      oldPath: 'rm-old.txt',
      status: 'renamed',
      added: 3,
      removed: 2,
    });
    expect(renamed?.patch).toContain('-old-1');
    expect(renamed?.patch).toContain('+new-1');
  });
});

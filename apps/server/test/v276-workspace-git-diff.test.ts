import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectWorkspaceGitDiff } from '../src/workspace-git-diff.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-git-diff-'));
  tempDirs.push(dir);
  return dir;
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

describe('collectWorkspaceGitDiff', () => {
  it('returns isGitRepo=false for a non-git folder', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'hello.txt'), 'hello\n', 'utf8');
    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.isGitRepo).toBe(false);
    expect(res.files).toEqual([]);
  });

  it('collects modified, untracked, and deleted files while excluding sensitive secrets', async () => {
    const dir = makeTempDir();
    execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'app.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');
    writeFileSync(join(dir, 'obsolete.ts'), 'export const old = true;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'app.ts'), 'const a = 1;\nconst b = 3;\nconst c = 4;\n', 'utf8');
    unlinkSync(join(dir, 'obsolete.ts'));
    writeFileSync(join(dir, 'feature.ts'), 'export const feat = 42;\n', 'utf8');
    writeFileSync(join(dir, '.env'), 'SECRET_TOKEN=must_never_leak\n', 'utf8');
    writeFileSync(join(dir, 'private.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.isGitRepo).toBe(true);
    const paths = res.files.map((f) => f.filePath);
    expect(paths).toContain('app.ts');
    expect(paths).toContain('obsolete.ts');
    expect(paths).toContain('feature.ts');
    expect(paths).not.toContain('.env');
    expect(paths).not.toContain('private.pem');

    const appDiff = res.files.find((f) => f.filePath === 'app.ts')!;
    expect(appDiff.status).toBe('modified');
    expect(appDiff.added).toBe(2);
    expect(appDiff.removed).toBe(1);
    expect(appDiff.patch).toContain('+const c = 4;');

    const featDiff = res.files.find((f) => f.filePath === 'feature.ts')!;
    expect(featDiff.status).toBe('untracked');
    expect(featDiff.added).toBe(1);
    expect(featDiff.patch).toContain('--- /dev/null');

    const delDiff = res.files.find((f) => f.filePath === 'obsolete.ts')!;
    expect(delDiff.status).toBe('deleted');
    expect(delDiff.removed).toBe(1);
  });
});

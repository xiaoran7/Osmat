import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { collectWorkspaceGitDiff } from '../src/workspace-git-diff.js';

const tempDirs: string[] = [];
const servers: OsmatServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-git-diff-'));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: dir, windowsHide: true });
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.shutdown().catch(() => {});
  }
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

  it('handles an empty git repo with no commits yet', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.isGitRepo).toBe(true);
    expect(res.workspacePath).toBe(dir);
    expect(res.files).toEqual([]);
  });

  it('decodes Chinese and spaced paths for modified, untracked, and deleted files without octal corruption', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '中文 目录'), { recursive: true });
    initGitRepo(dir);

    writeFileSync(join(dir, '中文 目录', '带 空格 文件.txt'), 'line1\n', 'utf8');
    writeFileSync(join(dir, '中文 目录', '待删 文件.txt'), 'remove-me\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, '中文 目录', '带 空格 文件.txt'), 'line1\n新增行\n', 'utf8');
    unlinkSync(join(dir, '中文 目录', '待删 文件.txt'));
    writeFileSync(join(dir, '中文 目录', '新建 未跟踪.txt'), 'hello 世界\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    const mod = res.files.find((f) => f.filePath === '中文 目录/带 空格 文件.txt');
    const del = res.files.find((f) => f.filePath === '中文 目录/待删 文件.txt');
    const unt = res.files.find((f) => f.filePath === '中文 目录/新建 未跟踪.txt');

    expect(mod).toMatchObject({ status: 'modified', added: 1, removed: 0 });
    expect(mod?.patch).toContain('+新增行');
    expect(del).toMatchObject({ status: 'deleted', removed: 1 });
    expect(unt).toMatchObject({ status: 'untracked', added: 1 });
    expect(unt?.patch).toContain('+hello 世界');
  });

  it('preserves oldPath for ASCII and Chinese renames while filtering sensitive oldPath', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '文档'), { recursive: true });
    initGitRepo(dir);

    writeFileSync(join(dir, 'old-name.ts'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(dir, '文档', '旧名称.md'), '# 标题\n内容\n', 'utf8');
    writeFileSync(join(dir, '.env'), 'SECRET=1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', 'old-name.ts', 'new-name.ts'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['mv', '文档/旧名称.md', '文档/新名称.md'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['mv', '.env', 'leaked-env.txt'], { cwd: dir, windowsHide: true });

    const res = await collectWorkspaceGitDiff(dir);
    const asciiRen = res.files.find((f) => f.filePath === 'new-name.ts');
    const cnRen = res.files.find((f) => f.filePath === '文档/新名称.md');
    expect(asciiRen).toMatchObject({ status: 'renamed', oldPath: 'old-name.ts' });
    expect(cnRen).toMatchObject({ status: 'renamed', oldPath: '文档/旧名称.md' });
    expect(res.files.some((f) => f.filePath === 'leaked-env.txt')).toBe(false);
  });

  it('emits renderable binary patches for both tracked and untracked binary files', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, 'assets'), { recursive: true });
    initGitRepo(dir);

    writeFileSync(join(dir, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0x03]));
    writeFileSync(join(dir, 'assets', 'new.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const res = await collectWorkspaceGitDiff(dir);
    const tracked = res.files.find((f) => f.filePath === 'assets/logo.png');
    const untracked = res.files.find((f) => f.filePath === 'assets/new.bin');
    expect(tracked?.patch).toContain('--- a/assets/logo.png');
    expect(tracked?.patch).toContain('+++ b/assets/logo.png');
    expect(tracked?.patch).toContain('(binary file)');
    expect(untracked?.patch).toContain('--- /dev/null');
    expect(untracked?.patch).toContain('(binary file)');
  });

  it('falls back per-file when bulk diff exceeds 4 MiB, preserving small files and marking oversized files truncated', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'small.txt'), 'a\n', 'utf8');
    writeFileSync(join(dir, 'huge.txt'), 'x\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'small.txt'), 'a\nb\n', 'utf8');
    writeFileSync(join(dir, 'huge.txt'), `${'0123456789abcdef'.repeat(300_000)}\n`, 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    const small = res.files.find((f) => f.filePath === 'small.txt');
    const huge = res.files.find((f) => f.filePath === 'huge.txt');
    expect(small).toMatchObject({ status: 'modified', added: 1, removed: 0 });
    expect(small?.patch).toContain('+b');
    expect(huge?.truncated).toBe(true);
    expect(huge?.patch).toContain('truncated');
  });

  it('scopes diffs strictly to subdirectory workspaces and reports truncatedFiles beyond 60 files', async () => {
    const dir = makeTempDir();
    const subA = join(dir, 'packages', 'sub-a');
    const subB = join(dir, 'packages', 'sub-b');
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });
    initGitRepo(dir);

    writeFileSync(join(dir, 'root.txt'), 'r\n', 'utf8');
    writeFileSync(join(subA, 'a.txt'), 'a\n', 'utf8');
    writeFileSync(join(subB, 'b.txt'), 'b\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'root.txt'), 'r2\n', 'utf8');
    writeFileSync(join(subA, 'a.txt'), 'a2\n', 'utf8');
    writeFileSync(join(subB, 'b.txt'), 'b2\n', 'utf8');

    const subRes = await collectWorkspaceGitDiff(subA);
    expect(subRes.workspacePath).toBe(subA);
    expect(subRes.files.map((f) => f.filePath)).toEqual(['a.txt']);

    for (let i = 0; i < 65; i += 1) {
      writeFileSync(join(subA, `extra-${String(i).padStart(2, '0')}.txt`), `v=${i}\n`, 'utf8');
    }
    const capped = await collectWorkspaceGitDiff(subA);
    expect(capped.files).toHaveLength(60);
    expect(capped.truncatedFiles).toBe(6);
  });

  it('reports truncated=true for 1200-file workspace directories on /v1/workspaces/files', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const largeWs = join(root, 'large-ws');
    const smallSub = join(largeWs, 'small-sub');
    mkdirSync(smallSub, { recursive: true });
    for (let i = 0; i < 1200; i += 1) {
      writeFileSync(join(largeWs, `item-${String(i).padStart(4, '0')}.txt`), 'x', 'utf8');
    }
    writeFileSync(join(smallSub, 'only.txt'), 'ok', 'utf8');

    const srv = createOsmatServer({ dataDir, workspaceDir: largeWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    const largeRes = await (await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(largeWs)}`)).json() as {
      ok: boolean; files: unknown[]; truncated: boolean;
    };
    expect(largeRes.ok).toBe(true);
    expect(largeRes.files).toHaveLength(120);
    expect(largeRes.truncated).toBe(true);

    const smallRes = await (await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(largeWs)}&subPath=small-sub`)).json() as {
      ok: boolean; files: unknown[]; truncated: boolean;
    };
    expect(smallRes.ok).toBe(true);
    expect(smallRes.files).toHaveLength(1);
    expect(smallRes.truncated).toBe(false);
  });
});

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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
  it('preserves workspace-relative patches when Git uses mnemonic prefixes', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true });
    git('config', 'diff.mnemonicPrefix', 'true');
    const sub = join(dir, 'src');
    mkdirSync(sub);
    writeFileSync(join(sub, 'x.ts'), 'before\n');
    git('add', '.');
    git('commit', '-m', 'init');
    writeFileSync(join(sub, 'x.ts'), 'after\n');
    for (const [root, filePath] of [[dir, 'src/x.ts'], [sub, 'x.ts']] as const) {
      const result = await collectWorkspaceGitDiff(root);
      expect(result.files).toMatchObject([{ filePath, added: 1, removed: 1, patch: expect.stringContaining('+after') }]);
    }
  });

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

  it('returns HTTP 403 forbidden_path for out-of-root traversal and structured 404/400 errors for missing or non-dir subPaths', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    const outsideDir = join(root, 'outside');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(wsDir, 'plain.txt'), 'hello\n', 'utf8');
    writeFileSync(join(outsideDir, 'secret.txt'), 'nope\n', 'utf8');
    symlinkSync(outsideDir, join(wsDir, 'escape-link'), 'dir');

    const srv = createOsmatServer({ dataDir, workspaceDir: wsDir, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    for (const badSubPath of ['../../etc', '../outside', '../../nonexistent-dir', 'escape-link']) {
      const resp = await fetch(
        `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent(badSubPath)}`,
      );
      expect(resp.status).toBe(403);
      const body = await resp.json() as { ok: boolean; error?: string; files: unknown[] };
      expect(body.ok).toBe(false);
      expect(body.error).toBe('forbidden_path');
      expect(body.files).toEqual([]);
    }

    const missingResp = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent('missing-sub')}`,
    );
    expect(missingResp.status).toBe(404);
    expect(await missingResp.json()).toMatchObject({ ok: false, error: 'path_not_found', files: [] });

    const fileResp = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent('plain.txt')}`,
    );
    expect(fileResp.status).toBe(400);
    expect(await fileResp.json()).toMatchObject({ ok: false, error: 'not_a_directory', files: [] });
  });

  it('preserves logical paths and keeps recursive symlink listing strictly inside subPath', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    const subDir = join(wsDir, 'sub');
    const nestedDir = join(subDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(join(wsDir, '.git'), { recursive: true });
    writeFileSync(join(wsDir, 'root.txt'), 'root\n', 'utf8');
    writeFileSync(join(wsDir, '.env'), 'SECRET=1\n', 'utf8');
    writeFileSync(join(nestedDir, 'inside.txt'), 'inside\n', 'utf8');
    symlinkSync('.', join(subDir, 'self-link'), 'dir');
    symlinkSync('..', join(subDir, 'root-link'), 'dir');
    symlinkSync('../root.txt', join(subDir, 'alias.txt'), 'file');
    symlinkSync('../.git', join(subDir, 'git-link'), 'dir');

    const srv = createOsmatServer({ dataDir, workspaceDir: wsDir, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    const resp = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=sub&recursive=1`,
    );
    expect(resp.status).toBe(200);
    const body = await resp.json() as { ok: boolean; files: Array<{ path: string; name: string; isDir: boolean }> };
    expect(body.ok).toBe(true);

    const paths = body.files.map((f) => f.path);
    expect(paths).toContain('sub/nested');
    expect(paths).toContain('sub/nested/inside.txt');
    expect(paths).toContain('sub/self-link');
    expect(paths).toContain('sub/root-link');
    expect(paths).toContain('sub/alias.txt');
    expect(paths).not.toContain('sub/git-link');
    expect(paths).not.toContain('root.txt');
    expect(paths.some((p) => p.startsWith('/'))).toBe(false);
    expect(paths.some((p) => p.includes('.env'))).toBe(false);
    expect(paths.some((p) => p.startsWith('sub/root-link/'))).toBe(false);
    expect(paths.some((p) => p.startsWith('sub/self-link/'))).toBe(false);
  });

  it('emits full combined diff for AM files in an unborn-HEAD repository', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'am.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');
    execFileSync('git', ['add', 'am.ts'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'am.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.isGitRepo).toBe(true);
    const am = res.files.find((f) => f.filePath === 'am.ts');
    expect(am).toMatchObject({ status: 'added', added: 3, removed: 0 });
    expect(am?.patch).toContain('+const a = 1;');
    expect(am?.patch).toContain('+const b = 2;');
    expect(am?.patch).toContain('+const c = 3;');
  });

  it('parses binary filenames containing " and " without emitting phantom entries', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'foo and bar.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'foo and bar.bin'), Buffer.from([0x00, 0x01, 0x02, 0x04, 0x05]));

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({ filePath: 'foo and bar.bin', status: 'modified', added: 0, removed: 0 });
    expect(res.files[0]?.patch).toContain('(binary file)');
    expect(res.files.some((f) => f.filePath === 'bar.bin')).toBe(false);
  });

  it('sets truncated=true when an untracked file exceeds the 320-line patch limit', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    const lines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
    writeFileSync(join(dir, 'long-untracked.txt'), lines, 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    const entry = res.files.find((f) => f.filePath === 'long-untracked.txt');
    expect(entry).toMatchObject({ status: 'untracked', added: 400, removed: 0, truncated: true });
    expect(entry?.patch.endsWith('\n... (diff patch truncated)')).toBe(true);
  });

  it('reconciles RD (staged rename then working-tree delete) into one deleted entry with real diff content', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'old-name.txt'), 'line 1\nline 2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', 'old-name.txt', 'new-name.txt'], { cwd: dir, windowsHide: true });
    unlinkSync(join(dir, 'new-name.txt'));

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({
      filePath: 'new-name.txt',
      oldPath: 'old-name.txt',
      status: 'deleted',
      added: 0,
      removed: 2,
    });
    expect(res.files[0]?.patch).toContain('-line 1');
    expect(res.files[0]?.patch).toContain('-line 2');
    expect(res.files.some((f) => f.filePath === 'old-name.txt')).toBe(false);
    expect(res.totalAdded).toBe(0);
    expect(res.totalRemoved).toBe(2);
  });

  it('reconciles D + ?? (git rm --cached with modified and identical working-tree files) into single modified entries', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'recreated.txt'), 'orig 1\norig 2\n', 'utf8');
    writeFileSync(join(dir, 'identical.txt'), 'same 1\nsame 2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['rm', '--cached', 'recreated.txt', 'identical.txt'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'recreated.txt'), 'orig 1\nnew 2\nnew 3\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.files).toHaveLength(2);
    const mod = res.files.find((f) => f.filePath === 'recreated.txt');
    const same = res.files.find((f) => f.filePath === 'identical.txt');
    expect(mod).toMatchObject({ status: 'modified', added: 2, removed: 1 });
    expect(mod?.patch).toContain('-orig 2');
    expect(mod?.patch).toContain('+new 2');
    expect(mod?.patch).toContain('+new 3');
    expect(same).toMatchObject({ status: 'modified', added: 0, removed: 0 });
    expect(same?.patch).toContain('--- a/identical.txt');
    expect(same?.patch).toContain('+++ b/identical.txt');
  });

  it('emits binary patch for D + ?? when either HEAD or working-tree file is binary', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['rm', '--cached', 'blob.bin'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0x03]));

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({ filePath: 'blob.bin', status: 'modified', added: 0, removed: 0 });
    expect(res.files[0]?.patch).toContain('(binary file)');
  });

  it('preserves separate untracked entry when R oldPath is recreated in the working tree', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'src.txt'), 'original\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    execFileSync('git', ['mv', 'src.txt', 'dst.txt'], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, 'src.txt'), 'brand new\n', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.files).toHaveLength(2);
    const ren = res.files.find((f) => f.filePath === 'dst.txt');
    const unt = res.files.find((f) => f.filePath === 'src.txt');
    expect(ren).toMatchObject({ status: 'renamed', oldPath: 'src.txt' });
    expect(unt).toMatchObject({ status: 'untracked', added: 1, removed: 0 });
    expect(unt?.patch).toContain('+brand new');
  });

  it('enforces subdirectory root and symlink safety for D + ?? and handles RD during bulk diff overflow', async () => {
    const root = makeTempDir();
    const repo = join(root, 'repo');
    const sub = join(repo, 'sub');
    const outside = join(root, 'outside');
    mkdirSync(sub, { recursive: true });
    mkdirSync(outside, { recursive: true });
    initGitRepo(repo);

    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET\n', 'utf8');
    writeFileSync(join(sub, 'escape.txt'), 'tracked\n', 'utf8');
    writeFileSync(join(sub, 'safe.txt'), 'before\n', 'utf8');
    writeFileSync(join(sub, 'rd-old.txt'), 'rd-a\nrd-b\n', 'utf8');
    writeFileSync(join(sub, 'huge.txt'), 'x\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });

    execFileSync('git', ['rm', '--cached', 'sub/escape.txt', 'sub/safe.txt'], { cwd: repo, windowsHide: true });
    unlinkSync(join(sub, 'escape.txt'));
    symlinkSync(join(outside, 'secret.txt'), join(sub, 'escape.txt'), 'file');
    writeFileSync(join(sub, 'safe.txt'), 'before\nafter\n', 'utf8');
    execFileSync('git', ['mv', 'sub/rd-old.txt', 'sub/rd-new.txt'], { cwd: repo, windowsHide: true });
    unlinkSync(join(sub, 'rd-new.txt'));
    writeFileSync(join(sub, 'huge.txt'), `${'0123456789abcdef'.repeat(300_000)}\n`, 'utf8');

    const res = await collectWorkspaceGitDiff(sub);
    expect(res.files.some((f) => f.filePath === 'escape.txt' || f.patch.includes('OUTSIDE_SECRET'))).toBe(false);
    expect(res.files.some((f) => f.filePath === 'rd-old.txt')).toBe(false);
    const safe = res.files.find((f) => f.filePath === 'safe.txt');
    const rd = res.files.find((f) => f.filePath === 'rd-new.txt');
    expect(safe).toMatchObject({ status: 'modified', added: 1, removed: 0 });
    expect(safe?.patch).toContain('+after');
    expect(rd).toMatchObject({ status: 'deleted', oldPath: 'rd-old.txt', added: 0, removed: 2 });
    expect(rd?.patch).toContain('-rd-a');
  });

  it('returns structured errors for missing workspace, EACCES target dir, and Chinese/space subPaths while skipping unreadable nested subdirs', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    const deletedDefaultWs = join(root, 'deleted-default-ws');
    const cnDir = join(wsDir, '中文 目录', '带 空格 子目录');
    const nestedUnreadable = join(wsDir, 'locked-dir');
    mkdirSync(cnDir, { recursive: true });
    mkdirSync(nestedUnreadable, { recursive: true });
    mkdirSync(deletedDefaultWs, { recursive: true });
    writeFileSync(join(wsDir, 'visible.txt'), 'ok\n', 'utf8');
    writeFileSync(join(cnDir, '说明 文档.md'), '# hi\n', 'utf8');
    writeFileSync(join(nestedUnreadable, 'hidden.txt'), 'secret\n', 'utf8');

    const missingSrv = createOsmatServer({
      dataDir: join(root, 'missing-data'),
      workspaceDir: deletedDefaultWs,
      port: 0,
      skipAdbProbe: true,
    });
    servers.push(missingSrv);
    const { url: missingUrl } = await missingSrv.start(0);
    rmSync(deletedDefaultWs, { recursive: true, force: true });

    const missingDirectDiff = await collectWorkspaceGitDiff(deletedDefaultWs);
    expect(missingDirectDiff).toMatchObject({ ok: false, error: 'workspace_missing', isGitRepo: false, files: [] });

    const missingWsFiles = await fetch(`${missingUrl}/v1/workspaces/files`);
    expect(missingWsFiles.status).toBe(404);
    expect(await missingWsFiles.json()).toMatchObject({ ok: false, error: 'workspace_missing', files: [] });

    const missingWsDiff = await fetch(`${missingUrl}/v1/workspaces/diff`);
    expect(missingWsDiff.status).toBe(404);
    expect(await missingWsDiff.json()).toMatchObject({ ok: false, error: 'workspace_missing', isGitRepo: false, files: [] });

    const srv = createOsmatServer({ dataDir, workspaceDir: wsDir, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    // Chinese & spaced subPath works when present and returns 404 path_not_found when absent
    const cnOk = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent('中文 目录/带 空格 子目录')}`,
    );
    expect(cnOk.status).toBe(200);
    const cnBody = await cnOk.json() as { ok: boolean; files: Array<{ name: string }> };
    expect(cnBody.ok).toBe(true);
    expect(cnBody.files.map((f) => f.name)).toContain('说明 文档.md');

    const cnMissing = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent('中文 目录/不存在 路径')}`,
    );
    expect(cnMissing.status).toBe(404);
    expect(await cnMissing.json()).toMatchObject({ ok: false, error: 'path_not_found', files: [] });

    // EACCES target root fails fast with 403 permission_denied, while recursive scan from parent skips unreadable nested subdir
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(nestedUnreadable, 0o000);
      try {
        const directLocked = await fetch(
          `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=locked-dir`,
        );
        expect(directLocked.status).toBe(403);
        expect(await directLocked.json()).toMatchObject({ ok: false, error: 'permission_denied', files: [] });

        const recursiveParent = await fetch(
          `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&recursive=1`,
        );
        expect(recursiveParent.status).toBe(200);
        const recBody = await recursiveParent.json() as { ok: boolean; files: Array<{ path: string }> };
        expect(recBody.ok).toBe(true);
        expect(recBody.files.map((f) => f.path)).toContain('visible.txt');
        expect(recBody.files.some((f) => f.path.includes('hidden.txt'))).toBe(false);
      } finally {
        chmodSync(nestedUnreadable, 0o755);
      }
    }
  });

  it('returns HTTP 500 git_status_failed for corrupted .git/index while keeping HTTP 200 for clean and non-git workspaces', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const cleanGitDir = join(root, 'clean-git');
    const nonGitDir = join(root, 'non-git');
    const corruptGitDir = join(root, 'corrupt-git');
    mkdirSync(cleanGitDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(corruptGitDir, { recursive: true });

    initGitRepo(cleanGitDir);
    writeFileSync(join(cleanGitDir, 'readme.md'), 'clean\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: cleanGitDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: cleanGitDir, windowsHide: true });

    writeFileSync(join(nonGitDir, 'plain.txt'), 'not a repo\n', 'utf8');

    initGitRepo(corruptGitDir);
    writeFileSync(join(corruptGitDir, 'a.txt'), 'a\n', 'utf8');
    writeFileSync(join(corruptGitDir, '.git', 'index'), 'CORRUPT_INDEX_DATA', 'utf8');

    const directRes = await collectWorkspaceGitDiff(corruptGitDir);
    expect(directRes.ok).toBe(false);
    expect(directRes.error).toBe('git_status_failed');
    expect(directRes.isGitRepo).toBe(true);
    expect(directRes.files).toEqual([]);
    expect(directRes.message).toBeTruthy();

    const srv = createOsmatServer({ dataDir, workspaceDir: cleanGitDir, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    for (const dir of [nonGitDir, corruptGitDir]) {
      const reg = await fetch(`${url}/v1/workspaces/select`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: dir }),
      });
      expect(reg.status).toBe(200);
    }

    const cleanRes = await fetch(`${url}/v1/workspaces/diff?workspacePath=${encodeURIComponent(cleanGitDir)}`);
    expect(cleanRes.status).toBe(200);
    expect(await cleanRes.json()).toMatchObject({ ok: true, isGitRepo: true, files: [] });

    const nonGitRes = await fetch(`${url}/v1/workspaces/diff?workspacePath=${encodeURIComponent(nonGitDir)}`);
    expect(nonGitRes.status).toBe(200);
    expect(await nonGitRes.json()).toMatchObject({ ok: true, isGitRepo: false, files: [] });

    const corruptRes = await fetch(`${url}/v1/workspaces/diff?workspacePath=${encodeURIComponent(corruptGitDir)}`);
    expect(corruptRes.status).toBe(500);
    expect(await corruptRes.json()).toMatchObject({
      ok: false,
      error: 'git_status_failed',
      isGitRepo: true,
      totalAdded: 0,
      totalRemoved: 0,
      files: [],
    });
  });

  it('classifies subPath realpath EACCES, ENOTDIR, and ENOENT into 403, 400, and 404 on /v1/workspaces/files', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    const noSearchParent = join(wsDir, 'no-search-parent');
    const childInsideNoSearch = join(noSearchParent, 'child');
    mkdirSync(childInsideNoSearch, { recursive: true });
    writeFileSync(join(wsDir, 'plain.txt'), 'hello\n', 'utf8');
    writeFileSync(join(childInsideNoSearch, 'nested.txt'), 'nested\n', 'utf8');

    const srv = createOsmatServer({ dataDir, workspaceDir: wsDir, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    // 1. Truly missing nested subPath -> ENOENT -> 404 path_not_found
    const missingResp = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent('missing-parent/child')}`,
    );
    expect(missingResp.status).toBe(404);
    expect(await missingResp.json()).toMatchObject({ ok: false, error: 'path_not_found', files: [] });

    // 2. Child under a regular file -> ENOTDIR -> 400 not_a_directory
    const notDirResp = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent('plain.txt/child')}`,
    );
    expect(notDirResp.status).toBe(400);
    expect(await notDirResp.json()).toMatchObject({ ok: false, error: 'not_a_directory', files: [] });

    // 3. Child under a parent directory lacking search (+x) permission -> EACCES -> 403 permission_denied
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(noSearchParent, 0o600);
      try {
        const deniedResp = await fetch(
          `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(wsDir)}&subPath=${encodeURIComponent('no-search-parent/child')}`,
        );
        expect(deniedResp.status).toBe(403);
        expect(await deniedResp.json()).toMatchObject({ ok: false, error: 'permission_denied', files: [] });
      } finally {
        chmodSync(noSearchParent, 0o755);
      }
    }
  });

  it('tracks inHunk state so YAML frontmatter --- and ++ lines are counted without phantom files', async () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeFileSync(join(dir, 'frontmatter.md'), 'body', 'utf8');
    writeFileSync(join(dir, 'removed-fm.md'), '---\nold: 1\n---\n-- drop-me\nkeep', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'frontmatter.md'), '---\ntitle: Hi\n---\n++ fake-header\nbody', 'utf8');
    writeFileSync(join(dir, 'removed-fm.md'), 'keep', 'utf8');

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(2);
    expect(res.files.find((f) => f.filePath === 'frontmatter.md')).toMatchObject({ status: 'modified', added: 4, removed: 0 });
    expect(res.files.find((f) => f.filePath === 'removed-fm.md')).toMatchObject({ status: 'modified', added: 0, removed: 4 });
    expect(res.totalAdded).toBe(4);
    expect(res.totalRemoved).toBe(4);
  });

  it('parses edited and deleted paths containing " b/" without fabricating phantom entries', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, 'foo b'), { recursive: true });
    initGitRepo(dir);

    writeFileSync(join(dir, 'foo b', 'edit.txt'), 'a\n', 'utf8');
    writeFileSync(join(dir, 'foo b', 'del.txt'), 'gone1\ngone2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });

    writeFileSync(join(dir, 'foo b', 'edit.txt'), 'a\nb\n', 'utf8');
    unlinkSync(join(dir, 'foo b', 'del.txt'));

    const res = await collectWorkspaceGitDiff(dir);
    expect(res.ok).toBe(true);
    expect(res.files).toHaveLength(2);
    const edited = res.files.find((f) => f.filePath === 'foo b/edit.txt');
    const deleted = res.files.find((f) => f.filePath === 'foo b/del.txt');
    expect(edited).toMatchObject({ status: 'modified', added: 1, removed: 0 });
    expect(edited?.patch).toContain('+b');
    expect(deleted).toMatchObject({ status: 'deleted', added: 0, removed: 2 });
    expect(deleted?.patch).toContain('-gone1');
  });

  it('returns git_diff_failed and HTTP 500 when git diff HEAD fails on a corrupt object', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const repo = join(root, 'corrupt-diff');
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo);

    writeFileSync(join(repo, 'note.txt'), 'before\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });

    const blobSha = execFileSync('git', ['rev-parse', 'HEAD:note.txt'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    const blobPath = join(repo, '.git', 'objects', blobSha.slice(0, 2), blobSha.slice(2));
    writeFileSync(join(repo, 'note.txt'), 'after\n', 'utf8');
    chmodSync(blobPath, 0o644);
    writeFileSync(blobPath, 'CORRUPT_BLOB', 'utf8');

    const directRes = await collectWorkspaceGitDiff(repo);
    expect(directRes).toMatchObject({ ok: false, error: 'git_diff_failed', isGitRepo: true, totalAdded: 0, totalRemoved: 0, files: [] });
    expect(directRes.message).toBeTruthy();

    const srv = createOsmatServer({ dataDir, workspaceDir: repo, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    const resp = await fetch(`${url}/v1/workspaces/diff?workspacePath=${encodeURIComponent(repo)}`);
    expect(resp.status).toBe(500);
    expect(await resp.json()).toMatchObject({
      ok: false,
      error: 'git_diff_failed',
      isGitRepo: true,
      totalAdded: 0,
      totalRemoved: 0,
      files: [],
    });
  });
});

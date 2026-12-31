/**
 * Regression tests for subdirectory workspace Git discovery and deleted registered workspace 404 classification.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { readFastGitHeadAndOrigin, readWorkspaceGitMetadata } from '../src/workspace-git-meta.js';

const tempDirs: string[] = [];
const servers: OsmatServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-ws-subdir-'));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
}

function initRepo(dir: string, remoteUrl = 'https://github.com/acme/mono-demo.git'): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@osmat.local']);
  git(dir, ['config', 'user.name', 'Osmat Test']);
  git(dir, ['remote', 'add', 'origin', remoteUrl]);
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.shutdown().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Subdirectory workspace Git discovery & deleted workspace status', () => {
  it('checks a Runner workspace diff without discovering historical sessions or models', async () => {
    const root = makeTempDir();
    const allowed = join(root, 'runner');
    const sibling = join(root, 'runner-other');
    const workspaceDir = join(root, 'primary');
    for (const path of [allowed, sibling, workspaceDir]) mkdirSync(path);
    const requests: string[] = [];
    const server = createOsmatServer({
      dataDir: join(root, 'data'), workspaceDir, port: 0, skipAdbProbe: true,
      fetchImpl: async input => {
        const path = new URL(String(input)).pathname;
        requests.push(path);
        if (path === '/api/status') return Response.json({ result: { host_generation: 'gen-1', workspaces: [allowed] } });
        if (path === '/api/snapshot') return Response.json({ sessions: [] });
        return new Response(null, { status: 404 });
      },
    });
    servers.push(server);
    const { url } = await server.start(0);
    const diff = (path: string) => fetch(`${url}/v1/workspaces/diff?workspacePath=${encodeURIComponent(path)}`);
    expect((await diff(allowed)).status).toBe(200);
    expect((await diff(sibling)).status).toBe(403);
    expect(requests).not.toContain('/api/discover');
    expect(requests).not.toContain('/api/models');
  });

  it('discovers ancestor Git metadata and scopes dirty counts for monorepo subdirectories with spaces and Chinese characters', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const bareRemote = join(root, 'remote.git');
    const repo = join(root, 'mono repo');
    const subA = join(repo, 'packages', '中文 服务 A');
    const subB = join(repo, 'packages', 'sibling app');
    const nonGit = join(root, 'plain folder');
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });
    mkdirSync(nonGit, { recursive: true });

    git(bareRemote, ['init', '--bare', '-b', 'main']);
    initRepo(repo, bareRemote);
    writeFileSync(join(subA, 'index.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(subB, 'other.ts'), 'export const b = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'initial monorepo commit']);
    git(repo, ['push', '-u', 'origin', 'main']);

    // Create 1 ahead commit on main so ahead count is verified alongside scoped dirty count
    writeFileSync(join(subA, 'index.ts'), 'export const v = 2;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'second commit']);

    // Make sibling dirty (2 files) while subA has 1 dirty file
    writeFileSync(join(subB, 'other.ts'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(subB, 'extra.ts'), 'export const extra = true;\n', 'utf8');
    writeFileSync(join(subA, 'index.ts'), 'export const v = 3;\n', 'utf8');

    const srv = createOsmatServer({ dataDir, workspaceDir: subA, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    // Select sibling subdir and non-git dir as well
    const selectRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: subB }),
    });
    expect(selectRes.status).toBe(200);
    const selectBody = await selectRes.json() as {
      ok: boolean;
      workspace: { isGitRepo?: boolean; gitBranch?: string; gitDirtyCount?: number; gitAhead?: number; gitLastCommitSubject?: string };
    };
    expect(selectBody.ok).toBe(true);
    expect(selectBody.workspace).toMatchObject({
      isGitRepo: true,
      gitBranch: 'main',
      gitDirtyCount: 2,
      gitAhead: 1,
      gitLastCommitSubject: 'second commit',
    });

    // GET /v1/workspaces/git for default monorepo subdir (with spaces & Chinese chars)
    const gitRes = await fetch(`${url}/v1/workspaces/git?path=${encodeURIComponent(subA)}&refresh=1`);
    expect(gitRes.status).toBe(200);
    const gitBody = await gitRes.json() as {
      ok: boolean;
      workspace: { isGitRepo?: boolean; gitBranch?: string; gitDirtyCount?: number; gitAhead?: number; gitLastCommitSubject?: string };
    };
    expect(gitBody.ok).toBe(true);
    expect(gitBody.workspace).toMatchObject({
      isGitRepo: true,
      gitBranch: 'main',
      gitDirtyCount: 1,
      gitAhead: 1,
      gitLastCommitSubject: 'second commit',
    });

    // GET /v1/workspaces lists both subdirectories with scoped dirty counts
    const listRes = await fetch(`${url}/v1/workspaces?refresh=1`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as {
      ok: boolean;
      workspaces: Array<{ path: string; isGitRepo?: boolean; gitBranch?: string; gitDirtyCount?: number }>;
    };
    expect(listBody.ok).toBe(true);
    const listedA = listBody.workspaces.find((w) => w.path === subA);
    const listedB = listBody.workspaces.find((w) => w.path === subB);
    expect(listedA).toMatchObject({ isGitRepo: true, gitBranch: 'main', gitDirtyCount: 1 });
    expect(listedB).toMatchObject({ isGitRepo: true, gitBranch: 'main', gitDirtyCount: 2 });

    // Non-Git directory still reports isGitRepo: false
    const nonGitMeta = await readWorkspaceGitMetadata(nonGit, true);
    expect(nonGitMeta).toEqual({ isGitRepo: false });
  });

  it('resolves relative gitdir pointer files in ancestor worktrees and reads commondir origin', async () => {
    const root = makeTempDir();
    const repo = join(root, 'main-repo');
    const wtRoot = join(root, 'wt-feature');
    const wtSub = join(wtRoot, 'apps', '子包 服务');
    mkdirSync(repo, { recursive: true });

    initRepo(repo, 'https://github.com/acme/worktree-app.git');
    mkdirSync(join(repo, 'apps', '子包 服务'), { recursive: true });
    writeFileSync(join(repo, 'apps', '子包 服务', 'app.ts'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'base commit']);
    git(repo, ['worktree', 'add', '-b', 'feat/subdir-wt', wtRoot]);

    // Rewrite worktree .git file to use a relative gitdir pointer to verify resolution against gitOwnerDir
    const relGitDir = relative(wtRoot, join(repo, '.git', 'worktrees', 'wt-feature')).replace(/\\/g, '/');
    writeFileSync(join(wtRoot, '.git'), `gitdir: ${relGitDir}\n`, 'utf8');

    const fast = await readFastGitHeadAndOrigin(wtSub);
    expect(fast).toEqual({
      isGitRepo: true,
      branch: 'feat/subdir-wt',
      repoName: 'acme/worktree-app',
    });

    writeFileSync(join(wtSub, 'app.ts'), 'export const a = 2;\n', 'utf8');
    const meta = await readWorkspaceGitMetadata(wtSub, true);
    expect(meta).toMatchObject({
      isGitRepo: true,
      gitBranch: 'feat/subdir-wt',
      gitRepoName: 'acme/worktree-app',
      gitDirtyCount: 1,
      gitLastCommitSubject: 'base commit',
    });
  });

  it('returns HTTP 404 workspace_missing for deleted registered workspaces and HTTP 403 workspace_not_registered for unregistered paths', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'data');
    const defaultWs = join(root, 'default-ws');
    const extraWs = join(root, 'extra-ws');
    const unregisteredExisting = join(root, 'unregistered-existing');
    const unregisteredMissing = join(root, 'unregistered-missing');
    mkdirSync(defaultWs, { recursive: true });
    mkdirSync(extraWs, { recursive: true });
    mkdirSync(unregisteredExisting, { recursive: true });
    writeFileSync(join(extraWs, 'hello.txt'), 'hello\n', 'utf8');
    writeFileSync(join(unregisteredExisting, 'secret.txt'), 'nope\n', 'utf8');

    const srv = createOsmatServer({ dataDir, workspaceDir: defaultWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    // Register extraWs via /v1/workspaces/select
    const sel = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: extraWs }),
    });
    expect(sel.status).toBe(200);

    // Delete extraWs on disk after registration
    rmSync(extraWs, { recursive: true, force: true });

    // Deleted registered workspace -> 404 workspace_missing across files, preview, and diff
    const filesRes = await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(extraWs)}`);
    expect(filesRes.status).toBe(404);
    expect(await filesRes.json()).toMatchObject({ ok: false, error: 'workspace_missing', workspacePath: extraWs, files: [] });

    const previewRes = await fetch(
      `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(extraWs)}&readFile=${encodeURIComponent('hello.txt')}`,
    );
    expect(previewRes.status).toBe(404);
    expect(await previewRes.json()).toMatchObject({ ok: false, status: 404, error: 'workspace_missing' });

    const diffRes = await fetch(`${url}/v1/workspaces/diff?workspacePath=${encodeURIComponent(extraWs)}`);
    expect(diffRes.status).toBe(404);
    expect(await diffRes.json()).toMatchObject({
      ok: false,
      error: 'workspace_missing',
      workspacePath: extraWs,
      isGitRepo: false,
      files: [],
    });

    // Unregistered existing & non-existing paths -> 403 workspace_not_registered across files, preview, and diff
    for (const target of [unregisteredExisting, unregisteredMissing]) {
      const unregFiles = await fetch(`${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(target)}`);
      expect(unregFiles.status).toBe(403);
      expect(await unregFiles.json()).toMatchObject({ ok: false, error: 'workspace_not_registered', files: [] });

      const unregPreview = await fetch(
        `${url}/v1/workspaces/files?workspacePath=${encodeURIComponent(target)}&readFile=${encodeURIComponent('secret.txt')}`,
      );
      expect(unregPreview.status).toBe(403);
      expect(await unregPreview.json()).toMatchObject({ ok: false, status: 403, error: 'workspace_not_registered' });

      const unregDiff = await fetch(`${url}/v1/workspaces/diff?workspacePath=${encodeURIComponent(target)}`);
      expect(unregDiff.status).toBe(403);
      expect(await unregDiff.json()).toMatchObject({
        ok: false,
        error: 'workspace_not_registered',
        isGitRepo: false,
        files: [],
      });
    }
  });
});

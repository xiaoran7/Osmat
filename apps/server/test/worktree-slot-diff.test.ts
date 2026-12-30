/**
 * Regression tests for worktree slot diff flag hardening, maxBuffer truncation, and git error propagation.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { collectWorktreeSlotDiff, MAX_DIFF_PATCH_CHARS } from '../src/worktree-diff-helpers.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

const tempDirs: string[] = [];
const closables: Array<{ close: () => void | Promise<void> }> = [];
const servers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe' });
}

function initGitRepo(): string {
  const repo = makeTempDir('osmat-slot-diff-repo-');
  runGitSync(repo, ['init']);
  runGitSync(repo, ['config', 'user.email', 'test@osmat.dev']);
  runGitSync(repo, ['config', 'user.name', 'Osmat Test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(repo, 'src', '测试文件.ts'), 'export const label = "旧";\n', 'utf8');
  runGitSync(repo, ['add', '.']);
  runGitSync(repo, ['commit', '-m', 'init']);
  return repo;
}

function createManager(): WorktreeSlotManager {
  const arbiter = new RepoArbiter();
  const worktreesRoot = makeTempDir('osmat-slot-diff-wt-');
  const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
  closables.push(arbiter, mgr);
  return mgr;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.shutdown();
  for (const c of closables.splice(0)) await c.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WorktreeSlotManager.getSlotDiff hardening and error propagation', () => {
  it('suppresses color.diff=always, diff.external, textconv, and octal path quoting', async () => {
    const repo = initGitRepo();
    const mgr = createManager();
    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Hardened diff flags' })).slot!;

    const sentinelDir = makeTempDir('osmat-diff-sentinel-');
    const extSentinel = join(sentinelDir, 'ext-diff-ran');
    const textconvSentinel = join(sentinelDir, 'textconv-ran');
    const extScript = join(sentinelDir, 'ext-diff.sh');
    const textconvScript = join(sentinelDir, 'textconv.sh');

    writeFileSync(extScript, `#!/bin/sh\necho ran > "${extSentinel}"\necho "EXTERNAL_DIFF_OUTPUT"\nexit 1\n`, 'utf8');
    writeFileSync(textconvScript, `#!/bin/sh\necho ran > "${textconvSentinel}"\necho "TEXTCONV_OUTPUT"\n`, 'utf8');
    chmodSync(extScript, 0o755);
    chmodSync(textconvScript, 0o755);

    runGitSync(slot.worktreePath, ['config', 'color.diff', 'always']);
    runGitSync(slot.worktreePath, ['config', 'core.quotepath', 'true']);
    runGitSync(slot.worktreePath, ['config', 'diff.external', extScript]);
    runGitSync(slot.worktreePath, ['config', 'diff.custom.textconv', textconvScript]);
    writeFileSync(join(slot.worktreePath, '.gitattributes'), '*.ts diff=custom\n', 'utf8');

    writeFileSync(join(slot.worktreePath, 'src', 'app.ts'), 'export const version = 2;\n', 'utf8');
    writeFileSync(join(slot.worktreePath, 'src', '测试文件.ts'), 'export const label = "新";\n', 'utf8');

    const res = await mgr.getSlotDiff(slot.slotId);
    expect(res.ok).toBe(true);
    expect(res.diff).toBeDefined();
    expect(res.diff!.truncated).toBe(false);
    expect(res.diff!.patch).toContain('export const version = 2;');
    expect(res.diff!.patch).toContain('src/测试文件.ts');
    expect(res.diff!.patch).not.toContain('\u001b[');
    expect(res.diff!.patch).not.toContain('EXTERNAL_DIFF_OUTPUT');
    expect(res.diff!.patch).not.toContain('TEXTCONV_OUTPUT');
    expect(existsSync(extSentinel)).toBe(false);
    expect(existsSync(textconvSentinel)).toBe(false);
  });

  it('returns ok: true with empty patch for slots with only untracked files', async () => {
    const repo = initGitRepo();
    const mgr = createManager();
    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Untracked only' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'new-untracked.ts'), 'export const n = 1;\n', 'utf8');

    const res = await mgr.getSlotDiff(slot.slotId);
    expect(res.ok).toBe(true);
    expect(res.diff?.patch).toBe('');
    expect(res.diff?.truncated).toBe(false);
    expect(res.diff?.changedFiles).toContain('src/new-untracked.ts');
  });

  it('preserves bounded truncated output when diff exceeds 8 MiB maxBuffer', async () => {
    const repo = initGitRepo();
    const mgr = createManager();
    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Large diff' })).slot!;

    // > 8 MiB tracked change to trigger ERR_CHILD_PROCESS_STDIO_MAXBUFFER in execGit
    const line = `${'x'.repeat(120)}\n`;
    const bigContent = line.repeat(75_000); // ~9.075 MiB
    writeFileSync(join(slot.worktreePath, 'src', 'app.ts'), bigContent, 'utf8');

    const res = await mgr.getSlotDiff(slot.slotId);
    expect(res.ok).toBe(true);
    expect(res.diff).toBeDefined();
    expect(res.diff!.truncated).toBe(true);
    expect(res.diff!.patch.length).toBeGreaterThan(0);
    expect(res.diff!.patch.length).toBeLessThanOrEqual(MAX_DIFF_PATCH_CHARS);
    expect(res.diff!.patch).toContain('diff --git a/src/app.ts b/src/app.ts');
  });

  it('returns git_diff_failed when maxBuffer is exceeded with no captured stdout prefix', async () => {
    const out = await collectWorktreeSlotDiff('/tmp/unused', 'main', {
      runGit: async () => ({
        ok: false,
        code: 1,
        stdout: '',
        stderr: 'stderr maxBuffer length exceeded',
        maxBufferExceeded: true,
      }),
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.errorCode).toBe('git_diff_failed');
      expect(out.error).toContain('maxBuffer');
    }
  });

  it('propagates genuine git diff failures as ok: false and HTTP 500 while keeping 404 for missing slots', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-http-slot-diff-');
    const server = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const slot = (await server.collab.slots.createSlot({ repoPath: repo, taskTitle: 'Broken diff ref' })).slot!;
    const brokenSlot = { ...slot, baseBranch: 'refs/heads/does-not-exist-base' };
    vi.spyOn(server.collab.slots, 'getSlot').mockReturnValueOnce(brokenSlot).mockReturnValueOnce(brokenSlot);
    vi.spyOn(server.collab.slots, 'inspectSlotChanges').mockResolvedValueOnce(brokenSlot).mockResolvedValueOnce(brokenSlot);

    // Direct manager call
    const direct = await server.collab.slots.getSlotDiff(slot.slotId);
    expect(direct.ok).toBe(false);
    expect(direct.errorCode).toBe('git_diff_failed');
    expect(direct.error).toBeTruthy();

    // HTTP route -> 500 git_diff_failed
    const failedRes = await fetch(`${url}/v1/collab/slots/${encodeURIComponent(slot.slotId)}/diff`);
    expect(failedRes.status).toBe(500);
    const failedJson = (await failedRes.json()) as { ok: boolean; error: string; message?: string };
    expect(failedJson.ok).toBe(false);
    expect(failedJson.error).toBe('git_diff_failed');
    expect(failedJson.message).toBeTruthy();

    // Missing slot -> 404 slot_not_found
    const missingRes = await fetch(`${url}/v1/collab/slots/slot_nonexistent_999/diff`);
    expect(missingRes.status).toBe(404);
    const missingJson = (await missingRes.json()) as { ok: boolean; error: string };
    expect(missingJson.ok).toBe(false);
    expect(missingJson.error).toBe('slot_not_found');
  });
});

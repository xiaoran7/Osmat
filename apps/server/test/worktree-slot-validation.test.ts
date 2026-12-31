/**
 * Regression tests for fail-fast worktree slot validation and isolated_worktree lease guards.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { OsmatAcpServer } from '../src/acp-server.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { CollabRuntime } from '../src/routes-collab.js';
import { tryLinkNodeModules } from '../src/worktree-git-helpers.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const closables: Array<{ close: () => void | Promise<void> }> = [];
const servers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(): string {
  const repo = makeTempDir('osmat-slot-guard-repo-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'test@osmat.dev']);
  git(['config', 'user.name', 'Osmat Test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(repo, 'package.json'), '{"name":"slot-guard-test"}\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return repo;
}

const okStreamTurn: WireStreamFn = async (req) => ({
  ok: true,
  protocolUsed: 'anthropic-messages',
  stopReason: 'end_turn',
  thinking: '',
  text: 'ok',
  resolvedModel: req.model.id,
  resolvedProvider: 'anthropic',
  ttftMs: 1,
  usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  toolCalls: [],
});

afterEach(async () => {
  for (const s of servers.splice(0)) await s.shutdown();
  for (const c of closables.splice(0)) await c.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WorktreeSlotManager.getActiveSlot and RepoArbiter lease guard', () => {
  it('returns runnable on-disk slots from getActiveSlot while preserving getSlot for closed records', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-slot-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const active = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Active Slot' })).slot!;
    expect(mgr.getActiveSlot(active.slotId)?.slotId).toBe(active.slotId);
    expect(mgr.getActiveSlot('slot_unknown')).toBeNull();

    // Remove .git pointer on disk -> no longer runnable
    const removedDotGit = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Broken Git Slot' })).slot!;
    rmSync(join(removedDotGit.worktreePath, '.git'), { force: true });
    expect(mgr.getSlot(removedDotGit.slotId)?.status).toBe('active');
    expect(mgr.getActiveSlot(removedDotGit.slotId)).toBeNull();

    // Removed slot -> getSlot still returns closed record, getActiveSlot returns null
    const removed = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Removed Slot' })).slot!;
    await mgr.removeSlot(removed.slotId);
    expect(mgr.getSlot(removed.slotId)?.status).toBe('removed');
    expect(mgr.getActiveSlot(removed.slotId)).toBeNull();
    expect(existsSync(removed.worktreePath)).toBe(false);

    // Merged slot (even when retained on disk) -> getActiveSlot returns null
    const merged = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Merged Slot' })).slot!;
    writeFileSync(join(merged.worktreePath, 'src', 'merged.ts'), 'export const m = 1;\n', 'utf8');
    expect((await mgr.mergeSlot(merged.slotId, { cleanupAfterMerge: false })).ok).toBe(true);
    expect(mgr.getSlot(merged.slotId)?.status).toBe('merged');
    expect(mgr.getActiveSlot(merged.slotId)).toBeNull();
  });

  it('rejects isolated_worktree leases in RepoArbiter.acquireLease when slotId is missing or blank', () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    closables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);

    for (const slotId of [undefined, '', '   ']) {
      const outcome = arbiter.acquireLease({
        runId: `run-${slotId ?? 'none'}`,
        repoKey,
        workspacePath: repo,
        slotId,
        mode: 'isolated_worktree',
        agentLabel: 'osmat',
        taskTitle: 'Unbacked worktree lease',
        force: true,
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe('INVALID_WORKTREE_SLOT');
    }
    expect(arbiter.listActiveLeases(repoKey)).toEqual([]);
  });
});

describe('HTTP /v1/runs/stream and CollabRuntime fail-fast slot validation', () => {
  it('rejects removed, merged, unknown, and unbacked isolated_worktree requests without recreating directories', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-http-slot-guard-');
    const server = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      streamTurnOverride: okStreamTurn,
    });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const removedSlot = (await server.collab.slots.createSlot({ repoPath: repo, taskTitle: 'To Remove' })).slot!;
    await server.collab.slots.removeSlot(removedSlot.slotId);
    expect(existsSync(removedSlot.worktreePath)).toBe(false);

    const mergedSlot = (await server.collab.slots.createSlot({ repoPath: repo, taskTitle: 'To Merge' })).slot!;
    writeFileSync(join(mergedSlot.worktreePath, 'src', 'feature.ts'), 'export const f = 1;\n', 'utf8');
    expect((await server.collab.slots.mergeSlot(mergedSlot.slotId)).ok).toBe(true);
    expect(existsSync(mergedSlot.worktreePath)).toBe(false);

    // Hold a scoped_shared lease on main repo to verify unbacked isolated_worktree cannot bypass it
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const sharedLease = server.collab.arbiter.acquireLease({
      runId: 'holder-run',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'holder',
      taskTitle: 'Main repo owner',
      writeScope: { allowGlobs: ['src/**'], allowHotspots: false },
    });
    expect(sharedLease.ok).toBe(true);

    // Direct CollabRuntime.prepareRunWorkspace checks
    for (const badInput of [
      { slotId: removedSlot.slotId },
      { slotId: mergedSlot.slotId },
      { slotId: 'slot_does_not_exist' },
      { collabMode: 'isolated_worktree' as const },
    ]) {
      const prep = server.collab.prepareRunWorkspace({
        runId: 'direct-check',
        sessionId: 'sess-check',
        workspaceRoot: repo,
        baseWorkspace: server.workspace,
        agentLabel: 'osmat',
        taskTitle: 'Bad slot check',
        ...badInput,
      });
      expect(prep.ok).toBe(false);
      expect(prep.code).toBe('INVALID_WORKTREE_SLOT');
    }

    // HTTP /v1/runs/stream checks
    const streamPost = async (extra: Record<string, unknown>) => {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Edit package.json',
          modelId: 'anthropic/claude-opus-4-6',
          executionPlane: 'phone-direct-api',
          disableApprovals: true,
          ...extra,
        }),
      });
      return res.text();
    };

    expect(await streamPost({ slotId: removedSlot.slotId })).toContain('INVALID_WORKTREE_SLOT');
    expect(existsSync(removedSlot.worktreePath)).toBe(false);

    expect(await streamPost({ slotId: mergedSlot.slotId })).toContain('INVALID_WORKTREE_SLOT');
    expect(existsSync(mergedSlot.worktreePath)).toBe(false);

    expect(await streamPost({ slotId: 'slot_unknown_123' })).toContain('INVALID_WORKTREE_SLOT');
    expect(await streamPost({ collabMode: 'isolated_worktree' })).toContain('INVALID_WORKTREE_SLOT');

    // Only the original holder lease should exist
    expect(server.collab.arbiter.listActiveLeases(repoKey).map((l) => l.runId)).toEqual(['holder-run']);

    // Valid active slot succeeds in isolated_worktree mode
    const activeSlot = (await server.collab.slots.createSlot({ repoPath: repo, taskTitle: 'Valid Active' })).slot!;
    const okSse = await streamPost({ slotId: activeSlot.slotId, collabMode: 'isolated_worktree' });
    expect(okSse).not.toContain('INVALID_WORKTREE_SLOT');
    expect(okSse).toContain('run_done');
  });
});

describe('ACP session/prompt slot forwarding and fail-fast validation', () => {
  it('rejects unbacked isolated_worktree and closed/unknown slotIds with -32602, and runs valid slots in their worktree', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-acp-slot-guard-');
    const server = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(server);

    const removedSlot = (await server.collab.slots.createSlot({ repoPath: repo, taskTitle: 'ACP Removed' })).slot!;
    await server.collab.slots.removeSlot(removedSlot.slotId);
    expect(existsSync(removedSlot.worktreePath)).toBe(false);

    const activeSlot = (await server.collab.slots.createSlot({ repoPath: repo, taskTitle: 'ACP Active' })).slot!;

    let writeAttempted = false;
    const writeStreamTurn: WireStreamFn = async (req) => {
      const done = req.messages.some((m) => m.role === 'tool_result');
      if (!done) writeAttempted = true;
      const input = { path: 'src/acp-isolated.ts', content: 'export const acpIsolated = true;\n' };
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: done ? 'end_turn' : 'tool_use',
        thinking: '',
        text: done ? 'written' : '',
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 1,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        toolCalls: done ? [] : [{ name: 'write_file', id: 'w1', input, inputJson: JSON.stringify(input) }],
      };
    };

    const acp = new OsmatAcpServer(undefined, { dataDir, streamTurn: writeStreamTurn });
    closables.push({ close: () => acp.dispose() });
    const createdMain = await acp.handleRpcLine(JSON.stringify({ id: 1, method: 'session/new', params: { cwd: repo } }));
    const mainSessionId = JSON.parse(createdMain[0]!).result.sessionId as string;

    // Unbacked isolated_worktree on main repo -> JSON-RPC -32602
    const unbackedOut = await acp.handleRpcLine(JSON.stringify({
      id: 2,
      method: 'session/prompt',
      params: { sessionId: mainSessionId, prompt: 'Edit file', collabMode: 'isolated_worktree' },
    }));
    const unbackedResp = JSON.parse(unbackedOut.at(-1)!);
    expect(unbackedResp.error?.code).toBe(-32602);
    expect(unbackedResp.error?.message).toContain('INVALID_WORKTREE_SLOT');
    expect(writeAttempted).toBe(false);

    // Removed slotId -> JSON-RPC -32602 and no ghost directory recreated
    const removedOut = await acp.handleRpcLine(JSON.stringify({
      id: 3,
      method: 'session/prompt',
      params: { sessionId: mainSessionId, prompt: 'Edit file', slotId: removedSlot.slotId },
    }));
    const removedResp = JSON.parse(removedOut.at(-1)!);
    expect(removedResp.error?.code).toBe(-32602);
    expect(removedResp.error?.message).toContain('INVALID_WORKTREE_SLOT');
    expect(existsSync(removedSlot.worktreePath)).toBe(false);

    // Unknown slotId -> JSON-RPC -32602
    const unknownOut = await acp.handleRpcLine(JSON.stringify({
      id: 4,
      method: 'session/prompt',
      params: { sessionId: mainSessionId, prompt: 'Edit file', slotId: 'slot_missing' },
    }));
    expect(JSON.parse(unknownOut.at(-1)!).error?.code).toBe(-32602);

    // Valid active slotId from main-repo session -> succeeds and writes inside worktree, NOT main repo
    const validBySlotOut = await acp.handleRpcLine(JSON.stringify({
      id: 5,
      method: 'session/prompt',
      params: { sessionId: mainSessionId, prompt: 'Write file', slotId: activeSlot.slotId, collabMode: 'isolated_worktree' },
    }));
    const validBySlotResp = JSON.parse(validBySlotOut.at(-1)!);
    expect(validBySlotResp.error).toBeUndefined();
    expect(validBySlotResp.result?.stopReason).toBe('end_turn');
    expect(existsSync(join(activeSlot.worktreePath, 'src', 'acp-isolated.ts'))).toBe(true);
    expect(readFileSync(join(activeSlot.worktreePath, 'src', 'acp-isolated.ts'), 'utf8')).toContain('acpIsolated = true');
    expect(existsSync(join(repo, 'src', 'acp-isolated.ts'))).toBe(false);

    // Valid active worktree cwd without explicit slotId -> succeeds in isolated_worktree mode
    const createdWt = await acp.handleRpcLine(JSON.stringify({ id: 6, method: 'session/new', params: { cwd: activeSlot.worktreePath } }));
    const wtSessionId = JSON.parse(createdWt[0]!).result.sessionId as string;
    const validByCwdOut = await acp.handleRpcLine(JSON.stringify({
      id: 7,
      method: 'session/prompt',
      params: { sessionId: wtSessionId, prompt: 'Write again', collabMode: 'isolated_worktree' },
    }));
    const validByCwdResp = JSON.parse(validByCwdOut.at(-1)!);
    expect(validByCwdResp.error).toBeUndefined();
    expect(validByCwdResp.result?.stopReason).toBe('end_turn');
  });
});

describe('WorktreeSlotManager merge persistence and contained rmSync fallback', () => {
  it('persists merged status and releases lease before cleanup failure, blocking duplicate mergeSlot retries', async () => {
    const repo = initGitRepo();
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-slot-merge-fail-');
    let failCleanup = true;
    const mgr = new WorktreeSlotManager({
      arbiter,
      worktreesRoot,
      onBeforeRemoveSlot: () => {
        if (failCleanup) throw new Error('EBUSY: transient file lock');
      },
    });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Locked Cleanup', ownerRunId: 'run-locked' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'locked.ts'), 'export const locked = true;\n', 'utf8');
    expect(arbiter.getLease('run-locked')).toBeTruthy();

    const firstMerge = await mgr.mergeSlot(slot.slotId);
    expect(firstMerge.ok).toBe(false);
    expect(firstMerge.code).toBe('SLOT_CLEANUP_FAILED');
    expect(firstMerge.mergedCommit).toBeTruthy();
    expect(firstMerge.cleanedUp).toBe(false);
    expect(existsSync(join(repo, 'src', 'locked.ts'))).toBe(true);

    const afterFail = mgr.getSlot(slot.slotId);
    expect(afterFail?.status).toBe('merged');
    expect(afterFail?.lastError).toContain('EBUSY');
    expect(afterFail?.conflictFiles).toBeUndefined();
    expect(afterFail?.conflictIntents).toBeUndefined();
    expect(mgr.listSlots(repoKey, false).map((s) => s.slotId)).toEqual([slot.slotId]);
    expect(arbiter.getLease('run-locked')).toBeNull();

    // Retry of mergeSlot with cleanupAfterMerge=false fails fast with ALREADY_MERGED,
    // while default mergeSlot retries cleanup without duplicating the merge commit
    const noCleanupRetry = await mgr.mergeSlot(slot.slotId, { cleanupAfterMerge: false });
    expect(noCleanupRetry).toMatchObject({ ok: false, code: 'ALREADY_MERGED', cleanedUp: false });
    const secondMerge = await mgr.mergeSlot(slot.slotId);
    expect(secondMerge).toMatchObject({ ok: false, code: 'SLOT_CLEANUP_FAILED', cleanedUp: false });

    // Subsequent removeSlot once lock clears succeeds and clears lastError while keeping merged status
    failCleanup = false;
    expect(await mgr.removeSlot(slot.slotId)).toEqual({ ok: true });
    expect(existsSync(slot.worktreePath)).toBe(false);
    const finalized = mgr.getSlot(slot.slotId);
    expect(finalized?.status).toBe('merged');
    expect(finalized?.lastError).toBeUndefined();
    expect(mgr.listSlots(repoKey, false)).toEqual([]);
  });

  it('keeps merged status and skips restoreSlotLink when removeSlot fails on a retained merged slot', async () => {
    const repo = initGitRepo();
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n', 'utf8');
    writeFileSync(join(repo, 'package-lock.json'), '{"v":1}\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'add lockfile']);
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'sentinel'), 'keep', 'utf8');

    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-slot-retained-fail-');
    let failRemove = false;
    const mgr = new WorktreeSlotManager({
      arbiter,
      worktreesRoot,
      onBeforeRemoveSlot: (wtPath) => {
        if (failRemove) {
          rmSync(join(wtPath, 'node_modules'), { recursive: true, force: true });
          throw new Error('EPERM: locked directory');
        }
      },
    });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Retained Merged', ownerRunId: 'run-retained' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'retained.ts'), 'export const r = 1;\n', 'utf8');
    expect((await mgr.mergeSlot(slot.slotId, { cleanupAfterMerge: false })).ok).toBe(true);
    expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');

    failRemove = true;
    const res = await mgr.removeSlot(slot.slotId);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('EPERM');
    expect(res.error).not.toContain('Failed to restore node_modules link');
    expect(existsSync(join(slot.worktreePath, 'node_modules'))).toBe(false);
    expect(existsSync(join(repo, 'node_modules', 'sentinel'))).toBe(true);

    const after = mgr.getSlot(slot.slotId);
    expect(after?.status).toBe('merged');
    expect(after?.lastError).toContain('EPERM');
  });

  it('removes slots with missing or corrupt .git via contained rmSync fallback in removeSlot and mergeSlot', async () => {
    const repo = initGitRepo();
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n', 'utf8');
    writeFileSync(join(repo, 'package-lock.json'), '{"v":1}\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'add lockfile']);
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'sentinel'), 'keep', 'utf8');

    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-slot-fallback-');
    let corruptOnTeardown = false;
    const mgr = new WorktreeSlotManager({
      arbiter,
      worktreesRoot,
      onBeforeRemoveSlot: (wtPath) => {
        if (corruptOnTeardown) {
          const dotGit = join(wtPath, '.git');
          rmSync(dotGit, { force: true });
          writeFileSync(dotGit, 'gitdir: /nonexistent/corrupt\n', 'utf8');
        }
      },
    });
    closables.push(arbiter, mgr);

    // 1. removeSlot with deleted .git pointer
    const broken = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Broken DotGit', ownerRunId: 'run-broken' })).slot!;
    rmSync(join(broken.worktreePath, '.git'), { force: true });
    expect(await mgr.removeSlot(broken.slotId)).toEqual({ ok: true });
    expect(existsSync(broken.worktreePath)).toBe(false);
    expect(existsSync(join(repo, 'node_modules', 'sentinel'))).toBe(true);
    expect(git(['worktree', 'list', '--porcelain'])).not.toContain(broken.slotId);
    expect(git(['branch', '--list', broken.branchName]).trim()).toBe('');
    expect(arbiter.getLease('run-broken')).toBeNull();
    expect(mgr.getSlot(broken.slotId)).toMatchObject({ status: 'removed' });
    expect(mgr.getSlot(broken.slotId)?.lastError).toBeUndefined();

    // 2. mergeSlot when .git becomes corrupt before teardown
    const merged = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Corrupt On Merge Cleanup', ownerRunId: 'run-corrupt' })).slot!;
    writeFileSync(join(merged.worktreePath, 'src', 'corrupt-ok.ts'), 'export const ok = true;\n', 'utf8');
    corruptOnTeardown = true;
    const mergeRes = await mgr.mergeSlot(merged.slotId);
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.cleanedUp).toBe(true);
    expect(existsSync(merged.worktreePath)).toBe(false);
    expect(existsSync(join(repo, 'src', 'corrupt-ok.ts'))).toBe(true);
    expect(existsSync(join(repo, 'node_modules', 'sentinel'))).toBe(true);
    expect(git(['worktree', 'list', '--porcelain'])).not.toContain(merged.slotId);
    expect(git(['branch', '--list', merged.branchName]).trim()).toBe('');
    expect(arbiter.getLease('run-corrupt')).toBeNull();
    expect(mgr.getSlot(merged.slotId)?.status).toBe('merged');
    expect(mgr.getSlot(merged.slotId)?.lastError).toBeUndefined();
  });

  it('refuses rmSync fallback for worktreesRoot itself, escaping symlinks, and outside paths', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-slot-contain-data-');
    const worktreesRoot = makeTempDir('osmat-slot-contain-wt-');
    const outsideDir = makeTempDir('osmat-slot-outside-');
    writeFileSync(join(outsideDir, 'keep.txt'), 'do-not-delete', 'utf8');
    writeFileSync(join(worktreesRoot, 'root-keep.txt'), 'do-not-delete', 'utf8');

    const directSymlink = join(worktreesRoot, 'escape-link');
    symlinkSync(outsideDir, directSymlink, process.platform === 'win32' ? 'junction' : 'dir');
    const nestedOutside = join(outsideDir, 'nested');
    mkdirSync(nestedOutside, { recursive: true });
    writeFileSync(join(nestedOutside, 'keep.txt'), 'do-not-delete', 'utf8');

    const arbiter = new RepoArbiter();
    const mgr = new WorktreeSlotManager({ dataDir, arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const rewriteSlotPath = (slotId: string, newPath: string) => {
      const db = new DatabaseSync(mgr.dbPath);
      try {
        db.prepare('UPDATE worktree_slots SET worktree_path = ? WHERE slot_id = ?').run(newPath, slotId);
      } finally {
        db.close();
      }
    };

    const dangerousTargets = [
      worktreesRoot,
      directSymlink,
      join(directSymlink, 'nested'),
      outsideDir,
    ];

    for (const [idx, targetPath] of dangerousTargets.entries()) {
      const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: `Guard ${idx}` })).slot!;
      const realWorktree = slot.worktreePath;
      rewriteSlotPath(slot.slotId, targetPath);

      const res = await mgr.removeSlot(slot.slotId);
      expect(res.ok, `target=${targetPath}`).toBe(false);
      expect(existsSync(join(outsideDir, 'keep.txt'))).toBe(true);
      expect(existsSync(join(nestedOutside, 'keep.txt'))).toBe(true);
      expect(existsSync(join(worktreesRoot, 'root-keep.txt'))).toBe(true);

      // Restore original worktree path so temp cleanup is tidy
      rewriteSlotPath(slot.slotId, realWorktree);
      expect((await mgr.removeSlot(slot.slotId)).ok).toBe(true);
    }
  });

  it('refuses to remove a locked git worktree and preserves sentinel files and lock metadata until unlocked', async () => {
    const repo = initGitRepo();
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n', 'utf8');
    writeFileSync(join(repo, 'package-lock.json'), '{"v":1}\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'add lockfile']);
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'sentinel'), 'keep-main', 'utf8');

    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-slot-locked-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Locked Slot', ownerRunId: 'run-locked-wt' })).slot!;
    expect(slot.linkedNodeModules).toBe(true);
    expect(existsSync(join(slot.worktreePath, 'node_modules', 'sentinel'))).toBe(true);
    const sentinelFile = join(slot.worktreePath, 'uncommitted-sentinel.txt');
    writeFileSync(sentinelFile, 'must-not-be-deleted', 'utf8');
    git(['worktree', 'lock', '--reason', 'active external session', slot.worktreePath]);

    const res = await mgr.removeSlot(slot.slotId);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('locked');
    expect(res.error).toContain('active external session');
    expect(existsSync(slot.worktreePath)).toBe(true);
    expect(readFileSync(sentinelFile, 'utf8')).toBe('must-not-be-deleted');
    expect(existsSync(join(slot.worktreePath, 'node_modules', 'sentinel'))).toBe(true);
    expect(git(['worktree', 'list', '--porcelain'])).toContain('locked active external session');
    expect(git(['branch', '--list', slot.branchName])).toContain(slot.branchName);
    expect(arbiter.getLease('run-locked-wt')).toBeTruthy();
    expect(mgr.getSlot(slot.slotId)?.status).toBe('error');

    // Unlocking allows normal removal to succeed and clean up metadata, branch, and lease
    git(['worktree', 'unlock', slot.worktreePath]);
    expect(await mgr.removeSlot(slot.slotId)).toEqual({ ok: true });
    expect(existsSync(slot.worktreePath)).toBe(false);
    expect(git(['worktree', 'list', '--porcelain'])).not.toContain(slot.slotId);
    expect(git(['branch', '--list', slot.branchName]).trim()).toBe('');
    expect(arbiter.getLease('run-locked-wt')).toBeNull();
    expect(mgr.getSlot(slot.slotId)?.status).toBe('removed');
  });

  it('links node_modules when lockfile differs only by CRLF vs LF line endings and skips when content diverges', () => {
    const mainDir = makeTempDir('osmat-nm-crlf-main-');
    const sameContentSlot = makeTempDir('osmat-nm-crlf-same-');
    const divergedSlot = makeTempDir('osmat-nm-crlf-diff-');

    mkdirSync(join(mainDir, 'node_modules'), { recursive: true });
    writeFileSync(join(mainDir, 'node_modules', 'sentinel'), 'keep-main', 'utf8');
    writeFileSync(join(mainDir, 'package-lock.json'), '{\n  "v": 1\n}\n', 'utf8');

    // Windows core.autocrlf=true checks out CRLF in worktree while main repo may have LF
    writeFileSync(join(sameContentSlot, 'package-lock.json'), '{\r\n  "v": 1\r\n}\r\n', 'utf8');
    expect(tryLinkNodeModules(mainDir, sameContentSlot)).toBe(true);
    expect(existsSync(join(sameContentSlot, 'node_modules', 'sentinel'))).toBe(true);

    // Genuinely different lockfile content must still refuse to link
    writeFileSync(join(divergedSlot, 'package-lock.json'), '{\r\n  "v": 2\r\n}\r\n', 'utf8');
    expect(tryLinkNodeModules(mainDir, divergedSlot)).toBe(false);
    expect(existsSync(join(divergedSlot, 'node_modules'))).toBe(false);
  });

  it('matches canonicalized symlink paths in findSlotByWorktreePath, resolveAuthorizedWorkspace, and resolveRunWorkspaceTarget', async () => {
    const repo = initGitRepo();
    const aliasBase = makeTempDir('osmat-slot-symlink-alias-');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    const realWorktreesRoot = makeTempDir('osmat-slot-real-wt-');
    const symlinkWorktreesRoot = join(aliasBase, 'wt-link');
    symlinkSync(realWorktreesRoot, symlinkWorktreesRoot, linkType);

    const repoAlias = join(aliasBase, 'repo-link');
    symlinkSync(repo, repoAlias, linkType);

    const unrelatedDir = makeTempDir('osmat-slot-unrelated-');
    const workspace = new NodeWorkspaceOperations(repo);
    const collab = new CollabRuntime({ workspace, worktreesRoot: symlinkWorktreesRoot });
    closables.push(collab);

    const created = await collab.slots.createSlot({ repoPath: repo, taskTitle: 'Symlink Slot' });
    expect(created.ok).toBe(true);
    const slot = created.slot!;
    const canonicalSlotPath = realpathSync.native(slot.worktreePath);
    expect(canonicalSlotPath).not.toBe(slot.worktreePath);

    // 1. findSlotByWorktreePath matches both canonical realpath and symlinked path, and handles missing paths safely
    expect(collab.slots.findSlotByWorktreePath(canonicalSlotPath)?.slotId).toBe(slot.slotId);
    expect(collab.slots.findSlotByWorktreePath(slot.worktreePath)?.slotId).toBe(slot.slotId);
    expect(collab.slots.findSlotByWorktreePath(join(realWorktreesRoot, 'does-not-exist'))).toBeNull();

    // 2. resolveAuthorizedWorkspace matches canonicalized default workspace and symlinked slot path
    expect(collab.resolveAuthorizedWorkspace(repoAlias)).toBe(workspace.rootDir);
    expect(collab.resolveAuthorizedWorkspace(realpathSync.native(repo))).toBe(workspace.rootDir);
    expect(collab.resolveAuthorizedWorkspace(canonicalSlotPath)).toBe(slot.worktreePath);
    expect(collab.resolveAuthorizedWorkspace(unrelatedDir)).toBeNull();

    // 3. resolveRunWorkspaceTarget binds isolated_worktree and default runs via canonicalized worktree path
    const isolatedTarget = collab.resolveRunWorkspaceTarget({
      workspaceRoot: canonicalSlotPath,
      collabMode: 'isolated_worktree',
    });
    expect(isolatedTarget.ok).toBe(true);
    if (isolatedTarget.ok) {
      expect(isolatedTarget.effectiveRoot).toBe(slot.worktreePath);
      expect(isolatedTarget.matchedSlot?.slotId).toBe(slot.slotId);
    }

    const defaultTarget = collab.resolveRunWorkspaceTarget({
      workspaceRoot: canonicalSlotPath,
    });
    expect(defaultTarget.ok).toBe(true);
    if (defaultTarget.ok) {
      expect(defaultTarget.effectiveRoot).toBe(slot.worktreePath);
      expect(defaultTarget.matchedSlot?.slotId).toBe(slot.slotId);
    }

    // Symlinked main repo is still rejected in isolated_worktree mode without a slotId
    const mainRepoTarget = collab.resolveRunWorkspaceTarget({
      workspaceRoot: repoAlias,
      collabMode: 'isolated_worktree',
    });
    expect(mainRepoTarget.ok).toBe(false);
    if (!mainRepoTarget.ok) {
      expect(mainRepoTarget.code).toBe('INVALID_WORKTREE_SLOT');
    }
  });
});

describe('Worktree include gitignore guard and copiedIncludes merge filter', () => {
  it('skips unignored .env and .worktreeinclude files on slot creation', async () => {
    const repo = initGitRepo();
    writeFileSync(join(repo, '.env'), 'UNIGNORED_SECRET=1\n', 'utf8');
    writeFileSync(join(repo, '.env.local'), 'UNIGNORED_LOCAL=1\n', 'utf8');
    writeFileSync(join(repo, 'local-secret.txt'), 'TOP_SECRET=1\n', 'utf8');
    writeFileSync(join(repo, '.worktreeinclude'), '.env\nlocal-secret.txt\n', 'utf8');

    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-inc-unignored-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const created = await mgr.createSlot({ repoPath: repo, taskTitle: 'Unignored Include Skip' });
    expect(created.ok).toBe(true);
    const slot = created.slot!;
    expect(slot.copiedIncludes).toEqual([]);
    expect(existsSync(join(slot.worktreePath, '.env'))).toBe(false);
    expect(existsSync(join(slot.worktreePath, '.env.local'))).toBe(false);
    expect(existsSync(join(slot.worktreePath, 'local-secret.txt'))).toBe(false);

    // Also verify default include files (without .worktreeinclude) fail closed when not gitignored
    rmSync(join(repo, '.worktreeinclude'), { force: true });
    const createdDefault = await mgr.createSlot({ repoPath: repo, taskTitle: 'Unignored Default Skip' });
    expect(createdDefault.ok).toBe(true);
    expect(createdDefault.slot!.copiedIncludes).toEqual([]);
    expect(existsSync(join(createdDefault.slot!.worktreePath, '.env'))).toBe(false);
    expect(existsSync(join(createdDefault.slot!.worktreePath, '.env.local'))).toBe(false);
  });

  it('copies gitignored include files while skipping unignored siblings and never commits them on merge', async () => {
    const repo = initGitRepo();
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
    writeFileSync(join(repo, '.gitignore'), '.env\nconfig/local.env\n', 'utf8');
    writeFileSync(join(repo, '.worktreeinclude'), '.env\nconfig/local.env\nconfig/unignored.env\n', 'utf8');
    git(['add', '.gitignore', '.worktreeinclude']);
    git(['commit', '-m', 'chore: add gitignore and worktreeinclude']);

    writeFileSync(join(repo, '.env'), 'API_KEY=ignored-secret\n', 'utf8');
    mkdirSync(join(repo, 'config'), { recursive: true });
    writeFileSync(join(repo, 'config', 'local.env'), 'LOCAL_KEY=ignored-nested\n', 'utf8');
    writeFileSync(join(repo, 'config', 'unignored.env'), 'SHOULD_NOT_COPY=1\n', 'utf8');

    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-inc-ignored-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Ignored Include Merge' })).slot!;
    expect(slot.copiedIncludes).toEqual(['.env', 'config/local.env']);
    expect(readFileSync(join(slot.worktreePath, '.env'), 'utf8')).toBe('API_KEY=ignored-secret\n');
    expect(readFileSync(join(slot.worktreePath, 'config', 'local.env'), 'utf8')).toBe('LOCAL_KEY=ignored-nested\n');
    expect(existsSync(join(slot.worktreePath, 'config', 'unignored.env'))).toBe(false);
    rmSync(join(repo, 'config', 'unignored.env'), { force: true });

    writeFileSync(join(slot.worktreePath, 'src', 'feature.ts'), 'export const feature = 1;\n', 'utf8');
    const inspected = await mgr.inspectSlotChanges(slot);
    expect(inspected.changedFiles).toEqual(['src/feature.ts']);

    const merged = await mgr.mergeSlot(slot.slotId);
    expect(merged.ok).toBe(true);
    const trackedFiles = git(['ls-files']).split(/\r?\n/).filter(Boolean);
    expect(trackedFiles).toContain('src/feature.ts');
    expect(trackedFiles).not.toContain('.env');
    expect(trackedFiles).not.toContain('config/local.env');
    expect(trackedFiles).not.toContain('config/unignored.env');
  });

  it('excludes pre-recorded slot.copiedIncludes from probeSlotChanges and commitAndMerge even when unignored', async () => {
    const repo = initGitRepo();
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
    const dataDir = makeTempDir('osmat-inc-legacy-data-');
    const worktreesRoot = makeTempDir('osmat-inc-legacy-wt-');
    const arbiter = new RepoArbiter();
    const mgr = new WorktreeSlotManager({ dataDir, arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Legacy Copied Includes' })).slot!;
    // Simulate a legacy SQLite slot record created before the gitignore guard (or after .gitignore changed)
    writeFileSync(join(slot.worktreePath, '.env'), 'LEGACY_SECRET=must-never-commit\n', 'utf8');
    const db = new DatabaseSync(mgr.dbPath);
    try {
      db.prepare('UPDATE worktree_slots SET copied_includes_json = ? WHERE slot_id = ?')
        .run(JSON.stringify(['.env']), slot.slotId);
    } finally {
      db.close();
    }

    const legacySlot = mgr.getSlot(slot.slotId)!;
    expect(legacySlot.copiedIncludes).toEqual(['.env']);

    // Only the legacy copied include exists -> probe reports clean, merge commits nothing
    const cleanProbe = await mgr.inspectSlotChanges(legacySlot);
    expect(cleanProbe.changedFiles).toEqual([]);

    // Adding a real code change must stage and merge only the code change, never .env
    writeFileSync(join(slot.worktreePath, 'src', 'real-change.ts'), 'export const ok = true;\n', 'utf8');
    const dirtyProbe = await mgr.inspectSlotChanges(legacySlot);
    expect(dirtyProbe.changedFiles).toEqual(['src/real-change.ts']);

    const merged = await mgr.mergeSlot(slot.slotId);
    expect(merged.ok).toBe(true);
    expect(existsSync(join(repo, 'src', 'real-change.ts'))).toBe(true);
    expect(existsSync(join(repo, '.env'))).toBe(false);
    const trackedFiles = git(['ls-files']).split(/\r?\n/).filter(Boolean);
    expect(trackedFiles).toContain('src/real-change.ts');
    expect(trackedFiles).not.toContain('.env');
  });
});

/**
 * Main-Repo Git State, Detached-HEAD Base Verification & Safe Abort Helpers (`worktree-merge-helpers.ts`).
 * Author: Tanner
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execGit, IN_PROGRESS_GIT_MARKERS } from './worktree-git-helpers.js';

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

export type MainRepoGitStateCheck =
  | { ok: true }
  | { ok: false; code: 'MAIN_GIT_OPERATION_IN_PROGRESS' | 'MERGE_FAILED'; error: string };

export type MainBaseMatchCheck =
  | { ok: true }
  | { ok: false; code: 'MAIN_BRANCH_MISMATCH'; error: string };

export async function verifyMainRepoGitState(
  mainRepoPath: string,
): Promise<MainRepoGitStateCheck> {
  const gitDirRes = await execGit(mainRepoPath, ['rev-parse', '--git-dir']);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    throw new Error(gitDirRes.stderr.trim() || 'Failed to resolve main repository gitdir.');
  }
  const gitDir = resolve(mainRepoPath, gitDirRes.stdout.trim());
  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    if (existsSync(join(gitDir, marker))) {
      return {
        ok: false,
        code: 'MAIN_GIT_OPERATION_IN_PROGRESS',
        error: `Main repository has an in-progress Git operation (${marker}). Finish or abort it before merging.`,
      };
    }
  }
  // Git can leave MERGE_HEAD behind if the index is locked and the abort also fails.
  if (existsSync(join(gitDir, 'index.lock'))) {
    return { ok: false, code: 'MERGE_FAILED', error: 'Main repository index.lock exists. Retry when the index is available.' };
  }
  return { ok: true };
}

export async function verifyMainBaseMatch(
  mainRepoPath: string,
  baseBranch: string | undefined,
): Promise<MainBaseMatchCheck> {
  const mainBranchRes = await execGit(mainRepoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!mainBranchRes.ok) throw new Error(mainBranchRes.stderr.trim());
  const currentMainBranch = mainBranchRes.stdout.trim();
  if (!baseBranch || !currentMainBranch || currentMainBranch === baseBranch) {
    return { ok: true };
  }
  if (currentMainBranch === 'HEAD' && FULL_COMMIT_SHA_RE.test(baseBranch)) {
    const headShaRes = await execGit(mainRepoPath, ['rev-parse', 'HEAD']);
    if (!headShaRes.ok) throw new Error(headShaRes.stderr.trim());
    const currentHeadSha = headShaRes.stdout.trim();
    if (currentHeadSha.toLowerCase() === baseBranch.toLowerCase()) {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'MAIN_BRANCH_MISMATCH',
      error: `Main repository detached HEAD is at "${currentHeadSha}" instead of "${baseBranch}". Checkout "${baseBranch}" before merging.`,
    };
  }
  return {
    ok: false,
    code: 'MAIN_BRANCH_MISMATCH',
    error: `Main repository is currently on "${currentMainBranch}" instead of "${baseBranch}". Switch back before merging.`,
  };
}

export async function safeAbortGitOperation(
  repoPath: string,
  operation: 'merge' | 'rebase',
  originalStderr: string,
): Promise<{ aborted: boolean }> {
  const gitDirRes = await execGit(repoPath, ['rev-parse', '--git-dir']);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    return { aborted: false };
  }
  const gitDir = resolve(repoPath, gitDirRes.stdout.trim());
  const markers = operation === 'merge' ? ['MERGE_HEAD'] : ['rebase-merge', 'rebase-apply'];
  if (!markers.some((marker) => existsSync(join(gitDir, marker)))) {
    return { aborted: false };
  }
  const abortRes = await execGit(repoPath, [operation, '--abort']);
  if (!abortRes.ok) {
    throw new Error([originalStderr.trim(), abortRes.stderr.trim()].filter(Boolean).join(' '));
  }
  return { aborted: true };
}

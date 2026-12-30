/**
 * Worktree Creation, Targeted Prune-on-Stale-Error Retry, and Failure Rollback Helpers (`worktree-create-helpers.ts`).
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { WorktreeSlotRecord } from '@osmat/protocol';
import {
  execGit,
  removeWorktreeDirectory,
  sanitizeBranchSlug,
  tryLinkNodeModules,
  type GitExecResult,
} from './worktree-git-helpers.js';
import { copyGitIgnoredWorktreeIncludes } from './worktree-include-guard.js';

export interface CreateWorktreeSlotInput {
  repoPath: string;
  taskTitle: string;
  intentSummary?: string;
  baseBranch?: string;
  ownerRunId?: string;
  ownerSessionId?: string;
  agentId?: string;
  linkNodeModules?: boolean;
}

interface PreparedWorktreeSlotTarget {
  baseBranch: string;
  slotId: string;
  taskTitle: string;
  intentSummary: string;
  branchName: string;
  worktreePath: string;
}

export type WorktreePreflightErrorCode =
  | 'INVALID_BASE_BRANCH'
  | 'BASE_BRANCH_NOT_FOUND'
  | 'SLOT_BRANCH_NAMESPACE_CONFLICT';

export type PrepareWorktreeSlotResult =
  | { ok: true; target: PreparedWorktreeSlotTarget }
  | { ok: false; code: WorktreePreflightErrorCode; error: string };

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const WHITESPACE_OR_CONTROL_RE = /[\s\x00-\x1f\x7f]/;

const STALE_WORKTREE_ADD_ERROR_RE =
  /already registered worktree|missing but already registered|gitdir file points to non-existent|use '[^']*prune'|\bworktree prune\b|\bprunable\b/i;

function isStaleWorktreeAddError(output: string): boolean {
  return STALE_WORKTREE_ADD_ERROR_RE.test(output);
}

export interface AddWorktreeBranchResult extends GitExecResult {
  createdBranchCommit?: string;
}

async function resolveGitRefCommit(mainRepoPath: string, ref: string): Promise<string | null> {
  if (!ref || ref.startsWith('-')) return null;
  const res = await execGit(mainRepoPath, ['rev-parse', '--verify', '--quiet', ref]);
  if (!res.ok) return null;
  const sha = res.stdout.trim();
  return sha || null;
}

async function gitRefExists(repoRoot: string, fullRef: string): Promise<boolean> {
  const res = await execGit(repoRoot, ['show-ref', '--verify', '--quiet', '--', fullRef]);
  return res.ok;
}

async function resolveAndValidateBaseBranch(
  repoRoot: string,
  headCommit: string,
  rawBaseBranch: string | undefined,
): Promise<{ ok: true; baseBranch: string } | { ok: false; code: WorktreePreflightErrorCode; error: string }> {
  if (rawBaseBranch === undefined || rawBaseBranch === '') {
    const head = await execGit(repoRoot, ['symbolic-ref', '--quiet', 'HEAD']);
    if (!head.ok) return { ok: true, baseBranch: headCommit };
    rawBaseBranch = head.stdout.trim().replace(/^refs\/heads\//, '');
  }

  if (rawBaseBranch.startsWith('-')) {
    return {
      ok: false,
      code: 'INVALID_BASE_BRANCH',
      error: `Invalid baseBranch "${rawBaseBranch}": branch name cannot start with "-". Provide an existing local branch name or 40-character commit SHA.`,
    };
  }
  if (WHITESPACE_OR_CONTROL_RE.test(rawBaseBranch)) {
    return {
      ok: false,
      code: 'INVALID_BASE_BRANCH',
      error: `Invalid baseBranch "${rawBaseBranch}": whitespace and control characters are not allowed. Provide an existing local branch name or 40-character commit SHA.`,
    };
  }
  if (FULL_COMMIT_SHA_RE.test(rawBaseBranch)) {
    const resolvedCommit = await resolveGitRefCommit(repoRoot, `${rawBaseBranch}^{commit}`);
    if (!resolvedCommit) {
      return {
        ok: false,
        code: 'BASE_BRANCH_NOT_FOUND',
        error: `Base commit "${rawBaseBranch}" was not found in this repository.`,
      };
    }
    return { ok: true, baseBranch: resolvedCommit };
  }
  if (rawBaseBranch.startsWith('refs/') || rawBaseBranch === 'HEAD' || rawBaseBranch === '@') {
    return {
      ok: false,
      code: 'INVALID_BASE_BRANCH',
      error: `Invalid baseBranch "${rawBaseBranch}": must be a local branch name or 40-character commit SHA, not a full or symbolic ref.`,
    };
  }

  const formatCheck = await execGit(repoRoot, ['check-ref-format', `refs/heads/${rawBaseBranch}`]);
  if (!formatCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_BASE_BRANCH',
      error: `Invalid baseBranch "${rawBaseBranch}": not a valid Git branch name. Provide an existing local branch name or 40-character commit SHA.`,
    };
  }

  if (await gitRefExists(repoRoot, `refs/heads/${rawBaseBranch}`)) {
    if (await gitRefExists(repoRoot, `refs/tags/${rawBaseBranch}`)) {
      return {
        ok: false,
        code: 'INVALID_BASE_BRANCH',
        error: `Base branch "${rawBaseBranch}" also names a tag. Provide an explicit 40-character commit SHA.`,
      };
    }
    return { ok: true, baseBranch: rawBaseBranch };
  }
  if (await gitRefExists(repoRoot, `refs/remotes/${rawBaseBranch}`)) {
    return {
      ok: false,
      code: 'INVALID_BASE_BRANCH',
      error: `Base ref "${rawBaseBranch}" is a remote-tracking ref, not a local branch. Provide an existing local branch name or 40-character commit SHA.`,
    };
  }
  if (await gitRefExists(repoRoot, `refs/tags/${rawBaseBranch}`)) {
    return {
      ok: false,
      code: 'INVALID_BASE_BRANCH',
      error: `Base ref "${rawBaseBranch}" is a tag, not a local branch. Provide an existing local branch name or 40-character commit SHA.`,
    };
  }

  return {
    ok: false,
    code: 'BASE_BRANCH_NOT_FOUND',
    error: `Local base branch "${rawBaseBranch}" was not found. Provide an existing local branch name or 40-character commit SHA.`,
  };
}

async function checkSlotBranchNamespaceConflict(
  repoRoot: string,
  branchName: string,
): Promise<{ ok: true } | { ok: false; code: 'SLOT_BRANCH_NAMESPACE_CONFLICT'; error: string }> {
  const segments = branchName.split('/');
  for (let i = 1; i <= segments.length; i += 1) {
    const candidateShort = segments.slice(0, i).join('/');
    const candidateRef = `refs/heads/${candidateShort}`;
    if (await gitRefExists(repoRoot, candidateRef)) {
      return {
        ok: false,
        code: 'SLOT_BRANCH_NAMESPACE_CONFLICT',
        error: `Cannot create slot branch "${branchName}" because existing branch ref "${candidateRef}" conflicts with the "osmat/slot/" ref namespace. Rename or delete "${candidateShort}" and retry.`,
      };
    }
  }

  const descendantRes = await execGit(repoRoot, [
    'for-each-ref',
    '--count=1',
    '--format=%(refname)',
    '--',
    `refs/heads/${branchName}/`,
  ]);
  const descendantRef = descendantRes.ok ? descendantRes.stdout.trim() : '';
  if (descendantRef) {
    return {
      ok: false,
      code: 'SLOT_BRANCH_NAMESPACE_CONFLICT',
      error: `Cannot create slot branch "${branchName}" because existing branch ref "${descendantRef}" conflicts with the "osmat/slot/" ref namespace.`,
    };
  }
  return { ok: true };
}

async function deleteCreatedBranchIfUnchanged(
  mainRepoPath: string,
  branchName: string,
  expectedCommit: string | null | undefined,
): Promise<void> {
  if (!branchName.startsWith('osmat/slot/') || !expectedCommit) return;
  const currentCommit = await resolveGitRefCommit(mainRepoPath, `refs/heads/${branchName}`);
  if (currentCommit !== expectedCommit) return;
  await execGit(mainRepoPath, ['branch', '-D', branchName]);
}

export async function addWorktreeBranchWithPruneRetry(
  mainRepoPath: string,
  branchName: string,
  worktreePath: string,
  baseBranch: string,
): Promise<AddWorktreeBranchResult> {
  const preExistingCommit = await resolveGitRefCommit(mainRepoPath, `refs/heads/${branchName}`);
  const expectedBaseCommit = await resolveGitRefCommit(mainRepoPath, `${baseBranch}^{commit}`);
  if (!expectedBaseCommit) {
    return {
      ok: false,
      code: 1,
      stdout: '',
      stderr: `Base commit "${baseBranch}" could not be resolved.`,
    };
  }
  const addArgs = ['worktree', 'add', '-b', branchName, '--', worktreePath, baseBranch];
  const first = await execGit(mainRepoPath, addArgs);
  if (first.ok) {
    return { ...first, createdBranchCommit: expectedBaseCommit };
  }
  if (!isStaleWorktreeAddError(`${first.stderr}\n${first.stdout}`)) return first;
  await execGit(mainRepoPath, ['worktree', 'prune']);
  if (!preExistingCommit) {
    await deleteCreatedBranchIfUnchanged(mainRepoPath, branchName, expectedBaseCommit);
  }
  const retried = await execGit(mainRepoPath, addArgs);
  if (retried.ok) {
    return { ...retried, createdBranchCommit: expectedBaseCommit };
  }
  return retried;
}

export async function rollbackCreatedWorktree(opts: {
  mainRepoPath: string;
  worktreesRoot: string;
  worktreePath: string;
  branchName: string;
  expectedBranchCommit?: string;
}): Promise<void> {
  try {
    await removeWorktreeDirectory(opts.mainRepoPath, opts.worktreesRoot, opts.worktreePath);
  } catch { /* best effort directory teardown */ }

  if (opts.mainRepoPath && existsSync(opts.mainRepoPath)) {
    try {
      await execGit(opts.mainRepoPath, ['worktree', 'prune']);
    } catch { /* best effort prune */ }
    try {
      await deleteCreatedBranchIfUnchanged(opts.mainRepoPath, opts.branchName, opts.expectedBranchCommit);
    } catch { /* best effort branch cleanup */ }
  }
}

export async function prepareWorktreeSlotTarget(
  repoRoot: string,
  repoKey: string,
  worktreesRoot: string,
  headCommit: string,
  input: CreateWorktreeSlotInput,
): Promise<PrepareWorktreeSlotResult> {
  const baseResult = await resolveAndValidateBaseBranch(repoRoot, headCommit, input.baseBranch);
  if (!baseResult.ok) return baseResult;

  const shortId = randomUUID().replace(/-/g, '').slice(0, 8);
  const slotId = `slot_${shortId}`;
  const taskTitle = input.taskTitle.trim().slice(0, 120) || 'Parallel Task';
  const intentSummary = (input.intentSummary ?? taskTitle).trim().slice(0, 320);
  const branchName = `osmat/slot/${sanitizeBranchSlug(taskTitle)}-${shortId}`;

  const conflictCheck = await checkSlotBranchNamespaceConflict(repoRoot, branchName);
  if (!conflictCheck.ok) return conflictCheck;

  const repoWorktreeContainer = join(worktreesRoot, repoKey);
  mkdirSync(repoWorktreeContainer, { recursive: true });
  const worktreePath = join(repoWorktreeContainer, slotId);
  return {
    ok: true,
    target: { baseBranch: baseResult.baseBranch, slotId, taskTitle, intentSummary, branchName, worktreePath },
  };
}

export async function buildCreatedWorktreeSlotRecord(
  repoRoot: string,
  repoKey: string,
  target: PreparedWorktreeSlotTarget,
  input: CreateWorktreeSlotInput,
  portOffset: number,
): Promise<WorktreeSlotRecord> {
  const copiedIncludes = await copyGitIgnoredWorktreeIncludes(repoRoot, target.worktreePath);
  const linkedNodeModules =
    input.linkNodeModules === false ? false : tryLinkNodeModules(repoRoot, target.worktreePath);
  const nowIso = new Date().toISOString();
  return {
    slotId: target.slotId,
    repoKey,
    mainRepoPath: repoRoot,
    worktreePath: target.worktreePath,
    branchName: target.branchName,
    baseBranch: target.baseBranch,
    taskTitle: target.taskTitle,
    intentSummary: target.intentSummary,
    ...(input.ownerRunId ? { ownerRunId: input.ownerRunId } : {}),
    ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    status: 'active',
    portOffset,
    linkedNodeModules,
    copiedIncludes,
    changedFiles: [],
    additions: 0,
    deletions: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Safe Git Diff Collection Helper for WorktreeSlotManager (`worktree-diff-helpers.ts`).
 * - Enforces `-c core.quotepath=false`, `--no-color`, `--no-ext-diff`, and `--no-textconv`
 * - Preserves bounded `stdout` prefixes on `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` with `truncated: true`
 * - Propagates genuine git failures as `git_diff_failed` instead of empty patches
 * Author: Tanner
 */
import { execGit, type GitExecResult } from './worktree-git-helpers.js';

export const MAX_DIFF_PATCH_CHARS = 160 * 1024;

const SAFE_DIFF_ARGS = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv'] as const;

export type WorktreeDiffRunner = (cwd: string, args: string[]) => Promise<GitExecResult>;

export type WorktreeDiffCollectResult =
  | { ok: true; patch: string; truncated: boolean }
  | { ok: false; errorCode: 'git_diff_failed'; error: string };

function formatGitDiffError(res: GitExecResult): string {
  return res.stderr.trim() || res.stdout.trim() || `git diff failed (exit ${res.code})`;
}

export async function collectWorktreeSlotDiff(
  worktreePath: string,
  baseBranch: string,
  opts?: { maxChars?: number; runGit?: WorktreeDiffRunner },
): Promise<WorktreeDiffCollectResult> {
  const maxChars = opts?.maxChars ?? MAX_DIFF_PATCH_CHARS;
  const runGit = opts?.runGit ?? execGit;
  const [committedDiff, workingDiff] = await Promise.all([
    runGit(worktreePath, [...SAFE_DIFF_ARGS, `${baseBranch}...HEAD`]),
    runGit(worktreePath, [...SAFE_DIFF_ARGS, 'HEAD']),
  ]);

  const hardFailure = [committedDiff, workingDiff].find((res) => !res.ok && !res.maxBufferExceeded);
  if (hardFailure) {
    return {
      ok: false,
      errorCode: 'git_diff_failed',
      error: formatGitDiffError(hardFailure),
    };
  }

  const combined = [committedDiff.stdout, workingDiff.stdout]
    .filter((s) => s.trim().length > 0)
    .join('\n');
  const maxBufferExceeded = Boolean(committedDiff.maxBufferExceeded || workingDiff.maxBufferExceeded);
  if (maxBufferExceeded && combined.length === 0) {
    const overflow = committedDiff.maxBufferExceeded ? committedDiff : workingDiff;
    return {
      ok: false,
      errorCode: 'git_diff_failed',
      error: formatGitDiffError(overflow),
    };
  }

  const truncated = maxBufferExceeded || combined.length > maxChars;
  return {
    ok: true,
    patch: combined.length > maxChars ? combined.slice(0, maxChars) : combined,
    truncated,
  };
}

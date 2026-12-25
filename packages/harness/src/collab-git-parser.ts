/**
 * Pure Isomorphic Git Global-Flag Parser & Policy Evaluator (`collab-git-parser.ts`).
 * - Parses tokenized `git` invocations while skipping standard global flags before the subcommand
 * - Captures `-C` directory overrides for `git mv` / `git rm` writeScope resolution
 * - Evaluates `readonly`, `scoped_shared`, and `isolated_worktree` git safety rules
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { ArbiterConflictCode, CollabDispatchMode } from '@osmat/protocol';
import type { ShellToken } from './collab-shell-windows.js';

export interface GitGuardResult {
  blocked: boolean;
  code?: ArbiterConflictCode;
  matchedRule?: string;
  reason?: string;
}

export interface ParsedGitInvocation {
  subcommand?: string;
  subcommandArgs: ShellToken[];
  cwdOverrides: ShellToken[];
  cwdOverrideInvalid: boolean;
}

const GIT_VALUELESS_GLOBAL_FLAGS = new Set([
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--bare',
  '--no-optional-locks',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-lazy-fetch',
  '--no-advice',
  '--exec-path',
  '--html-path',
  '--man-path',
  '--info-path',
  '-v',
  '--version',
  '-h',
  '--help',
]);

const GIT_VALUE_GLOBAL_FLAGS = new Set([
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--attr-source',
]);

const READONLY_MUTATING_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'push',
  'reset',
  'checkout',
  'switch',
  'restore',
  'clean',
  'stash',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'rm',
  'mv',
  'apply',
  'am',
  'pull',
  'tag',
]);

const SHARED_HISTORY_REWRITE_SUBCOMMANDS = new Set(['rebase', 'merge', 'pull', 'cherry-pick']);

// `git commit` options that require a value (separate next token or attached via `=` / trailing short chars)
const COMMIT_REQUIRED_VALUE_LONG_FLAGS = new Set([
  '--message',
  '--file',
  '--reuse-message',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--author',
  '--date',
  '--template',
  '--cleanup',
  '--trailer',
  '--unified',
  '--inter-hunk-context',
  '--pathspec-from-file',
]);

const COMMIT_REQUIRED_VALUE_SHORT_FLAGS = new Set(['m', 'F', 'C', 'c', 't', 'U']);

// `git commit` options whose value is optional and MUST be attached (`--opt=val` / `-Xval`), never a separate token
const COMMIT_OPTIONAL_ATTACHED_LONG_FLAGS = new Set(['--gpg-sign', '--untracked-files']);
const COMMIT_OPTIONAL_ATTACHED_SHORT_FLAGS = new Set(['S', 'u']);

// `git commit` known valueless short flags (excluding `-a`, which is blocked directly)
const COMMIT_VALUELESS_SHORT_FLAGS = new Set(['q', 'v', 's', 'e', 'i', 'p', 'o', 'n', 'z', 'h']);

// `git checkout` / `git switch` non-branch options that require a separate value (excludes optional `-t`/`--track`)
const CHECKOUT_REQUIRED_VALUE_FLAGS = new Set([
  '--conflict',
  '-U',
  '--unified',
  '--inter-hunk-context',
  '--pathspec-from-file',
]);

function sliceAttachedToken(tok: ShellToken, start: number): ShellToken {
  const value = tok.value.slice(start);
  return {
    value,
    quoted: tok.quoted,
    dynamic: tok.dynamic || value.includes('$'),
    hasGlob: tok.hasGlob,
  };
}

function blockedGit(matchedRule: string, reason: string): GitGuardResult {
  return { blocked: true, code: 'DESTRUCTIVE_GIT_BLOCKED', matchedRule, reason };
}

export function parseGitInvocation(args: readonly ShellToken[]): ParsedGitInvocation {
  const cwdOverrides: ShellToken[] = [];
  let cwdOverrideInvalid = false;
  let i = 0;

  while (i < args.length) {
    const tok = args[i]!;
    const v = tok.value;
    if (!v.startsWith('-') || v === '-') break;
    if (v === '--') {
      i += 1;
      break;
    }
    if (v === '-C') {
      if (i + 1 < args.length) {
        cwdOverrides.push(args[i + 1]!);
        i += 2;
      } else {
        cwdOverrideInvalid = true;
        i += 1;
      }
      continue;
    }
    if (v.startsWith('-C') && v.length > 2) {
      cwdOverrides.push(sliceAttachedToken(tok, 2));
      i += 1;
      continue;
    }
    if (v === '--work-tree') {
      cwdOverrideInvalid = true;
      i += i + 1 < args.length ? 2 : 1;
      continue;
    }
    if (v.startsWith('--work-tree=')) {
      cwdOverrideInvalid = true;
      i += 1;
      continue;
    }
    if (GIT_VALUE_GLOBAL_FLAGS.has(v)) {
      i += i + 1 < args.length ? 2 : 1;
      continue;
    }
    if (v.startsWith('-c') && v.length > 2) {
      i += 1;
      continue;
    }
    if (v.startsWith('--') && v.includes('=')) {
      i += 1;
      continue;
    }
    if (GIT_VALUELESS_GLOBAL_FLAGS.has(v)) {
      i += 1;
      continue;
    }
    // Skip any other single-token global option before the subcommand
    i += 1;
  }

  const subcommand = args[i]?.value.toLowerCase();
  return {
    ...(subcommand ? { subcommand } : {}),
    subcommandArgs: subcommand ? args.slice(i + 1) : [],
    cwdOverrides,
    cwdOverrideInvalid,
  };
}

function hasBranchMutationFlag(args: readonly ShellToken[], mode: 'delete' | 'move' | 'move_or_copy'): boolean {
  const includeMove = mode !== 'delete';
  const includeCopy = mode === 'move_or_copy';
  const shortRe = includeMove ? /^-[a-zA-Z]*[dDmM][a-zA-Z]*$/ : /^-[a-zA-Z]*[dD][a-zA-Z]*$/;
  for (const tok of args) {
    const v = tok.value;
    if (v === '--') break;
    if (v === '--delete' || (includeMove && v === '--move') || (includeCopy && v === '--copy') || shortRe.test(v)) {
      return true;
    }
  }
  return false;
}

function hasMainBranchTarget(
  args: readonly ShellToken[],
  valueFlags: ReadonlySet<string>,
  stopAtDoubleDash = false,
): boolean {
  let endOpts = false;
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (!endOpts && v === '--') {
      if (stopAtDoubleDash) break;
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (valueFlags.has(v) && i + 1 < args.length) i += 1;
      continue;
    }
    const low = v.toLowerCase();
    if (low === 'main' || low === 'master') return true;
  }
  return false;
}

function hasGitAddAll(args: readonly ShellToken[]): boolean {
  let endOpts = false;
  for (const tok of args) {
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && (v === '-A' || v === '--all' || /^-[a-zA-Z]*A[a-zA-Z]*$/.test(v))) {
      return true;
    }
    if (v === '.' || v === './') return true;
  }
  return false;
}

function hasGitCommitAll(args: readonly ShellToken[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (v === '--') break;
    if (!v.startsWith('-') || v === '-') continue;

    if (v.startsWith('--')) {
      if (v === '--all') return true;
      // Attached values (`--opt=val`), optional attached-only flags (`--gpg-sign`, `--untracked-files`),
      // and unknown long flags never consume the next token (fail-closed).
      if (v.includes('=') || COMMIT_OPTIONAL_ATTACHED_LONG_FLAGS.has(v)) continue;
      if (COMMIT_REQUIRED_VALUE_LONG_FLAGS.has(v)) {
        i += 1;
      }
      continue;
    }

    // Short option or combined short-option cluster (`-a`, `-am`, `-vS`, `-mfix`, `-Skey`, `-Xa`, etc.)
    let consumesNext = false;
    let sawUnknownShort = false;
    for (let j = 1; j < v.length; j += 1) {
      const ch = v[j]!;
      if (ch === 'a') return true;
      if (COMMIT_VALUELESS_SHORT_FLAGS.has(ch)) continue;
      if (COMMIT_REQUIRED_VALUE_SHORT_FLAGS.has(ch)) {
        // Consume the next token only when this required-value flag ends the cluster and no unknown flag preceded it.
        if (!sawUnknownShort && j === v.length - 1) {
          consumesNext = true;
        }
        if (!sawUnknownShort) break;
        continue;
      }
      if (COMMIT_OPTIONAL_ATTACHED_SHORT_FLAGS.has(ch)) {
        // Optional attached-only value (e.g. `-Skey`, `-uno`): never consumes the next token.
        if (!sawUnknownShort) break;
        continue;
      }
      // Unknown short flag: fail-closed (never swallow remaining chars or the next token as its value).
      sawUnknownShort = true;
    }
    if (consumesNext) {
      i += 1;
    }
  }
  return false;
}

export function evaluateGitCommandPolicy(parsed: ParsedGitInvocation, mode: CollabDispatchMode): GitGuardResult {
  const sub = parsed.subcommand;
  if (!sub) return { blocked: false };
  const args = parsed.subcommandArgs;
  const firstArg = args[0]?.value.toLowerCase();

  if (mode === 'readonly') {
    if (sub === 'checkout' && firstArg === '--help') return { blocked: false };
    if (sub === 'stash' && (firstArg === 'list' || firstArg === 'show')) return { blocked: false };
    if (READONLY_MUTATING_SUBCOMMANDS.has(sub) || (sub === 'branch' && hasBranchMutationFlag(args, 'move_or_copy'))) {
      return blockedGit('readonly_git_mutation', 'This agent is running in readonly mode; mutating git commands are blocked.');
    }
    return { blocked: false };
  }

  if (mode === 'scoped_shared') {
    if (sub === 'reset') {
      return blockedGit(
        'git_reset',
        'git reset is forbidden in shared working-tree mode because it rewinds or discards sibling agents\' edits.',
      );
    }
    if (sub === 'checkout' && firstArg !== '--help') {
      return blockedGit(
        'git_checkout_discard_or_switch',
        'git checkout is forbidden in shared working-tree mode because it overwrites files or switches branches under active agents.',
      );
    }
    if (sub === 'switch') {
      return blockedGit('git_switch', 'git switch is forbidden in shared working-tree mode; use an isolated worktree slot instead.');
    }
    if (sub === 'restore') {
      return blockedGit(
        'git_restore',
        'git restore is forbidden in shared working-tree mode because it can revert sibling agents\' uncommitted changes.',
      );
    }
    if (sub === 'stash' && firstArg !== 'list' && firstArg !== 'show') {
      return blockedGit('git_stash', 'git stash mutates the entire working tree and would wipe other parallel agents\' changes.');
    }
    if (sub === 'clean') {
      return blockedGit('git_clean', 'git clean deletes untracked files created by concurrent agents.');
    }
    if (sub === 'add' && hasGitAddAll(args)) {
      return blockedGit(
        'git_add_all',
        'git add -A / git add . stages unrelated edits from other agents; stage only your own modified file paths.',
      );
    }
    if (sub === 'commit' && hasGitCommitAll(args)) {
      return blockedGit(
        'git_commit_all',
        'git commit -a/--all commits sibling agents\' uncommitted changes; stage only owned paths.',
      );
    }
    if (SHARED_HISTORY_REWRITE_SUBCOMMANDS.has(sub)) {
      return blockedGit(
        'git_history_rewrite',
        'git rebase/merge/pull is forbidden while multiple agents share one working tree; use Osmat Merge Queue.',
      );
    }
    return { blocked: false };
  }

  // isolated_worktree mode
  if (sub === 'push') {
    return blockedGit(
      'git_push_from_slot',
      'Worktree slot workers may not push directly; finish changes and submit via Osmat sequential Merge Queue.',
    );
  }
  if ((sub === 'checkout' || sub === 'switch') && hasMainBranchTarget(args, CHECKOUT_REQUIRED_VALUE_FLAGS, sub === 'checkout')) {
    return blockedGit(
      'git_switch_main_from_slot',
      'Worktree slot workers must remain on their isolated slot branch instead of switching to main/master.',
    );
  }
  if (sub === 'branch' && hasBranchMutationFlag(args, 'move') && hasMainBranchTarget(args, new Set(), false)) {
    return blockedGit('git_delete_main_branch', 'Deleting or renaming main/master from a worktree slot is forbidden.');
  }
  return { blocked: false };
}

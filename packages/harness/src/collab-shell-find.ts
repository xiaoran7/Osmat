/**
 * Pure Isomorphic `find` Execution Predicate Guard (`collab-shell-find.ts`).
 * - Inspects `-exec`, `-execdir`, `-ok`, and `-okdir` clauses for git policy and shell mutation guards
 * - Enforces fail-closed semantics on unterminated predicates, dynamic command names, and bare shell spawns
 * - Applies invalid `cwd` semantics for `-execdir` / `-okdir` because they execute inside matched subdirectories
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { CollabDispatchMode, WriteScopeSpec } from '@osmat/protocol';
import { evaluateGitCommandPolicy, parseGitInvocation } from './collab-git-parser.js';
import type { ScopeEvaluator, ShellGuardResult } from './collab-shell-guard.js';
import { SHELL_INTERPRETERS } from './collab-shell-stdin.js';
import { extractFindExecCommands, foldCwdTargets, unwrapCommand, type CwdState } from './collab-shell-tokenizer.js';
import { isOpaqueInterpreterRule, type MutationExtraction, type ShellToken } from './collab-shell-windows.js';

export interface FindGitGuardDeps {
  maxDepth: number;
  inspectCommandMutation: (
    cmd: string,
    args: ShellToken[],
    viaXargs: boolean,
    xargsReplaceStr?: string,
  ) => MutationExtraction;
  detectGitPolicyGuard: (command: string, mode: CollabDispatchMode, depth: number) => ShellGuardResult;
}

export interface FindShellGuardDeps {
  maxDepth: number;
  inspectCommandMutation: (
    cmd: string,
    args: ShellToken[],
    viaXargs: boolean,
    xargsReplaceStr?: string,
  ) => MutationExtraction;
  evaluateMutationInspection: (
    inspection: MutationExtraction,
    mode: CollabDispatchMode,
    writeScope: WriteScopeSpec | undefined,
    evaluateScope: ScopeEvaluator,
    segCwd: CwdState,
  ) => ShellGuardResult;
  detectShellMutationGuard: (
    command: string,
    mode: CollabDispatchMode,
    writeScope: WriteScopeSpec | undefined,
    evaluateScope: ScopeEvaluator,
    depth: number,
    initialCwd?: string,
  ) => ShellGuardResult;
}

function isOpaqueShellSpawn(cmd: string, inspection: MutationExtraction): boolean {
  return (
    (SHELL_INTERPRETERS.has(cmd) ||
      cmd === 'source' ||
      cmd === '.' ||
      cmd === 'cmd' ||
      cmd === 'powershell' ||
      cmd === 'pwsh') &&
    inspection.nestedScript === undefined &&
    !inspection.mutating
  );
}

export function inspectFindExecGitPolicy(
  args: readonly ShellToken[],
  mode: CollabDispatchMode,
  depth: number,
  deps: FindGitGuardDeps,
): ShellGuardResult {
  const clauses = extractFindExecCommands(args);
  if (clauses.length === 0) return { blocked: false };
  if (depth + 1 > deps.maxDepth) {
    return {
      blocked: true,
      code: 'DESTRUCTIVE_GIT_BLOCKED',
      matchedRule: 'nested_git_depth_exceeded',
      reason: 'Shell command nesting exceeded safe git policy inspection depth and was blocked fail-closed.',
    };
  }
  for (const clause of clauses) {
    if (clause.unverifiableReason) {
      return {
        blocked: true,
        code: 'DESTRUCTIVE_GIT_BLOCKED',
        matchedRule: 'unverifiable_find_exec',
        reason: clause.unverifiableReason,
      };
    }
    const sub = unwrapCommand(clause.tokens);
    if (!sub || sub.cmdDynamic || sub.cmd.includes('{}')) {
      return {
        blocked: true,
        code: 'DESTRUCTIVE_GIT_BLOCKED',
        matchedRule: 'unverifiable_find_exec',
        reason: `find ${clause.predicate} uses a dynamic or unparseable command name and is blocked fail-closed.`,
      };
    }
    if (sub.cmd === 'git') {
      const check = evaluateGitCommandPolicy(parseGitInvocation(sub.args), mode);
      if (check.blocked) return check;
      continue;
    }
    if (sub.cmd === 'find') {
      const nestedFind = inspectFindExecGitPolicy(sub.args, mode, depth + 1, deps);
      if (nestedFind.blocked) return nestedFind;
      continue;
    }
    const subInspection = deps.inspectCommandMutation(sub.cmd, sub.args, sub.viaXargs, sub.xargsReplaceStr ?? '{}');
    if (subInspection.nestedScript !== undefined) {
      const nested = deps.detectGitPolicyGuard(subInspection.nestedScript, mode, depth + 1);
      if (nested.blocked) return nested;
    }
    if (mode === 'isolated_worktree' && subInspection.mutating && isOpaqueInterpreterRule(subInspection.rule)) {
      return {
        blocked: true,
        code: 'DESTRUCTIVE_GIT_BLOCKED',
        matchedRule: `unverifiable_${subInspection.rule}`,
        reason: subInspection.unparseable ?? 'Inline shell execution inside find uses dynamic script expansion and was blocked fail-closed.',
      };
    }
    if (isOpaqueShellSpawn(sub.cmd, subInspection)) {
      return {
        blocked: true,
        code: 'DESTRUCTIVE_GIT_BLOCKED',
        matchedRule: 'unverifiable_find_exec_shell',
        reason: `find ${clause.predicate} invokes shell interpreter "${sub.cmd}" without a static inline script and was blocked fail-closed.`,
      };
    }
  }
  return { blocked: false };
}

export function inspectFindExecShellMutation(
  args: readonly ShellToken[],
  mode: CollabDispatchMode,
  writeScope: WriteScopeSpec | undefined,
  evaluateScope: ScopeEvaluator,
  depth: number,
  segCwd: CwdState,
  deps: FindShellGuardDeps,
): ShellGuardResult {
  const clauses = extractFindExecCommands(args);
  if (clauses.length === 0) return { blocked: false };
  if (depth + 1 > deps.maxDepth) {
    return {
      blocked: true,
      code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
      matchedRule: 'nested_shell_depth_exceeded',
      reason: 'Shell command nesting exceeded safe inspection depth and was blocked fail-closed.',
    };
  }
  for (const clause of clauses) {
    if (clause.unverifiableReason) {
      return {
        blocked: true,
        code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
        matchedRule: mode === 'readonly' ? 'readonly_find_exec_unverifiable' : 'find_exec_unverifiable',
        reason: clause.unverifiableReason,
      };
    }
    const sub = unwrapCommand(clause.tokens);
    if (!sub || sub.cmdDynamic || sub.cmd.includes('{}')) {
      return {
        blocked: true,
        code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
        matchedRule: mode === 'readonly' ? 'readonly_find_exec_unverifiable' : 'find_exec_unverifiable',
        reason: `find ${clause.predicate} uses a dynamic or unparseable command name and is blocked fail-closed.`,
      };
    }
    const clauseCwd: CwdState = clause.dirScoped ? { prefix: '', invalid: true } : segCwd;
    const subCwd = foldCwdTargets(clauseCwd, sub.cwdOverrides, sub.cwdOverrideInvalid);
    if (sub.cmd === 'find') {
      const subFindMutation = deps.inspectCommandMutation(sub.cmd, sub.args, sub.viaXargs, sub.xargsReplaceStr ?? '{}');
      const subFindCheck = deps.evaluateMutationInspection(subFindMutation, mode, writeScope, evaluateScope, subCwd);
      if (subFindCheck.blocked) return subFindCheck;
      const nestedFind = inspectFindExecShellMutation(sub.args, mode, writeScope, evaluateScope, depth + 1, subCwd, deps);
      if (nestedFind.blocked) return nestedFind;
      continue;
    }
    const subInspection = deps.inspectCommandMutation(sub.cmd, sub.args, sub.viaXargs, sub.xargsReplaceStr ?? '{}');
    if (subInspection.nestedScript !== undefined) {
      const nested = deps.detectShellMutationGuard(
        subInspection.nestedScript,
        mode,
        writeScope,
        evaluateScope,
        depth + 1,
        subCwd.invalid ? '..' : subCwd.prefix,
      );
      if (nested.blocked) return nested;
      if (!subInspection.mutating) continue;
    }
    if (isOpaqueShellSpawn(sub.cmd, subInspection)) {
      return {
        blocked: true,
        code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
        matchedRule: mode === 'readonly' ? 'readonly_find_exec_shell' : 'find_exec_shell_unverifiable',
        reason: `find ${clause.predicate} invokes shell interpreter "${sub.cmd}" without a static inline script and was blocked fail-closed.`,
      };
    }
    const res = deps.evaluateMutationInspection(subInspection, mode, writeScope, evaluateScope, subCwd);
    if (res.blocked) return res;
  }
  return { blocked: false };
}

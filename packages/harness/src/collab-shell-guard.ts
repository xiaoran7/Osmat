/**
 * Pure Isomorphic Shell Mutation & WriteScope Guard (`collab-shell-guard.ts`).
 * - Single-pass O(n) shell tokenizer (quotes, escapes, redirections, command chains, `$()` / backticks)
 * - Mode-aware blocking for `readonly` (`READONLY_MODE`) and `scoped_shared` (`OUT_OF_SCOPE` / `HOTSPOT_PROTECTED`)
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { ArbiterConflictCode, CollabDispatchMode, WriteScopeSpec } from '@osmat/protocol';
import { evaluateGitCommandPolicy, parseGitInvocation } from './collab-git-parser.js';
import { inspectAwkMutation } from './collab-shell-awk.js';
import { inspectFindExecGitPolicy, inspectFindExecShellMutation } from './collab-shell-find.js';
import { inspectSedMutation } from './collab-shell-sed.js';
import {
  collectShellStdinScripts,
  inspectScriptInterpreterStdin,
  matchInlineScriptFlag,
  NODE_WRITE_RE,
  PERL_RUBY_WRITE_RE,
  PYTHON_WRITE_RE,
  SHELL_INTERPRETERS,
} from './collab-shell-stdin.js';
import {
  advanceSegmentCwd,
  applyDirectCwdBuiltin,
  createChildCwdTracker,
  createCwdTracker,
  invalidateCwdTracker,
  mergeInProcessCwdTracker,
  type ShellCwdTracker,
} from './collab-shell-cwd.js';
import {
  collectPositionalArgs,
  hasInstallDirectoryFlag,
  normalizeShellRelPath,
  resolveCopyMoveTargets,
} from './collab-shell-targets.js';
import {
  applyCwdTarget,
  foldCwdTargets,
  inspectFindPredicates,
  joinRelativePrefix,
  tokenizeSegments,
  unwrapCommand,
  type CwdState,
} from './collab-shell-tokenizer.js';
import {
  hasDotNetFileMutation,
  inspectWindowsCommandMutation,
  isOpaqueInterpreterRule,
  isWindowsEnvDynamic,
  type MutationExtraction,
  type ShellToken,
} from './collab-shell-windows.js';

export interface ShellGuardResult {
  blocked: boolean;
  code?: ArbiterConflictCode;
  matchedRule?: string;
  reason?: string;
}

export type ScopeEvaluator = (
  relPath: string,
  scope: WriteScopeSpec,
) => { allowed: boolean; code?: ArbiterConflictCode; reason?: string };

const MAX_NESTED_DEPTH = 3;
const NO_MUTATION: MutationExtraction = { mutating: false, rule: '', targets: [] };
const SAFE_NULL_DEVICES = new Set(['/dev/null', 'nul', 'null', '$null']);

const POSITIONAL_MUTATORS: Record<string, ReadonlySet<string>> = {
  rm: new Set(),
  unlink: new Set(),
  rmdir: new Set(),
  touch: new Set(['-d', '-r', '-t', '--date', '--reference']),
  mkdir: new Set(['-m', '--mode']),
  truncate: new Set(['-s', '-r', '--size', '--reference']),
};

function makeMutation(
  rule: string,
  targets: ShellToken[],
  unparseable?: string,
  cwdTokens?: ShellToken[],
): MutationExtraction {
  return {
    mutating: true,
    rule,
    targets,
    ...(unparseable ? { unparseable } : {}),
    ...(cwdTokens && cwdTokens.length > 0 ? { cwdTokens } : {}),
  };
}

function isSafeNullTarget(raw: string): boolean {
  return SAFE_NULL_DEVICES.has(raw.trim().toLowerCase());
}

function inspectCommandMutation(
  cmd: string,
  args: ShellToken[],
  viaXargs: boolean,
  xargsReplaceStr?: string,
): MutationExtraction {
  const win = inspectWindowsCommandMutation(cmd, args, viaXargs);
  if (win) return win;

  if (cmd === 'git') {
    const parsed = parseGitInvocation(args);
    const sub = parsed.subcommand;
    if (sub === 'apply' || sub === 'am') {
      const firstArg = parsed.subcommandArgs[0]?.value.toLowerCase();
      if (sub === 'apply' && (firstArg === '--help' || firstArg === '-h')) return NO_MUTATION;
      return makeMutation(`git_${sub}`, [], `git ${sub} mutates working-tree files without verifiable target paths.`);
    }
    if (sub !== 'mv' && sub !== 'rm') return NO_MUTATION;
    if (parsed.cwdOverrideInvalid) return makeMutation(`git_${sub}`, [], `git -C/--git-dir/--work-tree cannot be safely verified for git ${sub}.`);
    const { pos } = collectPositionalArgs(parsed.subcommandArgs, new Set());
    if (sub === 'mv') {
      const { valid, targets } = resolveCopyMoveTargets({ pos, includeSources: true });
      if (!valid) return makeMutation('git_mv', [], 'git mv requires source and destination paths.');
      return makeMutation('git_mv', targets, undefined, parsed.cwdOverrides);
    }
    if (pos.length === 0) return makeMutation('git_rm', [], 'git rm has no parseable target paths.');
    return makeMutation('git_rm', pos, undefined, parsed.cwdOverrides);
  }

  if (cmd === 'eval') {
    const evalArgs = args[0]?.value === '--' ? args.slice(1) : args;
    if (evalArgs.length === 0) return NO_MUTATION;
    const script = evalArgs.map((t) => t.value).join(' ');
    const hasDynamic = viaXargs || evalArgs.some((t) => t.dynamic);
    if (hasDynamic) {
      return {
        ...makeMutation('inline_eval', [], 'eval uses dynamic script expansion.'),
        nestedScript: script,
      };
    }
    return { mutating: false, rule: 'inline_eval', targets: [], nestedScript: script };
  }

  if (cmd === 'trap') {
    let idx = 0;
    while (idx < args.length && (args[idx]!.value === '-p' || args[idx]!.value === '-l')) idx += 1;
    if (args[idx]?.value === '--') idx += 1;
    const rest = args.slice(idx);
    if (rest.length < 2) return NO_MUTATION;
    const actionTok = rest[0]!;
    if (actionTok.value === '-' || !actionTok.value.trim()) return NO_MUTATION;
    if (viaXargs || actionTok.dynamic) {
      return {
        ...makeMutation('inline_trap', [], 'trap uses dynamic script expansion.'),
        nestedScript: actionTok.value,
      };
    }
    return { mutating: false, rule: 'inline_trap', targets: [], nestedScript: actionTok.value };
  }

  if (SHELL_INTERPRETERS.has(cmd)) {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i]!.value;
      if (v === '-c' || /^-[a-zA-Z]*c$/.test(v)) {
        const scriptTok = args[i + 1];
        if (!scriptTok) return makeMutation('inline_shell', [], `${cmd} -c missing script argument.`);
        const hasXargsSub = Boolean(xargsReplaceStr && scriptTok.value.includes(xargsReplaceStr));
        const hasDynamicCmd =
          scriptTok.dynamic &&
          (!scriptTok.quoted || /^\s*\$/.test(scriptTok.value) || scriptTok.value.includes('$(') || scriptTok.value.includes('`'));
        if (hasXargsSub || hasDynamicCmd) {
          return makeMutation('inline_shell', [], `${cmd} -c uses dynamic script expansion.`);
        }
        return { mutating: false, rule: 'inline_shell', targets: [], nestedScript: scriptTok.value };
      }
    }
    return NO_MUTATION;
  }

  if (cmd === 'python' || cmd === 'python3') {
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      const v = tok.value;
      if (v === '--' || v === '-' || !v.startsWith('-')) break;
      const match = matchInlineScriptFlag(cmd, v);
      if (match) {
        const codeTok = match.attachedCode !== undefined ? tok : args[i + 1];
        const code = match.attachedCode !== undefined ? match.attachedCode : codeTok?.value;
        if (codeTok?.dynamic) {
          return makeMutation('inline_script_write', [], `Inline ${cmd} script uses dynamic expansion.`);
        }
        if (code !== undefined && PYTHON_WRITE_RE.test(code)) {
          return makeMutation('inline_script_write', [], `Inline ${cmd} script performs file mutation.`);
        }
        break;
      }
      if (/^-[bBdEiIOqsSuvx]*m/.test(v)) break;
      if (v === '--check-hash-based-pycs' || /^-[bBdEiIOqsSuvx]*[WX]$/.test(v)) i += 1;
    }
    return NO_MUTATION;
  }

  if (cmd === 'node' || cmd === 'ruby') {
    const re = cmd === 'node' ? NODE_WRITE_RE : PERL_RUBY_WRITE_RE;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      const v = tok.value;
      if (v === '--') break;
      const match = matchInlineScriptFlag(cmd, v);
      if (!match) continue;
      const codeTok = match.attachedCode !== undefined ? tok : i + 1 < args.length ? args[++i]! : undefined;
      const code = match.attachedCode !== undefined ? match.attachedCode : codeTok?.value;
      if (codeTok?.dynamic) {
        return makeMutation('inline_script_write', [], `Inline ${cmd} script uses dynamic expansion.`);
      }
      if (code !== undefined && re.test(code)) {
        return makeMutation('inline_script_write', [], `Inline ${cmd} script performs file mutation.`);
      }
    }
    return NO_MUTATION;
  }

  if (cmd === 'sed') return inspectSedMutation(args, viaXargs);
  if (cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk' || cmd === 'nawk') {
    return inspectAwkMutation(args, viaXargs);
  }

  if (cmd === 'perl') {
    let inPlace = false;
    let inlineWrite = false;
    let inlineDynamic = false;
    const pos: ShellToken[] = [];
    let endOpts = false;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      const v = tok.value;
      if (!endOpts && v === '--') {
        endOpts = true;
        continue;
      }
      if (!endOpts && v.startsWith('-') && v.length > 1) {
        const match = matchInlineScriptFlag('perl', v);
        if (match) {
          if (match.perlInPlace) inPlace = true;
          const codeTok = match.attachedCode !== undefined ? tok : i + 1 < args.length ? args[++i]! : undefined;
          const code = match.attachedCode !== undefined ? match.attachedCode : codeTok?.value;
          if (codeTok?.dynamic) inlineDynamic = true;
          if (code !== undefined && PERL_RUBY_WRITE_RE.test(code)) inlineWrite = true;
        } else if (v === '-i' || /^-[aclnpstTuUwW]*i/.test(v)) {
          inPlace = true;
        }
        continue;
      }
      pos.push(tok);
    }
    if (!inPlace && !inlineWrite && !inlineDynamic) return NO_MUTATION;
    if (inlineDynamic) return makeMutation('inline_script_write', [], 'Inline perl script uses dynamic expansion.');
    if (inlineWrite) return makeMutation('inline_script_write', [], 'Inline perl script performs file mutation.');
    return makeMutation('perl_in_place', pos, pos.length === 0 || viaXargs ? 'perl -i has dynamic or missing target files.' : undefined);
  }

  if (cmd === 'tee') {
    const { pos } = collectPositionalArgs(args, new Set(['--output-error']));
    const targets = pos.filter((t) => t.value !== '-' && !isSafeNullTarget(t.value));
    if (targets.length === 0 && pos.length > 0 && !viaXargs) return NO_MUTATION;
    return makeMutation('shell_tee', targets, targets.length === 0 || viaXargs ? 'tee has no static target file.' : undefined);
  }

  if (cmd in POSITIONAL_MUTATORS) {
    const { pos } = collectPositionalArgs(args, POSITIONAL_MUTATORS[cmd]!);
    return makeMutation(`shell_${cmd}`, pos, pos.length === 0 || viaXargs ? `${cmd} has dynamic or missing target paths.` : undefined);
  }

  if (cmd === 'mv') {
    const { pos, targetDir, flags } = collectPositionalArgs(args, new Set(['-S', '--suffix']), { parseTargetDir: true });
    const { valid, targets } = resolveCopyMoveTargets({ pos, targetDir, flags, includeSources: true });
    return makeMutation('shell_mv', targets, !valid || viaXargs ? 'mv has dynamic or incomplete source/destination paths.' : undefined);
  }

  if (cmd === 'cp' || cmd === 'ln') {
    const valueFlags = cmd === 'cp' ? new Set(['-S', '--suffix', '--preserve', '--no-preserve']) : new Set(['-S', '--suffix']);
    const { pos, targetDir, flags } = collectPositionalArgs(args, valueFlags, { parseTargetDir: true });
    const { targets } = resolveCopyMoveTargets({ pos, targetDir, flags, includeSources: false });
    return makeMutation(`shell_${cmd}`, targets, targets.length === 0 || viaXargs ? `${cmd} has dynamic or incomplete destination path.` : undefined);
  }

  if (cmd === 'chmod' || cmd === 'chown') {
    const { pos, flags } = collectPositionalArgs(args, new Set(['--reference']));
    const hasRef = [...flags].some((f) => f === '--reference' || f.startsWith('--reference='));
    const targets = hasRef ? pos : pos.slice(1);
    return makeMutation(`shell_${cmd}`, targets, targets.length === 0 || viaXargs ? `${cmd} has dynamic or missing target paths.` : undefined);
  }

  if (cmd === 'dd') {
    const ofTok = args.find((t) => t.value.startsWith('of='));
    if (!ofTok) return makeMutation('shell_dd', [], 'dd without static of= target is blocked.');
    const targetVal = ofTok.value.slice(3);
    if (isSafeNullTarget(targetVal)) return makeMutation('shell_dd', []);
    return makeMutation('shell_dd', [{ ...ofTok, value: targetVal }]);
  }

  if (cmd === 'install') {
    const { pos, targetDir, flags } = collectPositionalArgs(
      args,
      new Set(['-m', '-o', '-g', '-S', '--mode', '--owner', '--group', '--suffix']),
      { parseTargetDir: true },
    );
    const targets = hasInstallDirectoryFlag(flags)
      ? pos
      : resolveCopyMoveTargets({ pos, targetDir, flags, includeSources: false }).targets;
    return makeMutation('shell_install', targets, targets.length === 0 || viaXargs ? 'install has dynamic or missing target path.' : undefined);
  }

  if (cmd === 'find') {
    const scan = inspectFindPredicates(args);
    if (scan.hasDelete) {
      return makeMutation('shell_find_delete', [], 'find -delete mutates dynamic paths.');
    }
    if (scan.missingOutputArg) {
      return makeMutation('shell_find_output', [], scan.missingOutputArg);
    }
    if (scan.outputTargets.length > 0) {
      const targets = scan.outputTargets.filter((t) => t.dynamic || !isSafeNullTarget(t.value));
      if (targets.length === 0 && !viaXargs) return NO_MUTATION;
      return makeMutation(
        'shell_find_output',
        targets,
        targets.length === 0 || viaXargs ? 'find output predicate has dynamic or missing target path.' : undefined,
      );
    }
  }

  return NO_MUTATION;
}

function validateScopedTargets(
  rule: string,
  targets: readonly ShellToken[],
  cwdPrefix: string,
  cwdInvalid: boolean,
  writeScope: WriteScopeSpec,
  evaluateScope: ScopeEvaluator,
  collectOnly = false,
): ShellGuardResult {
  if (cwdInvalid) {
    if (collectOnly) return { blocked: false };
    return {
      blocked: true,
      code: 'OUT_OF_SCOPE',
      matchedRule: `${rule}_dynamic_cwd`,
      reason: `Command "${rule}" follows an unparseable or escaping cd directory and is blocked fail-closed.`,
    };
  }
  for (const tok of targets) {
    if (tok.dynamic || tok.hasGlob || !tok.value.trim() || (!tok.quoted && isWindowsEnvDynamic(tok.value))) {
      if (collectOnly) continue;
      return {
        blocked: true,
        code: 'OUT_OF_SCOPE',
        matchedRule: `${rule}_dynamic_target`,
        reason: `Mutating command "${rule}" uses a dynamic or unparseable target path ("${tok.value}") and is blocked fail-closed in scoped_shared mode.`,
      };
    }
    const resolved = joinRelativePrefix(cwdPrefix, tok.value);
    const scopeCheck = evaluateScope(resolved, writeScope);
    if (!scopeCheck.allowed && !collectOnly) {
      return {
        blocked: true,
        code: scopeCheck.code ?? 'OUT_OF_SCOPE',
        matchedRule: `${rule}_${(scopeCheck.code ?? 'OUT_OF_SCOPE').toLowerCase()}`,
        reason: scopeCheck.reason ?? `Target "${resolved}" is not permitted by writeScope.`,
      };
    }
  }
  return { blocked: false };
}

function evaluateMutationInspection(
  inspection: MutationExtraction,
  mode: CollabDispatchMode,
  writeScope: WriteScopeSpec | undefined,
  evaluateScope: ScopeEvaluator,
  segCwd: CwdState,
  collectOnly = false,
): ShellGuardResult {
  if (!inspection.mutating) return { blocked: false };
  if (mode === 'readonly' && !collectOnly) {
    return {
      blocked: true,
      code: 'READONLY_MODE',
      matchedRule: `readonly_${inspection.rule}`,
      reason: `This agent is running in readonly mode; mutating shell command (${inspection.rule}) is blocked.`,
    };
  }
  if (mode === 'scoped_shared' && writeScope) {
    if (inspection.unparseable) {
      if (collectOnly) return { blocked: false };
      return {
        blocked: true,
        code: 'OUT_OF_SCOPE',
        matchedRule: `${inspection.rule}_unparseable`,
        reason: inspection.unparseable,
      };
    }
    const effectiveCwd = inspection.cwdTokens
      ? foldCwdTargets(segCwd, inspection.cwdTokens)
      : inspection.cwdPrefix
        ? applyCwdTarget(segCwd, { value: inspection.cwdPrefix, quoted: false, dynamic: false, hasGlob: false })
        : segCwd;
    return validateScopedTargets(
      inspection.rule,
      inspection.targets,
      effectiveCwd.prefix,
      effectiveCwd.invalid,
      writeScope,
      evaluateScope,
      collectOnly,
    );
  }
  return { blocked: false };
}

export function detectGitPolicyGuard(command: string, mode: CollabDispatchMode, depth = 0): ShellGuardResult {
  if (depth > MAX_NESTED_DEPTH) {
    return {
      blocked: true,
      code: 'DESTRUCTIVE_GIT_BLOCKED',
      matchedRule: 'nested_git_depth_exceeded',
      reason: 'Shell command nesting exceeded safe git policy inspection depth and was blocked fail-closed.',
    };
  }
  const { segments, unclosedQuote } = tokenizeSegments(command);
  if (unclosedQuote) {
    return {
      blocked: true,
      code: 'DESTRUCTIVE_GIT_BLOCKED',
      matchedRule: 'unparseable_git_quotes',
      reason: 'Shell command contains unclosed quotes and was blocked fail-closed.',
    };
  }
  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx]!;
    for (const sub of seg.nestedCommands) {
      const nested = detectGitPolicyGuard(sub, mode, depth + 1);
      if (nested.blocked) return nested;
    }
    const unwrapped = unwrapCommand(seg.tokens);
    if (!unwrapped) continue;
    if (unwrapped.cmd === 'git') {
      const check = evaluateGitCommandPolicy(parseGitInvocation(unwrapped.args), mode);
      if (check.blocked) return check;
      continue;
    }
    if (unwrapped.cmd === 'find') {
      const findCheck = inspectFindExecGitPolicy(unwrapped.args, mode, depth, {
        maxDepth: MAX_NESTED_DEPTH,
        inspectCommandMutation,
        detectGitPolicyGuard,
      });
      if (findCheck.blocked) return findCheck;
      continue;
    }
    const inspection = inspectCommandMutation(unwrapped.cmd, unwrapped.args, unwrapped.viaXargs, unwrapped.xargsReplaceStr);
    if (inspection.nestedScript !== undefined) {
      const nested = detectGitPolicyGuard(inspection.nestedScript, mode, depth + 1);
      if (nested.blocked) return nested;
    }
    if (mode === 'isolated_worktree' && inspection.mutating && isOpaqueInterpreterRule(inspection.rule)) {
      return {
        blocked: true,
        code: 'DESTRUCTIVE_GIT_BLOCKED',
        matchedRule: `unverifiable_${inspection.rule}`,
        reason: inspection.unparseable ?? 'Inline shell execution uses dynamic script expansion and was blocked fail-closed.',
      };
    }
    const stdinScripts = collectShellStdinScripts(
      seg,
      segments[segIdx - 1],
      unwrapped.cmd,
      unwrapped.args,
      inspection.nestedScript !== undefined,
    );
    for (const script of stdinScripts.scripts) {
      const nested = detectGitPolicyGuard(script, mode, depth + 1);
      if (nested.blocked) return nested;
    }
    if (stdinScripts.opaque) {
      return {
        blocked: true,
        code: 'DESTRUCTIVE_GIT_BLOCKED',
        matchedRule: 'unverifiable_shell_stdin',
        reason: 'Shell interpreter reads unverifiable script content from stdin or process substitution and was blocked fail-closed.',
      };
    }
  }
  return { blocked: false };
}

interface ShellGuardTrackerResult {
  result: ShellGuardResult;
  tracker: ShellCwdTracker;
}

function detectShellMutationGuardWithTracker(
  command: string,
  mode: CollabDispatchMode,
  writeScope: WriteScopeSpec | undefined,
  evaluateScope: ScopeEvaluator,
  depth: number,
  tracker: ShellCwdTracker,
  collectOnly: boolean,
): ShellGuardTrackerResult {
  const done = (result: ShellGuardResult): ShellGuardTrackerResult => ({ result, tracker });
  const modeCode: ArbiterConflictCode = mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE';
  if (mode === 'isolated_worktree' && !collectOnly) return done({ blocked: false });
  if (depth > MAX_NESTED_DEPTH) {
    if (collectOnly) return done({ blocked: false });
    return done({
      blocked: true,
      code: modeCode,
      matchedRule: 'nested_shell_depth_exceeded',
      reason: 'Shell command nesting exceeded safe inspection depth and was blocked fail-closed.',
    });
  }

  const { segments, unclosedQuote } = tokenizeSegments(command);
  if (unclosedQuote && (mode === 'readonly' || writeScope)) {
    if (collectOnly) return done({ blocked: false });
    return done({
      blocked: true,
      code: modeCode,
      matchedRule: 'unparseable_shell_quotes',
      reason: 'Shell command contains unclosed quotes and was blocked fail-closed.',
    });
  }

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx]!;
    advanceSegmentCwd(tracker, seg);

    for (const sub of seg.nestedCommands) {
      const nested = detectShellMutationGuardWithTracker(
        sub,
        mode,
        writeScope,
        evaluateScope,
        depth + 1,
        createChildCwdTracker(tracker.cwdState),
        collectOnly,
      );
      if (nested.result.blocked) return done(nested.result);
    }

    if (seg.missingRedirTarget && !collectOnly) {
      if (mode === 'readonly') {
        return done({
          blocked: true,
          code: 'READONLY_MODE',
          matchedRule: 'readonly_shell_redirect',
          reason: 'This agent is running in readonly mode; shell file redirections are blocked.',
        });
      }
      if (writeScope) {
        return done({
          blocked: true,
          code: 'OUT_OF_SCOPE',
          matchedRule: 'scoped_redirect_unparseable',
          reason: 'Shell redirection has a missing or unparseable target path and is blocked fail-closed.',
        });
      }
    }

    for (const redir of seg.redirections) {
      if (isSafeNullTarget(redir.value) && (!redir.dynamic || redir.value.trim().toLowerCase() === '$null')) continue;
      if (mode === 'readonly' && !collectOnly) {
        return done({
          blocked: true,
          code: 'READONLY_MODE',
          matchedRule: 'readonly_shell_redirect',
          reason: `This agent is running in readonly mode; redirecting output to "${redir.value}" is blocked.`,
        });
      }
      if (writeScope) {
        const res = validateScopedTargets('shell_redirect', [redir], tracker.cwdState.prefix, tracker.cwdState.invalid, writeScope, evaluateScope, collectOnly);
        if (res.blocked) return done(res);
      }
    }

    if (hasDotNetFileMutation(seg.tokens) && !collectOnly) {
      if (mode === 'readonly') {
        return done({
          blocked: true,
          code: 'READONLY_MODE',
          matchedRule: 'readonly_ps_dotnet_io',
          reason: 'This agent is running in readonly mode; .NET filesystem mutation calls are blocked.',
        });
      }
      if (mode === 'scoped_shared' && writeScope) {
        return done({
          blocked: true,
          code: 'OUT_OF_SCOPE',
          matchedRule: 'ps_dotnet_io_unparseable',
          reason: '.NET filesystem mutation call cannot be statically verified against writeScope and is blocked fail-closed.',
        });
      }
    }

    const unwrapped = unwrapCommand(seg.tokens);
    if (!unwrapped) continue;

    if (applyDirectCwdBuiltin(tracker, seg, unwrapped.cmd, unwrapped.args)) continue;

    const hasCwdOverride = unwrapped.cwdOverrides.length > 0 || unwrapped.cwdOverrideInvalid;
    const segCwd = foldCwdTargets(tracker.cwdState, unwrapped.cwdOverrides, unwrapped.cwdOverrideInvalid);
    const baseInspection = inspectCommandMutation(unwrapped.cmd, unwrapped.args, unwrapped.viaXargs, unwrapped.xargsReplaceStr);
    const inspection = !baseInspection.mutating
      ? (inspectScriptInterpreterStdin(seg, segments[segIdx - 1], unwrapped.cmd, unwrapped.args) ?? baseInspection)
      : baseInspection;

    if (inspection.nestedScript !== undefined) {
      const isInProcessEval = inspection.rule === 'inline_eval';
      const childTracker = createChildCwdTracker(segCwd, isInProcessEval && !hasCwdOverride ? tracker.dirStack : []);
      const nested = detectShellMutationGuardWithTracker(
        inspection.nestedScript,
        mode,
        writeScope,
        evaluateScope,
        depth + 1,
        childTracker,
        collectOnly,
      );
      if (nested.result.blocked) return done(nested.result);
      if (isInProcessEval) {
        if (inspection.mutating || hasCwdOverride) {
          invalidateCwdTracker(tracker);
          const evalInspection = inspection.mutating
            ? inspection
            : makeMutation('inline_eval', [], 'eval with directory override cannot be statically verified.');
          const res = evaluateMutationInspection(evalInspection, mode, writeScope, evaluateScope, segCwd, collectOnly);
          if (res.blocked) return done(res);
          continue;
        }
        mergeInProcessCwdTracker(tracker, seg, nested.tracker);
        continue;
      }
      if (!inspection.mutating) continue;
    }

    const stdinScripts = collectShellStdinScripts(
      seg,
      segments[segIdx - 1],
      unwrapped.cmd,
      unwrapped.args,
      inspection.nestedScript !== undefined,
    );
    const isInProcessSource = unwrapped.cmd === 'source' || unwrapped.cmd === '.';
    if (stdinScripts.scripts.length > 0) {
      let childTracker = createChildCwdTracker(segCwd, isInProcessSource && !hasCwdOverride ? tracker.dirStack : []);
      for (const script of stdinScripts.scripts) {
        const nested = detectShellMutationGuardWithTracker(
          script,
          mode,
          writeScope,
          evaluateScope,
          depth + 1,
          isInProcessSource ? childTracker : createChildCwdTracker(segCwd),
          collectOnly,
        );
        if (nested.result.blocked) return done(nested.result);
        if (isInProcessSource) childTracker = nested.tracker;
      }
      if (isInProcessSource) {
        if (hasCwdOverride) invalidateCwdTracker(tracker);
        else mergeInProcessCwdTracker(tracker, seg, childTracker);
      }
    }
    if (stdinScripts.opaque && !collectOnly) {
      return done({
        blocked: true,
        code: modeCode,
        matchedRule: 'unverifiable_shell_stdin',
        reason: 'Shell interpreter reads unverifiable script content from stdin or process substitution and was blocked fail-closed.',
      });
    }
    if (isInProcessSource && stdinScripts.scripts.length === 0) {
      invalidateCwdTracker(tracker);
      tracker.cwdChangedInList = true;
    }

    if (unwrapped.cmd === 'find') {
      const findExecRes = inspectFindExecShellMutation(unwrapped.args, mode, writeScope, evaluateScope, depth, segCwd, {
        maxDepth: MAX_NESTED_DEPTH,
        inspectCommandMutation,
        evaluateMutationInspection: (insp, m, ws, evalScope, cwd) =>
          evaluateMutationInspection(insp, m, ws, evalScope, cwd, collectOnly),
        detectShellMutationGuard: (cmdStr, m, ws, evalScope, d, initCwd) =>
          detectShellMutationGuardWithTracker(cmdStr, m, ws, evalScope, d, createCwdTracker(initCwd), collectOnly).result,
      });
      if (findExecRes.blocked && !collectOnly) return done(findExecRes);
    }

    const res = evaluateMutationInspection(inspection, mode, writeScope, evaluateScope, segCwd, collectOnly);
    if (res.blocked) return done(res);
  }

  return done({ blocked: false });
}

export function detectShellMutationGuard(
  command: string,
  mode: CollabDispatchMode,
  writeScope: WriteScopeSpec | undefined,
  evaluateScope: ScopeEvaluator,
  depth = 0,
  initialCwd?: string,
): ShellGuardResult {
  return detectShellMutationGuardWithTracker(
    command,
    mode,
    writeScope,
    evaluateScope,
    depth,
    createCwdTracker(initialCwd),
    false,
  ).result;
}

export function extractStaticShellMutatingTargets(command: string, initialCwd?: string): string[] {
  const clean = (command ?? '').trim();
  if (!clean) return [];
  const collected = new Set<string>();
  const collector: ScopeEvaluator = (relPath) => {
    const norm = normalizeShellRelPath(relPath);
    if (norm) collected.add(norm);
    return { allowed: true };
  };
  detectShellMutationGuardWithTracker(
    clean,
    'scoped_shared',
    { allowGlobs: ['**'], allowHotspots: true },
    collector,
    0,
    createCwdTracker(initialCwd),
    true,
  );
  return [...collected];
}

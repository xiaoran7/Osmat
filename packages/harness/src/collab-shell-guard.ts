/**
 * Pure Isomorphic Shell Mutation & WriteScope Guard (`collab-shell-guard.ts`).
 * - Single-pass O(n) shell tokenizer (quotes, escapes, redirections, command chains, `$()` / backticks)
 * - Mode-aware blocking for `readonly` (`READONLY_MODE`) and `scoped_shared` (`OUT_OF_SCOPE` / `HOTSPOT_PROTECTED`)
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { ArbiterConflictCode, CollabDispatchMode, WriteScopeSpec } from '@osmat/protocol';
import { evaluateGitCommandPolicy, parseGitInvocation } from './collab-git-parser.js';
import { inspectFindExecGitPolicy, inspectFindExecShellMutation } from './collab-shell-find.js';
import {
  collectShellStdinScripts,
  inspectScriptInterpreterStdin,
  NODE_WRITE_RE,
  PERL_RUBY_WRITE_RE,
  PYTHON_WRITE_RE,
  SHELL_INTERPRETERS,
} from './collab-shell-stdin.js';
import {
  applyCwdTarget,
  foldCwdTargets,
  inspectFindPredicates,
  joinRelativePrefix,
  normalizeInitialCwd,
  tokenizeSegments,
  unwrapCommand,
  type CwdState,
} from './collab-shell-tokenizer.js';
import {
  extractWindowsCdTarget,
  hasDotNetFileMutation,
  inspectWindowsCommandMutation,
  isWindowsCdCommand,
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
) => { allowed: boolean; code?: 'OUT_OF_SCOPE' | 'HOTSPOT_PROTECTED'; reason?: string };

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

function collectPositional(
  args: ShellToken[],
  valueFlags: ReadonlySet<string>,
): { pos: ShellToken[]; targetDir?: ShellToken; flags: Set<string> } {
  const pos: ShellToken[] = [];
  const flags = new Set<string>();
  let targetDir: ShellToken | undefined;
  let endOpts = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      flags.add(v);
      if (v.startsWith('--target-directory=')) {
        targetDir = { ...tok, value: v.slice('--target-directory='.length) };
      } else if ((v === '-t' || v === '--target-directory') && i + 1 < args.length) {
        targetDir = args[++i]!;
      } else if (valueFlags.has(v) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    pos.push(tok);
  }
  return { pos, targetDir, flags };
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
    if (sub !== 'mv' && sub !== 'rm') return NO_MUTATION;
    if (parsed.cwdOverrideInvalid) return makeMutation(`git_${sub}`, [], `git -C/--work-tree cannot be safely verified for git ${sub}.`);
    const { pos } = collectPositional(parsed.subcommandArgs, new Set());
    if (sub === 'mv' && pos.length < 2) return makeMutation('git_mv', [], 'git mv requires source and destination paths.');
    if (pos.length === 0) return makeMutation(`git_${sub}`, [], `git ${sub} has no parseable target paths.`);
    return makeMutation(`git_${sub}`, pos, undefined, parsed.cwdOverrides);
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

  if (cmd === 'node' || cmd === 'python' || cmd === 'python3' || cmd === 'ruby') {
    const codeFlags = cmd === 'node' ? new Set(['-e', '--eval', '-p', '--print']) : cmd === 'ruby' ? new Set(['-e']) : new Set(['-c']);
    const re = cmd === 'node' ? NODE_WRITE_RE : cmd === 'ruby' ? PERL_RUBY_WRITE_RE : PYTHON_WRITE_RE;
    for (let i = 0; i < args.length; i += 1) {
      if (codeFlags.has(args[i]!.value) && i + 1 < args.length && re.test(args[i + 1]!.value)) {
        return makeMutation('inline_script_write', [], `Inline ${cmd} script performs file mutation.`);
      }
    }
    return NO_MUTATION;
  }

  if (cmd === 'sed') {
    let inPlace = false;
    let hasScriptFlag = false;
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
        if (v === '-i' || v === '--in-place' || v.startsWith('--in-place=') || /^-[a-zA-Z]*i/.test(v)) {
          inPlace = true;
          if (v === '-i' && i + 1 < args.length && args[i + 1]!.value === '' && args[i + 1]!.quoted) i += 1;
        } else if ((v === '-e' || v === '-f' || v === '--expression' || v === '--file') && i + 1 < args.length) {
          hasScriptFlag = true;
          i += 1;
        } else if (v.startsWith('--expression=') || v.startsWith('--file=')) {
          hasScriptFlag = true;
        }
        continue;
      }
      pos.push(tok);
    }
    if (!inPlace) return NO_MUTATION;
    const targets = hasScriptFlag ? pos : pos.slice(1);
    return makeMutation('sed_in_place', targets, targets.length === 0 || viaXargs ? 'sed -i has dynamic or missing target files.' : undefined);
  }

  if (cmd === 'perl') {
    let inPlace = false;
    let inlineWrite = false;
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
        if (v === '-i' || /^-[a-zA-Z]*i/.test(v)) inPlace = true;
        if ((v === '-e' || v === '-E' || /^-[a-zA-Z]*[eE]$/.test(v)) && i + 1 < args.length) {
          if (PERL_RUBY_WRITE_RE.test(args[++i]!.value)) inlineWrite = true;
        }
        continue;
      }
      pos.push(tok);
    }
    if (!inPlace && !inlineWrite) return NO_MUTATION;
    if (inlineWrite && !inPlace) return makeMutation('inline_script_write', [], 'Inline perl script performs file mutation.');
    return makeMutation('perl_in_place', pos, pos.length === 0 || viaXargs ? 'perl -i has dynamic or missing target files.' : undefined);
  }

  if (cmd === 'tee') {
    const { pos } = collectPositional(args, new Set(['--output-error']));
    const targets = pos.filter((t) => t.value !== '-' && !isSafeNullTarget(t.value));
    if (targets.length === 0 && pos.length > 0 && !viaXargs) return NO_MUTATION;
    return makeMutation('shell_tee', targets, targets.length === 0 || viaXargs ? 'tee has no static target file.' : undefined);
  }

  if (cmd in POSITIONAL_MUTATORS) {
    const { pos } = collectPositional(args, POSITIONAL_MUTATORS[cmd]!);
    return makeMutation(`shell_${cmd}`, pos, pos.length === 0 || viaXargs ? `${cmd} has dynamic or missing target paths.` : undefined);
  }

  if (cmd === 'mv') {
    const { pos, targetDir } = collectPositional(args, new Set(['-S', '--suffix']));
    const targets = targetDir ? [...pos, targetDir] : pos;
    const valid = targetDir ? pos.length >= 1 : pos.length >= 2;
    return makeMutation('shell_mv', targets, !valid || viaXargs ? 'mv has dynamic or incomplete source/destination paths.' : undefined);
  }

  if (cmd === 'cp' || cmd === 'ln') {
    const valueFlags = cmd === 'cp' ? new Set(['-S', '--suffix', '--preserve', '--no-preserve']) : new Set(['-S', '--suffix']);
    const { pos, targetDir } = collectPositional(args, valueFlags);
    const dests = targetDir ? [targetDir] : pos.length >= 2 ? [pos[pos.length - 1]!] : [];
    return makeMutation(`shell_${cmd}`, dests, dests.length === 0 || viaXargs ? `${cmd} has dynamic or incomplete destination path.` : undefined);
  }

  if (cmd === 'chmod' || cmd === 'chown') {
    const { pos, flags } = collectPositional(args, new Set(['--reference']));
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
    const { pos, targetDir, flags } = collectPositional(args, new Set(['-m', '-o', '-g', '-S', '--mode', '--owner', '--group', '--suffix']));
    const targets = flags.has('-d') || flags.has('--directory') ? pos : targetDir ? [targetDir] : pos.length >= 2 ? [pos[pos.length - 1]!] : [];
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
): ShellGuardResult {
  if (cwdInvalid) {
    return {
      blocked: true,
      code: 'OUT_OF_SCOPE',
      matchedRule: `${rule}_dynamic_cwd`,
      reason: `Command "${rule}" follows an unparseable or escaping cd directory and is blocked fail-closed.`,
    };
  }
  for (const tok of targets) {
    if (tok.dynamic || tok.hasGlob || !tok.value.trim() || (!tok.quoted && isWindowsEnvDynamic(tok.value))) {
      return {
        blocked: true,
        code: 'OUT_OF_SCOPE',
        matchedRule: `${rule}_dynamic_target`,
        reason: `Mutating command "${rule}" uses a dynamic or unparseable target path ("${tok.value}") and is blocked fail-closed in scoped_shared mode.`,
      };
    }
    const resolved = joinRelativePrefix(cwdPrefix, tok.value);
    const scopeCheck = evaluateScope(resolved, writeScope);
    if (!scopeCheck.allowed) {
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
): ShellGuardResult {
  if (!inspection.mutating) return { blocked: false };
  if (mode === 'readonly') {
    return {
      blocked: true,
      code: 'READONLY_MODE',
      matchedRule: `readonly_${inspection.rule}`,
      reason: `This agent is running in readonly mode; mutating shell command (${inspection.rule}) is blocked.`,
    };
  }
  if (mode === 'scoped_shared' && writeScope) {
    if (inspection.unparseable) {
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
    if (
      mode === 'isolated_worktree' &&
      inspection.mutating &&
      (inspection.rule === 'inline_shell' || inspection.rule === 'inline_eval' || inspection.rule === 'inline_trap')
    ) {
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

export function detectShellMutationGuard(
  command: string,
  mode: CollabDispatchMode,
  writeScope: WriteScopeSpec | undefined,
  evaluateScope: ScopeEvaluator,
  depth = 0,
  initialCwd?: string,
): ShellGuardResult {
  if (mode === 'isolated_worktree') return { blocked: false };
  if (depth > MAX_NESTED_DEPTH) {
    return {
      blocked: true,
      code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
      matchedRule: 'nested_shell_depth_exceeded',
      reason: 'Shell command nesting exceeded safe inspection depth and was blocked fail-closed.',
    };
  }

  const { segments, unclosedQuote } = tokenizeSegments(command);
  if (unclosedQuote && (mode === 'readonly' || writeScope)) {
    return {
      blocked: true,
      code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
      matchedRule: 'unparseable_shell_quotes',
      reason: 'Shell command contains unclosed quotes and was blocked fail-closed.',
    };
  }

  let cwdState = normalizeInitialCwd(initialCwd);
  let dirStack: CwdState[] = [];
  let cwdChangedInList = false;
  let cwdConditional = false;
  const subshellStack: Array<{
    cwdState: CwdState;
    dirStack: CwdState[];
    cwdChangedInList: boolean;
    cwdConditional: boolean;
  }> = [];

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx]!;
    for (let e = 0; e < seg.subshellExits; e += 1) {
      const parent = subshellStack.pop();
      if (parent) {
        cwdState = parent.cwdState;
        dirStack = parent.dirStack;
        cwdChangedInList = parent.cwdChangedInList;
        cwdConditional = parent.cwdConditional;
      } else {
        cwdState = { prefix: '', invalid: true };
        dirStack = [];
        cwdChangedInList = false;
        cwdConditional = false;
      }
    }

    if (seg.prevOp === '||') {
      if (cwdChangedInList) {
        cwdState = { prefix: '', invalid: true };
        dirStack = [];
      }
    } else if (seg.prevOp === ';') {
      if (cwdConditional) {
        cwdState = { prefix: '', invalid: true };
        dirStack = [];
      }
      cwdChangedInList = false;
      cwdConditional = false;
    }

    for (let n = 0; n < seg.subshellEnters; n += 1) {
      subshellStack.push({
        cwdState: { ...cwdState },
        dirStack: [...dirStack],
        cwdChangedInList,
        cwdConditional,
      });
      cwdChangedInList = false;
      cwdConditional = false;
    }
    for (const sub of seg.nestedCommands) {
      const nested = detectShellMutationGuard(
        sub,
        mode,
        writeScope,
        evaluateScope,
        depth + 1,
        cwdState.invalid ? '..' : cwdState.prefix,
      );
      if (nested.blocked) return nested;
    }

    if (seg.missingRedirTarget) {
      if (mode === 'readonly') {
        return {
          blocked: true,
          code: 'READONLY_MODE',
          matchedRule: 'readonly_shell_redirect',
          reason: 'This agent is running in readonly mode; shell file redirections are blocked.',
        };
      }
      if (writeScope) {
        return {
          blocked: true,
          code: 'OUT_OF_SCOPE',
          matchedRule: 'scoped_redirect_unparseable',
          reason: 'Shell redirection has a missing or unparseable target path and is blocked fail-closed.',
        };
      }
    }

    for (const redir of seg.redirections) {
      if (isSafeNullTarget(redir.value) && (!redir.dynamic || redir.value.trim().toLowerCase() === '$null')) continue;
      if (mode === 'readonly') {
        return {
          blocked: true,
          code: 'READONLY_MODE',
          matchedRule: 'readonly_shell_redirect',
          reason: `This agent is running in readonly mode; redirecting output to "${redir.value}" is blocked.`,
        };
      }
      if (writeScope) {
        const res = validateScopedTargets('shell_redirect', [redir], cwdState.prefix, cwdState.invalid, writeScope, evaluateScope);
        if (res.blocked) return res;
      }
    }

    if (hasDotNetFileMutation(seg.tokens)) {
      if (mode === 'readonly') {
        return {
          blocked: true,
          code: 'READONLY_MODE',
          matchedRule: 'readonly_ps_dotnet_io',
          reason: 'This agent is running in readonly mode; .NET filesystem mutation calls are blocked.',
        };
      }
      if (mode === 'scoped_shared' && writeScope) {
        return {
          blocked: true,
          code: 'OUT_OF_SCOPE',
          matchedRule: 'ps_dotnet_io_unparseable',
          reason: '.NET filesystem mutation call cannot be statically verified against writeScope and is blocked fail-closed.',
        };
      }
    }

    const unwrapped = unwrapCommand(seg.tokens);
    if (!unwrapped) continue;

    const isPopd = unwrapped.cmd === 'popd' || unwrapped.cmd === 'pop-location';
    const isPushd = unwrapped.cmd === 'pushd' || unwrapped.cmd === 'push-location';
    if (unwrapped.cmd === 'cd' || isWindowsCdCommand(unwrapped.cmd) || isPopd) {
      if (seg.prevOp === '|' || seg.nextOp === '|' || seg.nextOp === '&') {
        cwdState = { prefix: '', invalid: true };
        dirStack = [];
        continue;
      }
      cwdChangedInList = true;
      if (seg.prevOp === '&&' || seg.prevOp === '||') {
        cwdConditional = true;
      }
      if (isPopd) {
        if (unwrapped.args.length === 0 && dirStack.length > 0) {
          cwdState = dirStack.pop()!;
        } else {
          cwdState = { prefix: '', invalid: true };
          dirStack = [];
        }
        continue;
      }
      if (isPushd) {
        dirStack.push({ ...cwdState });
      }
      const target = extractWindowsCdTarget(unwrapped.cmd, unwrapped.args);
      cwdState = applyCwdTarget(cwdState, target);
      continue;
    }

    const segCwd = foldCwdTargets(cwdState, unwrapped.cwdOverrides, unwrapped.cwdOverrideInvalid);
    const baseInspection = inspectCommandMutation(unwrapped.cmd, unwrapped.args, unwrapped.viaXargs, unwrapped.xargsReplaceStr);
    const inspection = !baseInspection.mutating
      ? (inspectScriptInterpreterStdin(seg, segments[segIdx - 1], unwrapped.cmd, unwrapped.args) ?? baseInspection)
      : baseInspection;
    if (inspection.nestedScript !== undefined) {
      const nested = detectShellMutationGuard(
        inspection.nestedScript,
        mode,
        writeScope,
        evaluateScope,
        depth + 1,
        segCwd.invalid ? '..' : segCwd.prefix,
      );
      if (nested.blocked) return nested;
      if (!inspection.mutating) continue;
    }

    const stdinScripts = collectShellStdinScripts(
      seg,
      segments[segIdx - 1],
      unwrapped.cmd,
      unwrapped.args,
      inspection.nestedScript !== undefined,
    );
    for (const script of stdinScripts.scripts) {
      const nested = detectShellMutationGuard(
        script,
        mode,
        writeScope,
        evaluateScope,
        depth + 1,
        segCwd.invalid ? '..' : segCwd.prefix,
      );
      if (nested.blocked) return nested;
    }
    if (stdinScripts.opaque) {
      return {
        blocked: true,
        code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
        matchedRule: 'unverifiable_shell_stdin',
        reason: 'Shell interpreter reads unverifiable script content from stdin or process substitution and was blocked fail-closed.',
      };
    }

    if (unwrapped.cmd === 'find') {
      const findExecRes = inspectFindExecShellMutation(unwrapped.args, mode, writeScope, evaluateScope, depth, segCwd, {
        maxDepth: MAX_NESTED_DEPTH,
        inspectCommandMutation,
        evaluateMutationInspection,
        detectShellMutationGuard,
      });
      if (findExecRes.blocked) return findExecRes;
    }

    const res = evaluateMutationInspection(inspection, mode, writeScope, evaluateScope, segCwd);
    if (res.blocked) return res;
  }

  return { blocked: false };
}

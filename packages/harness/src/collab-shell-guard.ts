/**
 * Pure Isomorphic Shell Mutation & WriteScope Guard (`collab-shell-guard.ts`).
 * - Single-pass O(n) shell tokenizer (quotes, escapes, redirections, command chains, `$()` / backticks)
 * - Mode-aware blocking for `readonly` (`READONLY_MODE`) and `scoped_shared` (`OUT_OF_SCOPE` / `HOTSPOT_PROTECTED`)
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { ArbiterConflictCode, CollabDispatchMode, WriteScopeSpec } from '@osmat/protocol';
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

interface ParsedSegment {
  tokens: ShellToken[];
  redirections: ShellToken[];
  missingRedirTarget: boolean;
}

const MAX_NESTED_DEPTH = 3;
const NO_MUTATION: MutationExtraction = { mutating: false, rule: '', targets: [] };
const SAFE_NULL_DEVICES = new Set(['/dev/null', 'nul', 'null', '$null']);
const WRAPPER_CMDS = new Set(['env', 'command', 'builtin', 'nohup', 'time', 'sudo', 'doas', 'exec', 'nice', 'timeout']);
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh']);
const NODE_WRITE_RE =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rmSync|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|copyFile|copyFileSync|cpSync|truncate|truncateSync|chmod|chmodSync|chown|chownSync|symlink|symlinkSync|link|linkSync|createWriteStream|openSync)\b|\bfs\s*\.\s*(?:promises\s*\.\s*)?(?:write|append|rm|unlink|rename|mkdir|copy|cp|truncate|chmod|chown|symlink|link|open|createWriteStream)/i;
const PYTHON_WRITE_RE =
  /\b(?:open\s*\([^)]*['"][^'"]*[wax+]|write_text|write_bytes|(?:os|pathlib)\.(?:remove|unlink|rename|replace|mkdir|makedirs|rmdir|chmod|chown|truncate|symlink|link)|shutil\.(?:copy|copy2|copyfile|copytree|move|rmtree)|\.unlink\s*\(|\.write\s*\(|\.mkdir\s*\(|\.rmdir\s*\(|\.rename\s*\(|\.replace\s*\(|\.touch\s*\()/i;
const PERL_RUBY_WRITE_RE =
  /\b(?:open\s*\([^)]*[>]|unlink|rename|mkdir|rmdir|File\.write|File\.open\s*\([^)]*['"][wax+]|File\.delete|FileUtils\.)/i;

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
  cwdPrefix?: string,
): MutationExtraction {
  return {
    mutating: true,
    rule,
    targets,
    ...(unparseable ? { unparseable } : {}),
    ...(cwdPrefix ? { cwdPrefix } : {}),
  };
}

function isSafeNullTarget(raw: string): boolean {
  return SAFE_NULL_DEVICES.has(raw.trim().toLowerCase());
}

function cmdBasename(raw: string): string {
  const norm = raw.replaceAll('\\', '/');
  const slash = norm.lastIndexOf('/');
  const base = (slash >= 0 ? norm.slice(slash + 1) : norm).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

function isEnvAssignment(tok: ShellToken): boolean {
  return !tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value);
}

function joinRelativePrefix(prefix: string, target: string): string {
  if (!prefix) return target;
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-z]:/i.test(trimmed)) return trimmed;
  return `${prefix}/${trimmed}`;
}

function normalizeInitialCwd(raw?: string): { prefix: string; invalid: boolean } {
  const trimmed = (raw ?? '').trim().replaceAll('\\', '/');
  if (!trimmed || trimmed === '.' || trimmed === './') return { prefix: '', invalid: false };
  if (trimmed.includes('\0') || trimmed.startsWith('/') || trimmed.startsWith('~') || /^[a-z]:/i.test(trimmed)) {
    return { prefix: '', invalid: true };
  }
  const stack: string[] = [];
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return { prefix: '', invalid: true };
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return { prefix: stack.join('/'), invalid: false };
}

function consumeCommandSub(input: string, start: number, nestedCommands: string[]): number | null {
  const ch = input[start]!;
  if (ch === '$' && input[start + 1] === '(') {
    let depth = 1;
    let i = start + 2;
    while (i < input.length && depth > 0) {
      if (input[i] === '\\') {
        i += 2;
        continue;
      }
      if (input[i] === '(') depth += 1;
      else if (input[i] === ')') depth -= 1;
      i += 1;
    }
    nestedCommands.push(input.slice(start + 2, depth === 0 ? i - 1 : i));
    return i;
  }
  if (ch === '`') {
    let i = start + 1;
    while (i < input.length && input[i] !== '`') {
      i += input[i] === '\\' ? 2 : 1;
    }
    nestedCommands.push(input.slice(start + 1, i));
    return i < input.length ? i + 1 : i;
  }
  return null;
}

function tokenizeSegments(input: string): {
  segments: ParsedSegment[];
  nestedCommands: string[];
  unclosedQuote: boolean;
} {
  const segments: ParsedSegment[] = [];
  const nestedCommands: string[] = [];
  let unclosedQuote = false;
  let tokens: ShellToken[] = [];
  let redirections: ShellToken[] = [];
  let missingRedirTarget = false;
  let expectingRedirTarget = false;
  let expectingInputRedir = false;

  const flushSegment = () => {
    if (expectingRedirTarget) {
      missingRedirTarget = true;
      expectingRedirTarget = false;
    }
    expectingInputRedir = false;
    if (tokens.length > 0 || redirections.length > 0 || missingRedirTarget) {
      segments.push({ tokens, redirections, missingRedirTarget });
      tokens = [];
      redirections = [];
      missingRedirTarget = false;
    }
  };

  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < n && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      flushSegment();
      i += 1;
      continue;
    }
    if (ch === '|') {
      flushSegment();
      i += input[i + 1] === '|' || input[i + 1] === '&' ? 2 : 1;
      continue;
    }
    if (ch === '&') {
      if (input[i + 1] === '>') {
        expectingRedirTarget = true;
        i += input[i + 2] === '>' ? 3 : 2;
      } else {
        flushSegment();
        i += input[i + 1] === '&' ? 2 : 1;
      }
      continue;
    }
    if (ch === '<') {
      if (input[i + 1] === '>') {
        expectingRedirTarget = true;
        i += 2;
      } else {
        expectingInputRedir = true;
        i += input[i + 1] === '<' ? (input[i + 2] === '<' || input[i + 2] === '-' ? 3 : 2) : 1;
      }
      continue;
    }
    if (ch === '>' || (ch >= '0' && ch <= '9' && (input[i + 1] === '>' || input[i + 1] === '<'))) {
      const hasFd = ch !== '>';
      const opIdx = hasFd ? i + 1 : i;
      if (input[opIdx] === '<') {
        expectingInputRedir = true;
        i = opIdx + 1;
        continue;
      }
      if (input[opIdx + 1] === '&') {
        const after = input[opIdx + 2] ?? '';
        if (after === '-' || (after >= '0' && after <= '9')) {
          i = opIdx + 3;
          continue;
        }
      }
      expectingRedirTarget = true;
      i = opIdx + (input[opIdx + 1] === '>' || input[opIdx + 1] === '|' ? 2 : 1);
      continue;
    }

    let value = '';
    let quoted = false;
    let dynamic = false;
    let hasGlob = false;
    while (i < n) {
      const c = input[i]!;
      if (' \t\r\n;|&<>()'.includes(c)) break;
      if (c === "'") {
        quoted = true;
        i += 1;
        const start = i;
        while (i < n && input[i] !== "'") i += 1;
        value += input.slice(start, i);
        if (i >= n) unclosedQuote = true;
        else i += 1;
        continue;
      }
      if (c === '"') {
        quoted = true;
        i += 1;
        while (i < n && input[i] !== '"') {
          const dc = input[i]!;
          if (dc === '\\' && i + 1 < n && '"\\$`'.includes(input[i + 1]!)) {
            value += input[i + 1]!;
            i += 2;
            continue;
          }
          const subEnd = consumeCommandSub(input, i, nestedCommands);
          if (subEnd !== null) {
            dynamic = true;
            value += input.slice(i, subEnd);
            i = subEnd;
            continue;
          }
          if (dc === '$') dynamic = true;
          value += dc;
          i += 1;
        }
        if (i >= n) unclosedQuote = true;
        else i += 1;
        continue;
      }
      if (c === '\\' && i + 1 < n && ' \t\r\n\'"\\$`;&|<>()#*?[]{}!'.includes(input[i + 1]!)) {
        value += input[i + 1]!;
        i += 2;
        continue;
      }
      const subEnd = consumeCommandSub(input, i, nestedCommands);
      if (subEnd !== null) {
        dynamic = true;
        value += input.slice(i, subEnd);
        i = subEnd;
        continue;
      }
      if (c === '$') dynamic = true;
      if (c === '*' || c === '?' || c === '[') hasGlob = true;
      value += c;
      i += 1;
    }

    const tok: ShellToken = { value, quoted, dynamic, hasGlob };
    if (expectingRedirTarget) {
      redirections.push(tok);
      expectingRedirTarget = false;
    } else if (expectingInputRedir) {
      expectingInputRedir = false;
    } else {
      tokens.push(tok);
    }
  }
  flushSegment();
  return { segments, nestedCommands, unclosedQuote };
}

function skipFlagsWithValues(tokens: ShellToken[], start: number, valueFlags: ReadonlySet<string>, skipEnv = false): number {
  let idx = start;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (skipEnv && isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    if (!tok.value.startsWith('-')) break;
    idx += 1;
    if (valueFlags.has(tok.value) && idx < tokens.length) idx += 1;
  }
  return idx;
}

function unwrapCommand(rawTokens: ShellToken[]): { cmd: string; args: ShellToken[]; viaXargs: boolean } | null {
  let idx = 0;
  let viaXargs = false;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    const base = cmdBasename(tok.value);
    if (base === 'xargs') {
      viaXargs = true;
      idx = skipFlagsWithValues(rawTokens, idx + 1, new Set(['-I', '-n', '-L', '-P', '-d', '-E']));
      continue;
    }
    if (WRAPPER_CMDS.has(base)) {
      idx += 1;
      if (base === 'env') idx = skipFlagsWithValues(rawTokens, idx, new Set(['-u', '-C']), true);
      else if (base === 'nice') idx = skipFlagsWithValues(rawTokens, idx, new Set(['-n']));
      else if (base === 'timeout') idx = skipFlagsWithValues(rawTokens, idx, new Set(['-k', '-s'])) + 1;
      else if (base === 'sudo' || base === 'doas') idx = skipFlagsWithValues(rawTokens, idx, new Set(['-u', '-g', '-C']));
      else idx = skipFlagsWithValues(rawTokens, idx, new Set());
      continue;
    }
    return { cmd: base, args: rawTokens.slice(idx + 1), viaXargs };
  }
  return null;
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

function inspectCommandMutation(cmd: string, args: ShellToken[], viaXargs: boolean): MutationExtraction {
  const win = inspectWindowsCommandMutation(cmd, args, viaXargs);
  if (win) return win;

  if (cmd === 'git') {
    let i = 0;
    let gitC: string | undefined;
    let gitCDynamic = false;
    while (i < args.length && args[i]!.value.startsWith('-')) {
      const v = args[i]!.value;
      if (v === '-C' && i + 1 < args.length) {
        const dirTok = args[i + 1]!;
        if (dirTok.dynamic) gitCDynamic = true;
        gitC = gitC ? joinRelativePrefix(gitC, dirTok.value) : dirTok.value;
        i += 2;
      } else if (v === '-c' && i + 1 < args.length) {
        i += 2;
      } else {
        i += 1;
      }
    }
    const sub = args[i]?.value.toLowerCase();
    if (sub !== 'mv' && sub !== 'rm') return NO_MUTATION;
    if (gitCDynamic) return makeMutation(`git_${sub}`, [], `git -C uses dynamic path for git ${sub}.`);
    const { pos } = collectPositional(args.slice(i + 1), new Set());
    if (sub === 'mv' && pos.length < 2) return makeMutation('git_mv', [], 'git mv requires source and destination paths.');
    if (pos.length === 0) return makeMutation(`git_${sub}`, [], `git ${sub} has no parseable target paths.`);
    return makeMutation(`git_${sub}`, pos, undefined, gitC);
  }

  if (SHELL_INTERPRETERS.has(cmd)) {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i]!.value;
      if (v === '-c' || /^-[a-zA-Z]*c$/.test(v)) {
        const scriptTok = args[i + 1];
        if (!scriptTok) return makeMutation('inline_shell', [], `${cmd} -c missing script argument.`);
        if (scriptTok.dynamic && (!scriptTok.quoted || /^\s*\$/.test(scriptTok.value))) {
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

  if (cmd === 'find' && args.some((a) => a.value === '-delete')) {
    return makeMutation('shell_find_delete', [], 'find -delete mutates dynamic paths.');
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

  const { segments, nestedCommands, unclosedQuote } = tokenizeSegments(command);
  if (unclosedQuote && (mode === 'readonly' || writeScope)) {
    return {
      blocked: true,
      code: mode === 'readonly' ? 'READONLY_MODE' : 'OUT_OF_SCOPE',
      matchedRule: 'unparseable_shell_quotes',
      reason: 'Shell command contains unclosed quotes and was blocked fail-closed.',
    };
  }

  const initCwd = normalizeInitialCwd(initialCwd);
  let cwdPrefix = initCwd.prefix;
  let cwdInvalid = initCwd.invalid;

  for (const sub of nestedCommands) {
    const nested = detectShellMutationGuard(sub, mode, writeScope, evaluateScope, depth + 1, cwdInvalid ? '..' : cwdPrefix);
    if (nested.blocked) return nested;
  }

  for (const seg of segments) {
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
        const res = validateScopedTargets('shell_redirect', [redir], cwdPrefix, cwdInvalid, writeScope, evaluateScope);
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

    if (unwrapped.cmd === 'cd' || isWindowsCdCommand(unwrapped.cmd)) {
      const target = extractWindowsCdTarget(unwrapped.cmd, unwrapped.args);
      if (
        !target ||
        target.dynamic ||
        target.value.startsWith('/') ||
        target.value.startsWith('\\') ||
        target.value.startsWith('~') ||
        /^[a-z]:/i.test(target.value) ||
        target.value === '-'
      ) {
        cwdInvalid = true;
      } else {
        cwdPrefix = joinRelativePrefix(cwdPrefix, target.value);
      }
      continue;
    }

    const inspection = inspectCommandMutation(unwrapped.cmd, unwrapped.args, unwrapped.viaXargs);
    if (inspection.nestedScript !== undefined) {
      const nested = detectShellMutationGuard(
        inspection.nestedScript,
        mode,
        writeScope,
        evaluateScope,
        depth + 1,
        cwdInvalid ? '..' : cwdPrefix,
      );
      if (nested.blocked) return nested;
      continue;
    }

    if (!inspection.mutating) continue;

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
      const effectivePrefix = inspection.cwdPrefix ? joinRelativePrefix(cwdPrefix, inspection.cwdPrefix) : cwdPrefix;
      const res = validateScopedTargets(inspection.rule, inspection.targets, effectivePrefix, cwdInvalid, writeScope, evaluateScope);
      if (res.blocked) return res;
    }
  }

  return { blocked: false };
}

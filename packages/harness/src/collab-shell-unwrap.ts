/**
 * Pure Isomorphic Shell Command Unwrapper (`collab-shell-unwrap.ts`).
 * - Unwraps `env` / `sudo` / `doas` / `xargs` / `busybox` / etc. while capturing directory overrides (`-C`, `-D`, `--chdir`)
 * - Captures `xargs` placeholder strings (`-I`, `-i`, `--replace`) for dynamic inline script detection
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import { isWindowsEnvDynamic, type ShellToken } from './collab-shell-windows.js';

export interface UnwrappedCommand {
  cmd: string;
  args: ShellToken[];
  viaXargs: boolean;
  xargsReplaceStr?: string;
  cwdOverrides: ShellToken[];
  cwdOverrideInvalid: boolean;
  cmdDynamic?: boolean;
}

export type FindExecPredicate = '-exec' | '-execdir' | '-ok' | '-okdir';

export interface FindExecClause {
  predicate: FindExecPredicate;
  tokens: ShellToken[];
  dirScoped: boolean;
  unverifiableReason?: string;
}

export interface FindPredicateScan {
  hasDelete: boolean;
  outputTargets: ShellToken[];
  missingOutputArg?: string;
  execClauses: FindExecClause[];
}

const FIND_EXEC_PREDICATES = new Set<string>(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_OUTPUT_ONE_ARG = new Set<string>(['-fprint', '-fprint0', '-fls']);
const FIND_ONE_ARG_PREDICATES = new Set<string>([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-iwholename',
  '-lname',
  '-ilname',
  '-regex',
  '-iregex',
  '-regextype',
  '-printf',
  '-type',
  '-xtype',
  '-perm',
  '-user',
  '-group',
  '-uid',
  '-gid',
  '-size',
  '-mtime',
  '-atime',
  '-ctime',
  '-mmin',
  '-amin',
  '-cmin',
  '-newer',
  '-anewer',
  '-cnewer',
  '-maxdepth',
  '-mindepth',
  '-fstype',
  '-inum',
  '-links',
  '-samefile',
  '-context',
  '-D',
  '-files0-from',
]);

const WRAPPER_CMDS = new Set([
  'env',
  'command',
  'builtin',
  'nohup',
  'time',
  'sudo',
  'doas',
  'exec',
  'nice',
  'timeout',
  'busybox',
]);

function cmdBasename(raw: string): string {
  const norm = raw.replaceAll('\\', '/');
  const slash = norm.lastIndexOf('/');
  const base = (slash >= 0 ? norm.slice(slash + 1) : norm).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

function isEnvAssignment(tok: ShellToken): boolean {
  return !tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value);
}

function sliceInlineFlagValue(tok: ShellToken, start: number): ShellToken {
  const value = tok.value.slice(start);
  return {
    value,
    quoted: tok.quoted,
    dynamic: tok.dynamic || value.includes('$') || (!tok.quoted && isWindowsEnvDynamic(value)),
    hasGlob: tok.hasGlob,
  };
}

function skipFlagsWithValues(
  tokens: ShellToken[],
  start: number,
  valueFlags: ReadonlySet<string>,
  skipEnv = false,
  chdirShortFlag?: string,
  allowChdirLong = false,
): { idx: number; cwdOverrides: ShellToken[]; cwdOverrideInvalid: boolean } {
  let idx = start;
  const cwdOverrides: ShellToken[] = [];
  let cwdOverrideInvalid = false;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (skipEnv && isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    const v = tok.value;
    if (!v.startsWith('-') || v === '-') break;
    if (v === '--') {
      idx += 1;
      break;
    }
    if ((chdirShortFlag && v === chdirShortFlag) || (allowChdirLong && v === '--chdir')) {
      if (idx + 1 < tokens.length) {
        cwdOverrides.push(tokens[idx + 1]!);
        idx += 2;
      } else {
        cwdOverrideInvalid = true;
        idx += 1;
      }
      continue;
    }
    if (chdirShortFlag && v.startsWith(chdirShortFlag) && v.length > chdirShortFlag.length) {
      const inlineTok = sliceInlineFlagValue(tok, chdirShortFlag.length);
      if (!inlineTok.value.trim()) cwdOverrideInvalid = true;
      else cwdOverrides.push(inlineTok);
      idx += 1;
      continue;
    }
    if (allowChdirLong && v.startsWith('--chdir=')) {
      const inlineTok = sliceInlineFlagValue(tok, '--chdir='.length);
      if (!inlineTok.value.trim()) cwdOverrideInvalid = true;
      else cwdOverrides.push(inlineTok);
      idx += 1;
      continue;
    }
    idx += 1;
    if (valueFlags.has(v) && idx < tokens.length) idx += 1;
  }
  return { idx, cwdOverrides, cwdOverrideInvalid };
}

export function unwrapCommand(rawTokens: ShellToken[]): UnwrappedCommand | null {
  let idx = 0;
  let viaXargs = false;
  let xargsReplaceStr: string | undefined;
  const cwdOverrides: ShellToken[] = [];
  let cwdOverrideInvalid = false;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    let base = cmdBasename(tok.value);
    if (
      base !== 'git' &&
      base !== 'eval' &&
      base !== 'trap' &&
      base !== 'find' &&
      !tok.quoted &&
      tok.value.includes('\\') &&
      !/^[a-z]:\\/i.test(tok.value)
    ) {
      const unescaped = tok.value.replaceAll('\\', '').toLowerCase().replace(/\.exe$/, '');
      if (unescaped === 'git' || unescaped === 'eval' || unescaped === 'trap' || unescaped === 'find') base = unescaped;
    }
    if (base === 'xargs') {
      viaXargs = true;
      const startIdx = idx + 1;
      idx = skipFlagsWithValues(rawTokens, startIdx, new Set(['-I', '-n', '-L', '-P', '-d', '-E'])).idx;
      for (let j = startIdx; j < idx; j += 1) {
        const fv = rawTokens[j]!.value;
        if (fv === '-I' && j + 1 < idx) xargsReplaceStr = rawTokens[++j]!.value;
        else if (fv.startsWith('-I') && fv.length > 2) xargsReplaceStr = fv.slice(2);
        else if (fv === '-i' || fv === '--replace') xargsReplaceStr = '{}';
        else if (fv.startsWith('-i') && fv.length > 2) xargsReplaceStr = fv.slice(2);
        else if (fv.startsWith('--replace=')) xargsReplaceStr = fv.slice('--replace='.length) || '{}';
      }
      continue;
    }
    if (WRAPPER_CMDS.has(base)) {
      idx += 1;
      let skipped: { idx: number; cwdOverrides: ShellToken[]; cwdOverrideInvalid: boolean };
      if (base === 'env') skipped = skipFlagsWithValues(rawTokens, idx, new Set(['-u']), true, '-C', true);
      else if (base === 'nice') skipped = skipFlagsWithValues(rawTokens, idx, new Set(['-n']));
      else if (base === 'timeout') {
        skipped = skipFlagsWithValues(rawTokens, idx, new Set(['-k', '-s']));
        skipped.idx += 1;
      } else if (base === 'sudo') skipped = skipFlagsWithValues(rawTokens, idx, new Set(['-u', '-g', '-C']), false, '-D', true);
      else if (base === 'doas') skipped = skipFlagsWithValues(rawTokens, idx, new Set(['-u', '-g', '-C']));
      else skipped = skipFlagsWithValues(rawTokens, idx, new Set());
      idx = skipped.idx;
      cwdOverrides.push(...skipped.cwdOverrides);
      if (skipped.cwdOverrideInvalid) cwdOverrideInvalid = true;
      continue;
    }
    const cmdDynamic = tok.dynamic || tok.hasGlob || (!tok.quoted && isWindowsEnvDynamic(tok.value));
    return {
      cmd: base,
      args: rawTokens.slice(idx + 1),
      viaXargs,
      ...(xargsReplaceStr ? { xargsReplaceStr } : {}),
      cwdOverrides,
      cwdOverrideInvalid,
      ...(cmdDynamic ? { cmdDynamic } : {}),
    };
  }
  return null;
}

function isTokenDynamicCmd(tok: ShellToken): boolean {
  return (
    tok.dynamic ||
    tok.hasGlob ||
    tok.value.includes('{}') ||
    !tok.value.trim() ||
    (!tok.quoted && isWindowsEnvDynamic(tok.value))
  );
}

export function inspectFindPredicates(args: readonly ShellToken[]): FindPredicateScan {
  let hasDelete = false;
  const outputTargets: ShellToken[] = [];
  let missingOutputArg: string | undefined;
  const execClauses: FindExecClause[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (FIND_EXEC_PREDICATES.has(v)) {
      const predicate = v as FindExecPredicate;
      const dirScoped = predicate === '-execdir' || predicate === '-okdir';
      const start = i + 1;
      let end = start;
      let terminated = false;
      while (end < args.length) {
        const tv = args[end]!.value;
        if (tv === ';') {
          terminated = true;
          break;
        }
        if (tv === '+' && end > start && args[end - 1]!.value === '{}') {
          terminated = true;
          break;
        }
        end += 1;
      }
      const rawSlice = args.slice(start, end);
      const tokens = rawSlice.map((tok) => (tok.value.includes('{}') ? { ...tok, dynamic: true } : tok));
      let unverifiableReason: string | undefined;
      if (!terminated) {
        unverifiableReason = `find ${predicate} is missing a terminating ";" or "+" and is blocked fail-closed.`;
      } else if (tokens.length === 0) {
        unverifiableReason = `find ${predicate} is missing an embedded command and is blocked fail-closed.`;
      } else {
        const firstNonEnv = tokens.find((t) => !isEnvAssignment(t));
        if (!firstNonEnv || isTokenDynamicCmd(firstNonEnv)) {
          unverifiableReason = `find ${predicate} uses a dynamic or unparseable command name and is blocked fail-closed.`;
        }
      }
      execClauses.push({
        predicate,
        tokens,
        dirScoped,
        ...(unverifiableReason ? { unverifiableReason } : {}),
      });
      i = terminated ? end : args.length;
      continue;
    }

    if (v === '-delete') {
      hasDelete = true;
      continue;
    }

    if (FIND_OUTPUT_ONE_ARG.has(v)) {
      if (i + 1 >= args.length) {
        missingOutputArg ??= `find ${v} is missing its output path argument and is blocked fail-closed.`;
      } else {
        outputTargets.push(args[++i]!);
      }
      continue;
    }

    if (v === '-fprintf') {
      if (i + 1 >= args.length) {
        missingOutputArg ??= 'find -fprintf is missing its output path argument and is blocked fail-closed.';
      } else if (i + 2 >= args.length) {
        outputTargets.push(args[i + 1]!);
        missingOutputArg ??= 'find -fprintf is missing its format argument and is blocked fail-closed.';
        i += 1;
      } else {
        outputTargets.push(args[i + 1]!);
        i += 2;
      }
      continue;
    }

    if (FIND_ONE_ARG_PREDICATES.has(v) || /^-newer[a-zA-Z]{2}$/.test(v)) {
      if (i + 1 < args.length) i += 1;
      continue;
    }
  }

  return {
    hasDelete,
    outputTargets,
    ...(missingOutputArg ? { missingOutputArg } : {}),
    execClauses,
  };
}

export function extractFindExecCommands(args: readonly ShellToken[]): FindExecClause[] {
  return inspectFindPredicates(args).execClauses;
}

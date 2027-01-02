/**
 * Pure Isomorphic `awk` / `gawk` / `mawk` / `nawk` Mutation Inspector (`collab-shell-awk.ts`).
 * - Parses `--`, `-f`/`--file`, `-E`/`--exec`, `-e`/`--source`, `-i`/`--include`,
 *   `-l`/`--load`, `-F`/`--field-separator`, `-v`/`--assign`, and `-W`
 * - Scans static inline scripts (skipping `#` comments, strings, and regex literals)
 *   for `>`/`>>` output redirections, `system()`, `|`/`|&` pipes, and `@include`/`@load` directives
 * - Fails closed on external scripts, extensions, non-inplace includes, dynamic scripts/targets,
 *   and `system()`/pipe execution while populating `nestedScript` for git policy checks
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { MutationExtraction, ShellToken } from './collab-shell-windows.js';

const NO_MUTATION: MutationExtraction = { mutating: false, rule: '', targets: [] };

const SAFE_AWK_OUTPUT_DEVICES = new Set([
  '/dev/null',
  'nul',
  'null',
  '$null',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/fd/1',
  '/dev/fd/2',
  '/proc/self/fd/1',
  '/proc/self/fd/2',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'if',
  'while',
  'for',
  'do',
  'else',
  'return',
  'print',
  'printf',
  'delete',
  'in',
  'getline',
  'case',
]);

const AWK_VAR_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface InlineAwkScript {
  value: string;
  dynamic: boolean;
}

export interface AwkScriptScanResult {
  outputTargets: string[];
  dynamicOutputTarget: boolean;
  nestedCommands: string[];
  hasSystemCall: boolean;
  hasCommandPipe: boolean;
  hasDynamicExec: boolean;
  hasInplaceInclude: boolean;
  includeTargets: string[];
  hasUnsafeInclude: boolean;
  hasLoadExt: boolean;
}

function isSafeAwkOutputTarget(raw: string): boolean {
  return SAFE_AWK_OUTPUT_DEVICES.has(raw.trim().toLowerCase());
}

export function isAwkVarAssignment(tok: ShellToken): boolean {
  return !tok.quoted && AWK_VAR_ASSIGN_RE.test(tok.value);
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function skipHorizontalSpaces(src: string, idx: number): number {
  let i = idx;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '\r' && src[i + 2] === '\n') {
      i += 3;
      continue;
    }
    break;
  }
  return i;
}

function skipLine(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && src[i] !== '\n') i += 1;
  return i;
}

function skipBracketExpression(src: string, openIdx: number): number {
  let i = openIdx + 1;
  if (i < src.length && src[i] === '^') i += 1;
  if (i < src.length && src[i] === ']') i += 1;
  while (i < src.length && src[i] !== '\n') {
    const ch = src[i]!;
    if (ch === '[' && i + 1 < src.length && (src[i + 1] === ':' || src[i + 1] === '.' || src[i + 1] === '=')) {
      const marker = src[i + 1]!;
      const close = src.indexOf(`${marker}]`, i + 2);
      if (close !== -1) {
        i = close + 2;
        continue;
      }
    }
    if (ch === ']') return i + 1;
    i += 1;
  }
  return i;
}

function skipRegexLiteral(src: string, openSlashIdx: number): number {
  let i = openSlashIdx + 1;
  while (i < src.length && src[i] !== '\n') {
    const ch = src[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      i = skipBracketExpression(src, i);
      continue;
    }
    if (ch === '/') return i + 1;
    i += 1;
  }
  return i;
}

function readDoubleQuotedString(src: string, openQuoteIdx: number): { value: string; nextIdx: number; closed: boolean } {
  let i = openQuoteIdx + 1;
  let out = '';
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\' && i + 1 < src.length) {
      const next = src[i + 1]!;
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === 'r') out += '\r';
      else if (next === '\n') {
        // line continuation inside string
      } else {
        out += next;
      }
      i += 2;
      continue;
    }
    if (ch === '"') return { value: out, nextIdx: i + 1, closed: true };
    out += ch;
    i += 1;
  }
  return { value: out, nextIdx: i, closed: false };
}

function isStatementBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || ch === ';' || ch === '\n' || ch === '\r' || ch === '}' || ch === '#';
}

function readStaticTargetExpr(src: string, idx: number): { staticValue: string | null; nextIdx: number } {
  let i = skipHorizontalSpaces(src, idx);
  let parens = 0;
  while (i < src.length && src[i] === '(') {
    parens += 1;
    i = skipHorizontalSpaces(src, i + 1);
  }
  if (i >= src.length || src[i] !== '"') {
    return { staticValue: null, nextIdx: i };
  }
  const str = readDoubleQuotedString(src, i);
  if (!str.closed) return { staticValue: null, nextIdx: str.nextIdx };
  i = skipHorizontalSpaces(src, str.nextIdx);
  while (parens > 0 && i < src.length && src[i] === ')') {
    parens -= 1;
    i = skipHorizontalSpaces(src, i + 1);
  }
  if (parens !== 0 || !isStatementBoundaryChar(src[i])) {
    return { staticValue: null, nextIdx: i };
  }
  return { staticValue: str.value, nextIdx: i };
}

function readSystemCallArg(src: string, openParenIdx: number): { staticValue: string | null; nextIdx: number } {
  let i = openParenIdx + 1;
  let depth = 1;
  while (i < src.length && depth > 0) {
    const ch = src[i]!;
    if (ch === '#') {
      i = skipLine(src, i + 1);
      continue;
    }
    if (ch === '"') {
      i = readDoubleQuotedString(src, i).nextIdx;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    i += 1;
  }
  if (depth !== 0) return { staticValue: null, nextIdx: i };
  const inner = src.slice(openParenIdx + 1, i - 1).trim();
  if (!inner) return { staticValue: null, nextIdx: i };
  let j = 0;
  let parens = 0;
  while (j < inner.length && inner[j] === '(') {
    parens += 1;
    j = skipHorizontalSpaces(inner, j + 1);
  }
  if (j >= inner.length || inner[j] !== '"') return { staticValue: null, nextIdx: i };
  const str = readDoubleQuotedString(inner, j);
  if (!str.closed) return { staticValue: null, nextIdx: i };
  j = skipHorizontalSpaces(inner, str.nextIdx);
  while (parens > 0 && j < inner.length && inner[j] === ')') {
    parens -= 1;
    j = skipHorizontalSpaces(inner, j + 1);
  }
  if (parens !== 0 || j !== inner.length) return { staticValue: null, nextIdx: i };
  return { staticValue: str.value, nextIdx: i };
}

function isFollowedByGetline(src: string, idx: number): boolean {
  const i = skipHorizontalSpaces(src, idx);
  if (!src.startsWith('getline', i)) return false;
  const after = src[i + 'getline'.length];
  return after === undefined || !isIdentChar(after);
}

export function scanAwkInlineScript(script: string): AwkScriptScanResult {
  const outputTargets: string[] = [];
  const nestedCommands: string[] = [];
  const includeTargets: string[] = [];
  let dynamicOutputTarget = false;
  let hasSystemCall = false;
  let hasCommandPipe = false;
  let hasDynamicExec = false;
  let hasInplaceInclude = false;
  let hasUnsafeInclude = false;
  let hasLoadExt = false;

  let inPrint = false;
  let printParenDepth = 0;
  let prevWasValue = false;
  let lastStandaloneString: string | null = null;

  let i = 0;
  while (i < script.length) {
    const ch = script[i]!;

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\\' && (script[i + 1] === '\n' || (script[i + 1] === '\r' && script[i + 2] === '\n'))) {
      i += script[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (ch === '#') {
      i = skipLine(script, i + 1);
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '}') {
      inPrint = false;
      printParenDepth = 0;
      prevWasValue = false;
      lastStandaloneString = null;
      i += 1;
      continue;
    }
    if (ch === '{') {
      inPrint = false;
      printParenDepth = 0;
      prevWasValue = false;
      lastStandaloneString = null;
      i += 1;
      continue;
    }
    if (ch === '"') {
      const str = readDoubleQuotedString(script, i);
      lastStandaloneString = str.closed && !prevWasValue ? str.value : null;
      prevWasValue = true;
      i = str.nextIdx;
      continue;
    }
    if (ch === '/') {
      if (!prevWasValue) {
        i = skipRegexLiteral(script, i);
        prevWasValue = true;
        lastStandaloneString = null;
        continue;
      }
      i += script[i + 1] === '=' ? 2 : 1;
      prevWasValue = false;
      lastStandaloneString = null;
      continue;
    }
    if (ch === '(') {
      if (inPrint) printParenDepth += 1;
      prevWasValue = false;
      lastStandaloneString = null;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (inPrint && printParenDepth > 0) printParenDepth -= 1;
      prevWasValue = true;
      lastStandaloneString = null;
      i += 1;
      continue;
    }
    if (ch === ']') {
      prevWasValue = true;
      lastStandaloneString = null;
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (script[i + 1] === '|') {
        i += 2;
        prevWasValue = false;
        lastStandaloneString = null;
        continue;
      }
      const isTwoWay = script[i + 1] === '&';
      i += isTwoWay ? 2 : 1;
      hasCommandPipe = true;
      if (isFollowedByGetline(script, i)) {
        if (lastStandaloneString && lastStandaloneString.trim()) {
          nestedCommands.push(lastStandaloneString);
        } else {
          hasDynamicExec = true;
        }
      } else {
        const target = readStaticTargetExpr(script, i);
        if (target.staticValue && target.staticValue.trim()) {
          nestedCommands.push(target.staticValue);
        } else {
          hasDynamicExec = true;
        }
        i = target.nextIdx;
        inPrint = false;
        printParenDepth = 0;
      }
      prevWasValue = false;
      lastStandaloneString = null;
      continue;
    }
    if (ch === '>') {
      if (script[i + 1] === '=') {
        i += 2;
        prevWasValue = false;
        lastStandaloneString = null;
        continue;
      }
      const isAppend = script[i + 1] === '>';
      if (isAppend || (inPrint && printParenDepth === 0)) {
        i += isAppend ? 2 : 1;
        const target = readStaticTargetExpr(script, i);
        if (target.staticValue && target.staticValue.trim()) {
          if (!isSafeAwkOutputTarget(target.staticValue)) {
            outputTargets.push(target.staticValue);
          }
        } else {
          dynamicOutputTarget = true;
        }
        i = target.nextIdx;
        inPrint = false;
        printParenDepth = 0;
        prevWasValue = false;
        lastStandaloneString = null;
        continue;
      }
      i += 1;
      prevWasValue = false;
      lastStandaloneString = null;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      while (i < script.length && isIdentChar(script[i]!)) i += 1;
      const ident = script.slice(start, i);
      if (ident === 'print' || ident === 'printf') {
        inPrint = true;
        printParenDepth = 0;
        prevWasValue = false;
        lastStandaloneString = null;
        continue;
      }
      if (ident === 'else') {
        inPrint = false;
        printParenDepth = 0;
        prevWasValue = false;
        lastStandaloneString = null;
        continue;
      }
      if (ident === 'system') {
        const afterSpaces = skipHorizontalSpaces(script, i);
        if (script[afterSpaces] === '(') {
          hasSystemCall = true;
          const call = readSystemCallArg(script, afterSpaces);
          if (call.staticValue && call.staticValue.trim()) {
            nestedCommands.push(call.staticValue);
          } else {
            hasDynamicExec = true;
          }
          i = call.nextIdx;
          prevWasValue = true;
          lastStandaloneString = null;
          continue;
        }
      }
      prevWasValue = !REGEX_PRECEDING_KEYWORDS.has(ident);
      lastStandaloneString = null;
      continue;
    }
    if (isDigit(ch)) {
      while (i < script.length && (isDigit(script[i]!) || script[i] === '.')) i += 1;
      prevWasValue = true;
      lastStandaloneString = null;
      continue;
    }
    if ((ch === '+' && script[i + 1] === '+') || (ch === '-' && script[i + 1] === '-')) {
      i += 2;
      lastStandaloneString = null;
      continue;
    }

    if (ch === '@') {
      const afterAt = skipHorizontalSpaces(script, i + 1);
      if (afterAt < script.length && isIdentStart(script[afterAt]!)) {
        let end = afterAt;
        while (end < script.length && isIdentChar(script[end]!)) end += 1;
        const directive = script.slice(afterAt, end);
        if (directive === 'load') {
          hasLoadExt = true;
          i = end;
          prevWasValue = false;
          lastStandaloneString = null;
          continue;
        }
        if (directive === 'include') {
          const argIdx = skipHorizontalSpaces(script, end);
          if (argIdx < script.length && script[argIdx] === '"') {
            const str = readDoubleQuotedString(script, argIdx);
            if (str.closed) {
              const trimmed = str.value.trim();
              if (isInplaceIncludeValue(trimmed)) {
                hasInplaceInclude = true;
              } else {
                if (trimmed) includeTargets.push(trimmed);
                hasUnsafeInclude = true;
              }
            } else {
              hasUnsafeInclude = true;
            }
            i = str.nextIdx;
          } else {
            hasUnsafeInclude = true;
            i = argIdx;
          }
          prevWasValue = false;
          lastStandaloneString = null;
          continue;
        }
      }
      prevWasValue = false;
      lastStandaloneString = null;
      i += 1;
      continue;
    }

    prevWasValue = false;
    lastStandaloneString = null;
    i += 1;
  }

  return {
    outputTargets,
    dynamicOutputTarget,
    nestedCommands,
    hasSystemCall,
    hasCommandPipe,
    hasDynamicExec,
    hasInplaceInclude,
    includeTargets,
    hasUnsafeInclude,
    hasLoadExt,
  };
}

function makeAwkMutation(
  rule: string,
  targets: ShellToken[],
  unparseable?: string,
  nestedScript?: string,
): MutationExtraction {
  return {
    mutating: true,
    rule,
    targets,
    ...(unparseable ? { unparseable } : {}),
    ...(nestedScript !== undefined ? { nestedScript } : {}),
  };
}

function isInplaceIncludeValue(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower === 'inplace' || lower === 'inplace.awk';
}

export function inspectAwkMutation(args: readonly ShellToken[], viaXargs: boolean): MutationExtraction {
  let inPlace = false;
  let hasScriptFlag = false;
  let hasScriptFile = false;
  let hasExecFile = false;
  let hasUnsafeInclude = false;
  let hasLoadExt = false;
  let missingFlagArg: string | null = null;
  const inlineScripts: InlineAwkScript[] = [];
  const pos: ShellToken[] = [];
  let endOpts = false;

  const handleIncludeVal = (val: string, dynamic: boolean): void => {
    if (!dynamic && isInplaceIncludeValue(val)) {
      inPlace = true;
    } else {
      hasUnsafeInclude = true;
    }
  };

  const handleWOpt = (val: string, dynamic: boolean): void => {
    const eq = val.indexOf('=');
    const key = (eq === -1 ? val : val.slice(0, eq)).toLowerCase();
    const rest = eq === -1 ? undefined : val.slice(eq + 1);
    if (key === 'source') {
      hasScriptFlag = true;
      if (rest !== undefined) inlineScripts.push({ value: rest, dynamic });
      else missingFlagArg = 'awk -W source is missing its script argument.';
    } else if (key === 'file') {
      hasScriptFlag = true;
      hasScriptFile = true;
    } else if (key === 'exec') {
      hasScriptFlag = true;
      hasExecFile = true;
      endOpts = true;
    } else if (key === 'include') {
      if (rest !== undefined) handleIncludeVal(rest, dynamic);
      else hasUnsafeInclude = true;
    } else if (key === 'load') {
      hasLoadExt = true;
    }
  };

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('--') && v.length > 2) {
      if (v === '--file') {
        hasScriptFlag = true;
        hasScriptFile = true;
        if (i + 1 < args.length) i += 1;
        else missingFlagArg = 'awk --file is missing its script path.';
      } else if (v.startsWith('--file=')) {
        hasScriptFlag = true;
        hasScriptFile = true;
      } else if (v === '--exec') {
        hasScriptFlag = true;
        hasExecFile = true;
        endOpts = true;
        if (i + 1 < args.length) i += 1;
        else missingFlagArg = 'awk --exec is missing its script path.';
      } else if (v.startsWith('--exec=')) {
        hasScriptFlag = true;
        hasExecFile = true;
        endOpts = true;
      } else if (v === '--source') {
        hasScriptFlag = true;
        const next = args[++i];
        if (next) inlineScripts.push({ value: next.value, dynamic: next.dynamic });
        else missingFlagArg = 'awk --source is missing its script argument.';
      } else if (v.startsWith('--source=')) {
        hasScriptFlag = true;
        inlineScripts.push({ value: v.slice('--source='.length), dynamic: tok.dynamic });
      } else if (v === '--include') {
        const next = args[++i];
        if (next) handleIncludeVal(next.value, next.dynamic);
        else missingFlagArg = 'awk --include is missing its library argument.';
      } else if (v.startsWith('--include=')) {
        handleIncludeVal(v.slice('--include='.length), tok.dynamic);
      } else if (v === '--load') {
        hasLoadExt = true;
        if (i + 1 < args.length) i += 1;
      } else if (v.startsWith('--load=')) {
        hasLoadExt = true;
      } else if ((v === '--field-separator' || v === '--assign') && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      for (let j = 1; j < v.length; j += 1) {
        const ch = v[j]!;
        if (ch === 'f') {
          hasScriptFlag = true;
          hasScriptFile = true;
          if (j + 1 === v.length) {
            if (i + 1 < args.length) i += 1;
            else missingFlagArg = 'awk -f is missing its script path.';
          }
          break;
        }
        if (ch === 'E') {
          hasScriptFlag = true;
          hasExecFile = true;
          endOpts = true;
          if (j + 1 === v.length) {
            if (i + 1 < args.length) i += 1;
            else missingFlagArg = 'awk -E is missing its script path.';
          }
          break;
        }
        if (ch === 'e') {
          hasScriptFlag = true;
          if (j + 1 < v.length) {
            inlineScripts.push({ value: v.slice(j + 1), dynamic: tok.dynamic });
          } else {
            const next = args[++i];
            if (next) inlineScripts.push({ value: next.value, dynamic: next.dynamic });
            else missingFlagArg = 'awk -e is missing its script argument.';
          }
          break;
        }
        if (ch === 'i') {
          if (j + 1 < v.length) {
            handleIncludeVal(v.slice(j + 1), tok.dynamic);
          } else {
            const next = args[++i];
            if (next) handleIncludeVal(next.value, next.dynamic);
            else missingFlagArg = 'awk -i is missing its library argument.';
          }
          break;
        }
        if (ch === 'l') {
          hasLoadExt = true;
          if (j + 1 === v.length && i + 1 < args.length) i += 1;
          break;
        }
        if (ch === 'F' || ch === 'v') {
          if (j + 1 === v.length && i + 1 < args.length) i += 1;
          break;
        }
        if (ch === 'W') {
          if (j + 1 < v.length) {
            handleWOpt(v.slice(j + 1), tok.dynamic);
          } else {
            const next = args[++i];
            if (next) handleWOpt(next.value, next.dynamic);
            else missingFlagArg = 'awk -W is missing its option argument.';
          }
          break;
        }
      }
      continue;
    }
    pos.push(tok);
  }

  if (!hasScriptFlag && pos.length > 0) {
    inlineScripts.push({ value: pos[0]!.value, dynamic: pos[0]!.dynamic });
  }

  const rule = inPlace ? 'awk_in_place' : 'awk_script_write';
  if (hasScriptFile) {
    return makeAwkMutation(rule, [], 'awk -f/--file script file cannot be statically inspected and is blocked fail-closed.');
  }
  if (hasExecFile) {
    return makeAwkMutation(rule, [], 'awk -E/--exec script file cannot be statically inspected and is blocked fail-closed.');
  }
  if (hasLoadExt) {
    return makeAwkMutation(rule, [], 'awk -l/--load extension cannot be statically inspected and is blocked fail-closed.');
  }
  if (hasUnsafeInclude) {
    return makeAwkMutation(rule, [], 'awk -i/--include library cannot be statically inspected and is blocked fail-closed.');
  }
  if (missingFlagArg) {
    return makeAwkMutation(rule, [], missingFlagArg);
  }
  if (!hasScriptFlag && pos.length === 0 && (inPlace || viaXargs)) {
    return makeAwkMutation(rule, [], 'awk is missing a static inline script argument and is blocked fail-closed.');
  }
  if (inlineScripts.some((script) => script.dynamic)) {
    return makeAwkMutation(rule, [], 'awk inline script uses dynamic expansion and is blocked fail-closed.');
  }

  const writeTargets: ShellToken[] = [];
  const nestedCommands: string[] = [];
  let dynamicOutputTarget = false;
  let hasSystemOrPipe = false;

  for (const script of inlineScripts) {
    const scan = scanAwkInlineScript(script.value);
    if (scan.dynamicOutputTarget) dynamicOutputTarget = true;
    if (scan.hasSystemCall || scan.hasCommandPipe || scan.hasDynamicExec) hasSystemOrPipe = true;
    if (scan.hasInplaceInclude) inPlace = true;
    if (scan.hasUnsafeInclude) hasUnsafeInclude = true;
    if (scan.hasLoadExt) hasLoadExt = true;
    nestedCommands.push(...scan.nestedCommands);
    for (const target of scan.outputTargets) {
      writeTargets.push({ value: target, quoted: false, dynamic: false, hasGlob: false });
    }
  }

  const finalRule = inPlace ? 'awk_in_place' : 'awk_script_write';
  const nestedScript = nestedCommands.length > 0 ? nestedCommands.join('\n') : undefined;
  if (hasLoadExt) {
    return makeAwkMutation(
      finalRule,
      [],
      'awk @load extension cannot be statically inspected and is blocked fail-closed.',
      nestedScript,
    );
  }
  if (hasUnsafeInclude) {
    return makeAwkMutation(
      finalRule,
      [],
      'awk @include library cannot be statically inspected and is blocked fail-closed.',
      nestedScript,
    );
  }

  const rawPosTargets = hasScriptFlag ? pos : pos.slice(1);
  const inPlaceTargets = inPlace
    ? rawPosTargets.filter((t) => {
        if (isAwkVarAssignment(t)) return false;
        if (!t.dynamic && (t.value === '-' || isSafeAwkOutputTarget(t.value))) return false;
        return true;
      })
    : [];

  const isMutating = inPlace || writeTargets.length > 0 || dynamicOutputTarget || hasSystemOrPipe;
  if (!isMutating) return NO_MUTATION;

  const targets = [...inPlaceTargets, ...writeTargets];
  let unparseable: string | undefined;
  if (hasSystemOrPipe) {
    unparseable = 'awk system() or command pipe executes external commands and is blocked fail-closed.';
  } else if (dynamicOutputTarget) {
    unparseable = 'awk output redirection uses a dynamic or missing target path and is blocked fail-closed.';
  } else if (inPlace && (inPlaceTargets.length === 0 || viaXargs)) {
    unparseable = 'awk -i inplace has dynamic or missing target files.';
  }

  return makeAwkMutation(finalRule, targets, unparseable, nestedScript);
}

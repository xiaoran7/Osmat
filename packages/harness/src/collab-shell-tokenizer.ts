/**
 * Pure Isomorphic Shell Segment Tokenizer, Wrapper Unwrapper & CWD Normalizer (`collab-shell-tokenizer.ts`).
 * - Single-pass O(n) shell tokenizer (quotes, escapes, redirections, command chains, segment-scoped `$()` / backticks)
 * - Unwraps `env` / `sudo` / `doas` / `xargs` / etc. while capturing directory override flags (`-C`, `-D`, `--chdir`)
 * - Normalizes and folds relative working directory transitions fail-closed
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import { isWindowsEnvDynamic, type ShellToken } from './collab-shell-windows.js';

export type SegmentSeparator = 'start' | 'end' | ';' | '&&' | '||' | '|' | '&';

export interface ParsedHeredoc {
  body: string;
  quoted: boolean;
}

export interface ParsedSegment {
  tokens: ShellToken[];
  redirections: ShellToken[];
  missingRedirTarget: boolean;
  nestedCommands: string[];
  heredocs: ParsedHeredoc[];
  hereStrings: ShellToken[];
  processSubs: string[];
  prevOp: SegmentSeparator;
  nextOp: SegmentSeparator;
  subshellEnters: number;
  subshellExits: number;
}

export interface CwdState {
  prefix: string;
  invalid: boolean;
}

export interface UnwrappedCommand {
  cmd: string;
  args: ShellToken[];
  viaXargs: boolean;
  cwdOverrides: ShellToken[];
  cwdOverrideInvalid: boolean;
}

const WRAPPER_CMDS = new Set(['env', 'command', 'builtin', 'nohup', 'time', 'sudo', 'doas', 'exec', 'nice', 'timeout']);

function cmdBasename(raw: string): string {
  const norm = raw.replaceAll('\\', '/');
  const slash = norm.lastIndexOf('/');
  const base = (slash >= 0 ? norm.slice(slash + 1) : norm).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

function isEnvAssignment(tok: ShellToken): boolean {
  return !tok.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value);
}

export function joinRelativePrefix(prefix: string, target: string): string {
  if (!prefix) return target;
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-z]:/i.test(trimmed)) return trimmed;
  return `${prefix}/${trimmed}`;
}

export function normalizeInitialCwd(raw?: string): CwdState {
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

export function applyCwdTarget(current: CwdState, target: ShellToken | undefined): CwdState {
  if (current.invalid || !target || target.dynamic || (!target.quoted && isWindowsEnvDynamic(target.value))) {
    return { prefix: '', invalid: true };
  }
  const val = target.value.trim();
  if (!val || val === '-') return { prefix: '', invalid: true };
  return normalizeInitialCwd(joinRelativePrefix(current.prefix, val));
}

export function foldCwdTargets(base: CwdState, overrides: readonly ShellToken[], invalid = false): CwdState {
  if (base.invalid || invalid) return { prefix: '', invalid: true };
  let state = base;
  for (const dirTok of overrides) {
    state = applyCwdTarget(state, dirTok);
    if (state.invalid) return state;
  }
  return state;
}

function isShellWordBoundary(ch: string | undefined): boolean {
  return !ch || ' \t\r\n;|&(){}'.includes(ch);
}

function isCommandPosition(input: string, idx: number, minIdx: number, allowCloseParen: boolean): boolean {
  let j = idx - 1;
  while (j >= minIdx && (input[j] === ' ' || input[j] === '\t')) j -= 1;
  if (j < minIdx) return true;
  const prev = input[j]!;
  if (';&|({\n!'.includes(prev) || (allowCloseParen && prev === ')')) return true;
  let k = j;
  while (k >= minIdx && !isShellWordBoundary(input[k])) k -= 1;
  const word = input.slice(k + 1, j + 1);
  return word === 'then' || word === 'do' || word === 'else' || word === 'elif';
}

function consumeParenGroup(input: string, openParenIdx: number): { content: string; end: number } {
  let depth = 1;
  const caseDepths: number[] = [];
  const bodyStart = openParenIdx + 1;
  let i = bodyStart;
  while (i < input.length && depth > 0) {
    const c = input[i]!;
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '#' && (i === bodyStart || isShellWordBoundary(input[i - 1]))) {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (c === '$' && input[i + 1] === "'") {
      i += 2;
      while (i < input.length && input[i] !== "'") {
        i += input[i] === '\\' ? 2 : 1;
      }
      if (i < input.length) i += 1;
      continue;
    }
    if (c === "'") {
      i += 1;
      while (i < input.length && input[i] !== "'") i += 1;
      if (i < input.length) i += 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (input[i] === '$' && input[i + 1] === '(') {
          i = consumeParenGroup(input, i + 1).end;
          continue;
        }
        i += 1;
      }
      if (i < input.length) i += 1;
      continue;
    }
    if (
      input.startsWith('case', i) &&
      isShellWordBoundary(input[i + 4]) &&
      isCommandPosition(input, i, bodyStart, caseDepths.length > 0)
    ) {
      caseDepths.push(depth);
      i += 4;
      continue;
    }
    if (
      caseDepths.length > 0 &&
      input.startsWith('esac', i) &&
      isShellWordBoundary(input[i + 4]) &&
      isCommandPosition(input, i, bodyStart, true)
    ) {
      caseDepths.pop();
      i += 4;
      continue;
    }
    if (c === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ')') {
      if (caseDepths.length === 0 || caseDepths[caseDepths.length - 1] !== depth) {
        depth -= 1;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return { content: input.slice(bodyStart, depth === 0 ? i - 1 : i), end: i };
}

function consumeCommandSub(input: string, start: number, nestedCommands: string[]): number | null {
  const ch = input[start]!;
  if (ch === '$' && input[start + 1] === '(') {
    const grp = consumeParenGroup(input, start + 1);
    nestedCommands.push(grp.content);
    return grp.end;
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

function consumeArithmeticCommand(input: string, start: number, nestedCommands: string[]): number | null {
  if (input[start] !== '(' || input[start + 1] !== '(') return null;
  let depth = 2;
  let i = start + 2;
  const n = input.length;
  const foundNested: string[] = [];
  while (i < n) {
    const c = input[i]!;
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === "'") {
      i += 1;
      while (i < n && input[i] !== "'") i += 1;
      if (i < n) i += 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < n && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        const subEnd = consumeCommandSub(input, i, foundNested);
        if (subEnd !== null) {
          i = subEnd;
          continue;
        }
        i += 1;
      }
      if (i < n) i += 1;
      continue;
    }
    const subEnd = consumeCommandSub(input, i, foundNested);
    if (subEnd !== null) {
      i = subEnd;
      continue;
    }
    if (c === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ')') {
      if (depth > 2) {
        depth -= 1;
        i += 1;
        continue;
      }
      if (input[i + 1] === ')') {
        nestedCommands.push(...foundNested);
        return i + 2;
      }
      return null;
    }
    i += 1;
  }
  return null;
}

function extractCommandSubsFromText(text: string, nestedCommands: string[]): void {
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length && '$`\\'.includes(text[i + 1]!)) {
      i += 2;
      continue;
    }
    const subEnd = consumeCommandSub(text, i, nestedCommands);
    if (subEnd !== null) {
      i = subEnd;
      continue;
    }
    i += 1;
  }
}

export function tokenizeSegments(input: string): {
  segments: ParsedSegment[];
  unclosedQuote: boolean;
} {
  const segments: ParsedSegment[] = [];
  let nestedCommands: string[] = [];
  let heredocs: ParsedHeredoc[] = [];
  let hereStrings: ShellToken[] = [];
  let processSubs: string[] = [];
  let unclosedQuote = false;
  let tokens: ShellToken[] = [];
  let redirections: ShellToken[] = [];
  let missingRedirTarget = false;
  let expectingRedirTarget = false;
  let expectingInputRedir = false;
  let expectingHereString = false;
  let expectingHeredocDelim = false;
  let heredocStripTabs = false;
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean; quoted: boolean; segIndex: number }> = [];
  let pendingPrevOp: SegmentSeparator = 'start';
  let pendingEnters = 0;
  let pendingExits = 0;

  const flushSegment = (op?: SegmentSeparator) => {
    if (expectingRedirTarget) {
      missingRedirTarget = true;
      expectingRedirTarget = false;
    }
    expectingInputRedir = false;
    expectingHereString = false;
    expectingHeredocDelim = false;
    if (
      tokens.length > 0 ||
      redirections.length > 0 ||
      missingRedirTarget ||
      nestedCommands.length > 0 ||
      heredocs.length > 0 ||
      hereStrings.length > 0 ||
      processSubs.length > 0
    ) {
      segments.push({
        tokens,
        redirections,
        missingRedirTarget,
        nestedCommands,
        heredocs,
        hereStrings,
        processSubs,
        prevOp: pendingPrevOp,
        nextOp: op ?? 'end',
        subshellEnters: pendingEnters,
        subshellExits: pendingExits,
      });
      tokens = [];
      redirections = [];
      nestedCommands = [];
      heredocs = [];
      hereStrings = [];
      processSubs = [];
      missingRedirTarget = false;
      pendingEnters = 0;
      pendingExits = 0;
      if (op) pendingPrevOp = op;
    } else if (op && op !== 'end') {
      const last = segments[segments.length - 1];
      if (last && last.nextOp === 'end') last.nextOp = op;
      pendingPrevOp = op;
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
    if (ch === '\n' || ch === ';') {
      flushSegment(';');
      i += 1;
      if (ch === '\n' && pendingHeredocs.length > 0) {
        while (pendingHeredocs.length > 0 && i < n) {
          const hd = pendingHeredocs.shift()!;
          const bodyStart = i;
          let bodyEnd = n;
          let foundDelim = false;
          while (i < n) {
            const lineStart = i;
            let nl = input.indexOf('\n', i);
            if (nl === -1) nl = n;
            let rawLine = input.slice(lineStart, nl);
            if (rawLine.endsWith('\r')) rawLine = rawLine.slice(0, -1);
            const candidate = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
            i = nl < n ? nl + 1 : n;
            if (candidate === hd.delimiter) {
              bodyEnd = lineStart;
              foundDelim = true;
              break;
            }
          }
          if (!foundDelim) {
            i = bodyStart;
            break;
          }
          const bodyText = input.slice(bodyStart, bodyEnd);
          const owner = segments[hd.segIndex] ?? segments[segments.length - 1];
          if (owner) {
            owner.heredocs.push({ body: bodyText, quoted: hd.quoted });
          }
          if (!hd.quoted && bodyEnd > bodyStart) {
            const bodyNested: string[] = [];
            extractCommandSubsFromText(bodyText, bodyNested);
            if (bodyNested.length > 0) {
              if (owner) {
                owner.nestedCommands.push(...bodyNested);
              } else {
                segments.push({
                  tokens: [],
                  redirections: [],
                  missingRedirTarget: false,
                  nestedCommands: bodyNested,
                  heredocs: [],
                  hereStrings: [],
                  processSubs: [],
                  prevOp: ';',
                  nextOp: ';',
                  subshellEnters: 0,
                  subshellExits: 0,
                });
              }
            }
          }
        }
      }
      continue;
    }
    if (ch === '(') {
      if (input[i + 1] === '(') {
        const arithEnd = consumeArithmeticCommand(input, i, nestedCommands);
        if (arithEnd !== null) {
          i = arithEnd;
          continue;
        }
      }
      flushSegment();
      pendingEnters += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      flushSegment();
      if (pendingEnters > 0) pendingEnters -= 1;
      else pendingExits += 1;
      i += 1;
      continue;
    }
    if (ch === '{' || ch === '}') {
      flushSegment();
      i += 1;
      continue;
    }
    if (ch === '|') {
      const isOr = input[i + 1] === '|';
      flushSegment(isOr ? '||' : '|');
      i += isOr || input[i + 1] === '&' ? 2 : 1;
      continue;
    }
    if (ch === '&') {
      if (input[i + 1] === '>') {
        expectingRedirTarget = true;
        i += input[i + 2] === '>' ? 3 : 2;
      } else {
        const isAnd = input[i + 1] === '&';
        flushSegment(isAnd ? '&&' : '&');
        i += isAnd ? 2 : 1;
      }
      continue;
    }
    if (ch === '<') {
      if (input[i + 1] === '(') {
        const grp = consumeParenGroup(input, i + 1);
        nestedCommands.push(grp.content);
        processSubs.push(grp.content);
        i = grp.end;
        continue;
      }
      if (input[i + 1] === '>') {
        expectingRedirTarget = true;
        i += 2;
      } else if (input[i + 1] === '<' && input[i + 2] === '<') {
        expectingHereString = true;
        i += 3;
      } else if (input[i + 1] === '<') {
        expectingHeredocDelim = true;
        heredocStripTabs = input[i + 2] === '-';
        i += heredocStripTabs ? 3 : 2;
      } else {
        expectingInputRedir = true;
        i += 1;
      }
      continue;
    }
    if (ch === '>' || (ch >= '0' && ch <= '9' && (input[i + 1] === '>' || input[i + 1] === '<'))) {
      const hasFd = ch !== '>';
      const opIdx = hasFd ? i + 1 : i;
      if (!hasFd && input[opIdx + 1] === '(') {
        const grp = consumeParenGroup(input, opIdx + 1);
        nestedCommands.push(grp.content);
        i = grp.end;
        continue;
      }
      if (input[opIdx] === '<') {
        if (input[opIdx + 1] === '<' && input[opIdx + 2] === '<') {
          expectingHereString = true;
          i = opIdx + 3;
        } else if (input[opIdx + 1] === '<') {
          expectingHeredocDelim = true;
          heredocStripTabs = input[opIdx + 2] === '-';
          i = opIdx + (heredocStripTabs ? 3 : 2);
        } else {
          expectingInputRedir = true;
          i = opIdx + 1;
        }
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
      if (c === '$' && input[i + 1] === "'") {
        quoted = true;
        i += 2;
        while (i < n && input[i] !== "'") {
          if (input[i] === '\\' && i + 1 < n) {
            const esc = input[i + 1]!;
            if (esc === 'n') {
              value += '\n';
              i += 2;
            } else if (esc === 'r') {
              value += '\r';
              i += 2;
            } else if (esc === 't') {
              value += '\t';
              i += 2;
            } else if (esc === 'x' && i + 3 < n && /^[0-9a-fA-F]{2}$/.test(input.slice(i + 2, i + 4))) {
              value += String.fromCharCode(Number.parseInt(input.slice(i + 2, i + 4), 16));
              i += 4;
            } else {
              value += esc;
              i += 2;
            }
            continue;
          }
          value += input[i]!;
          i += 1;
        }
        if (i >= n) unclosedQuote = true;
        else i += 1;
        continue;
      }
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
      if (c === '\\' && expectingHeredocDelim && i + 1 < n && input[i + 1] !== '\n') {
        quoted = true;
        value += input[i + 1]!;
        i += 2;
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
    } else if (expectingHeredocDelim) {
      expectingHeredocDelim = false;
      if (tok.value.length > 0) {
        pendingHeredocs.push({
          delimiter: tok.value,
          stripTabs: heredocStripTabs,
          quoted: tok.quoted,
          segIndex: segments.length,
        });
      }
    } else if (expectingHereString) {
      hereStrings.push(tok);
      expectingHereString = false;
    } else if (expectingInputRedir) {
      expectingInputRedir = false;
    } else {
      tokens.push(tok);
    }
  }
  flushSegment();
  return { segments, unclosedQuote };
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
      !tok.quoted &&
      tok.value.includes('\\') &&
      !/^[a-z]:\\/i.test(tok.value)
    ) {
      const unescaped = tok.value.replaceAll('\\', '').toLowerCase().replace(/\.exe$/, '');
      if (unescaped === 'git' || unescaped === 'eval') base = unescaped;
    }
    if (base === 'xargs') {
      viaXargs = true;
      idx = skipFlagsWithValues(rawTokens, idx + 1, new Set(['-I', '-n', '-L', '-P', '-d', '-E'])).idx;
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
    return { cmd: base, args: rawTokens.slice(idx + 1), viaXargs, cwdOverrides, cwdOverrideInvalid };
  }
  return null;
}

/**
 * Pure Isomorphic `sed` Flag & Script Mutation Inspector (`collab-shell-sed.ts`).
 * - Parses short, attached, clustered, and long `sed` flags (`-i`, `-e`, `-f`, `--in-place`, `--expression`, `--file`)
 * - Scans static inline `sed` scripts for `w`, `W`, and substitute `w` file-write commands
 * - Fails closed on `-f`/`--file` script files, dynamic inline scripts, missing script args, empty `w` targets, and GNU `e`/`s///e` shell execution
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import { matchGnuLongOption, SED_LONG_OPTIONS } from './collab-shell-long-opts.js';
import type { MutationExtraction, ShellToken } from './collab-shell-windows.js';

const NO_MUTATION: MutationExtraction = { mutating: false, rule: '', targets: [] };
const SAFE_NULL_DEVICES = new Set(['/dev/null', 'nul', 'null', '$null']);

interface InlineSedScript {
  value: string;
  dynamic: boolean;
}

interface SedScriptWriteScan {
  targets: string[];
  emptyTarget: boolean;
  hasShellExec: boolean;
  nestedCommands: string[];
}

function isSafeNullTarget(raw: string): boolean {
  return SAFE_NULL_DEVICES.has(raw.trim().toLowerCase());
}

function skipHorizontalSpaces(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
  return i;
}

function skipLine(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && src[i] !== '\n') i += 1;
  return i;
}

function skipToCommandBoundary(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && src[i] !== ';' && src[i] !== '}' && src[i] !== '\n') i += 1;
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

function skipDelimitedRegex(src: string, startIdx: number, delim: string): number {
  let i = startIdx;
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
    if (ch === delim) return i + 1;
    i += 1;
  }
  return i;
}

function skipDelimitedReplacement(src: string, startIdx: number, delim: string): number {
  let i = startIdx;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === delim) return i + 1;
    if (ch === '\n') return i;
    i += 1;
  }
  return i;
}

function skipDelimitedPlain(src: string, startIdx: number, delim: string): number {
  let i = startIdx;
  while (i < src.length && src[i] !== '\n') {
    const ch = src[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === delim) return i + 1;
    i += 1;
  }
  return i;
}

function skipTextCommandBody(src: string, idx: number): number {
  let i = skipHorizontalSpaces(src, idx);
  if (src[i] === '\\' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
    i += src[i + 1] === '\r' ? 3 : 2;
  }
  while (i < src.length) {
    const lineEnd = skipLine(src, i);
    const trimmedEnd = lineEnd > i && src[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    let backslashes = 0;
    for (let k = trimmedEnd - 1; k >= i && src[k] === '\\'; k -= 1) backslashes += 1;
    i = lineEnd;
    if (backslashes % 2 === 1 && i < src.length && src[i] === '\n') {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function readWriteFilename(src: string, idx: number): { target: string; nextIdx: number } {
  const start = skipHorizontalSpaces(src, idx);
  const end = skipLine(src, start);
  const raw = src.slice(start, end).replace(/\r$/, '').trim();
  return { target: raw, nextIdx: end };
}

function skipAddresses(src: string, idx: number): number {
  let i = idx;
  while (i < src.length) {
    i = skipHorizontalSpaces(src, i);
    const ch = src[i];
    if (!ch) break;
    if ((ch >= '0' && ch <= '9') || ch === '$' || ch === ',' || ch === '~' || ch === '+' || ch === '!') {
      i += 1;
      continue;
    }
    if (ch === '/') {
      i = skipDelimitedRegex(src, i + 1, '/');
      while (i < src.length && (src[i] === 'I' || src[i] === 'M')) i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length && src[i + 1] !== '\n') {
      const delim = src[i + 1]!;
      i = skipDelimitedRegex(src, i + 2, delim);
      while (i < src.length && (src[i] === 'I' || src[i] === 'M')) i += 1;
      continue;
    }
    break;
  }
  return i;
}

function scanSedScriptWrites(script: string): SedScriptWriteScan {
  const targets: string[] = [];
  const nestedCommands: string[] = [];
  let emptyTarget = false;
  let hasShellExec = false;
  let i = 0;

  const recordWriteTarget = (target: string): void => {
    if (!target) {
      emptyTarget = true;
      return;
    }
    if (!isSafeNullTarget(target)) targets.push(target);
  };

  while (i < script.length) {
    const ch = script[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ';' || ch === '{' || ch === '}') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      i = skipLine(script, i + 1);
      continue;
    }

    i = skipAddresses(script, i);
    if (i >= script.length) break;

    const cmd = script[i]!;
    if (cmd === ';' || cmd === '\n' || cmd === '\r' || cmd === '{' || cmd === '}') {
      i += 1;
      continue;
    }
    if (cmd === '#') {
      i = skipLine(script, i + 1);
      continue;
    }

    if (cmd === 'e') {
      hasShellExec = true;
      const lineEnd = skipLine(script, i + 1);
      const body = script.slice(i + 1, lineEnd).trim();
      if (body) nestedCommands.push(body);
      i = lineEnd;
      continue;
    }

    if (cmd === 'w' || cmd === 'W') {
      const parsed = readWriteFilename(script, i + 1);
      recordWriteTarget(parsed.target);
      i = parsed.nextIdx;
      continue;
    }

    if (cmd === 's') {
      const delim = script[i + 1];
      if (!delim || delim === '\n') {
        i += 1;
        continue;
      }
      i = skipDelimitedRegex(script, i + 2, delim);
      i = skipDelimitedReplacement(script, i, delim);
      while (i < script.length) {
        const flag = script[i]!;
        if (flag === ';' || flag === '}' || flag === '\n') break;
        if (flag === 'e') {
          hasShellExec = true;
        }
        if (flag === 'w' || flag === 'W') {
          const parsed = readWriteFilename(script, i + 1);
          recordWriteTarget(parsed.target);
          i = parsed.nextIdx;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (cmd === 'y') {
      const delim = script[i + 1];
      if (!delim || delim === '\n') {
        i += 1;
        continue;
      }
      i = skipDelimitedPlain(script, i + 2, delim);
      i = skipDelimitedPlain(script, i, delim);
      continue;
    }

    if (cmd === 'a' || cmd === 'i' || cmd === 'c') {
      i = skipTextCommandBody(script, i + 1);
      continue;
    }

    if (cmd === 'r' || cmd === 'R') {
      i = skipLine(script, i + 1);
      continue;
    }

    if (cmd === ':' || cmd === 'b' || cmd === 't' || cmd === 'T') {
      i = skipToCommandBoundary(script, i + 1);
      continue;
    }

    i = skipToCommandBoundary(script, i + 1);
  }

  return { targets, emptyTarget, hasShellExec, nestedCommands };
}

function makeSedMutation(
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

export function inspectSedMutation(args: readonly ShellToken[], viaXargs: boolean): MutationExtraction {
  let inPlace = false;
  let hasScriptFlag = false;
  let hasScriptFile = false;
  let missingScriptArg = false;
  let unsafeLongOpt: string | null = null;
  const inlineScripts: InlineSedScript[] = [];
  const pos: ShellToken[] = [];
  let endOpts = false;

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('--') && v.length > 2) {
      const matched = matchGnuLongOption(v, SED_LONG_OPTIONS);
      if (matched.status !== 'matched') {
        unsafeLongOpt ??= `sed long option '${v}' is ${matched.status} and is blocked fail-closed.`;
      } else if (matched.name === 'in-place') {
        inPlace = true;
      } else if (matched.name === 'expression') {
        hasScriptFlag = true;
        if (matched.hasValue) {
          inlineScripts.push({ value: matched.value ?? '', dynamic: tok.dynamic });
        } else {
          const next = args[++i];
          if (next) inlineScripts.push({ value: next.value, dynamic: next.dynamic });
          else missingScriptArg = true;
        }
      } else if (matched.name === 'file') {
        hasScriptFlag = true;
        hasScriptFile = true;
        if (!matched.hasValue && i + 1 < args.length) i += 1;
      } else if (matched.name === 'line-length') {
        if (!matched.hasValue && i + 1 < args.length) i += 1;
      }
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      for (let j = 1; j < v.length; j += 1) {
        const ch = v[j]!;
        if (ch === 'i') {
          inPlace = true;
          if (j + 1 === v.length && i + 1 < args.length && args[i + 1]!.value === '' && args[i + 1]!.quoted) {
            i += 1;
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
            else missingScriptArg = true;
          }
          break;
        }
        if (ch === 'f') {
          hasScriptFlag = true;
          hasScriptFile = true;
          if (j + 1 === v.length && i + 1 < args.length) i += 1;
          break;
        }
        if (ch === 'l') {
          if (j + 1 < v.length && /^\d+$/.test(v.slice(j + 1))) break;
          if (j + 1 === v.length && i + 1 < args.length && /^\d+$/.test(args[i + 1]!.value)) {
            i += 1;
            break;
          }
        }
      }
      continue;
    }
    pos.push(tok);
  }

  if (!hasScriptFlag && pos.length > 0) {
    inlineScripts.push({ value: pos[0]!.value, dynamic: pos[0]!.dynamic });
  }

  const rule = inPlace ? 'sed_in_place' : 'sed_script_write';
  if (hasScriptFile) {
    return makeSedMutation(rule, [], 'sed -f/--file script file cannot be statically inspected and is blocked fail-closed.');
  }
  if (missingScriptArg) {
    return makeSedMutation(rule, [], 'sed -e/--expression is missing its script argument.');
  }
  if (inlineScripts.some((script) => script.dynamic)) {
    return makeSedMutation(rule, [], 'sed inline script uses dynamic expansion and is blocked fail-closed.');
  }

  const writeTargets: ShellToken[] = [];
  const nestedCommands: string[] = [];
  let emptyWriteTarget = false;
  let hasShellExec = false;
  for (const script of inlineScripts) {
    const scan = scanSedScriptWrites(script.value);
    if (scan.emptyTarget) emptyWriteTarget = true;
    if (scan.hasShellExec) hasShellExec = true;
    nestedCommands.push(...scan.nestedCommands);
    for (const target of scan.targets) {
      writeTargets.push({ value: target, quoted: false, dynamic: false, hasGlob: false });
    }
  }
  const nestedScript = nestedCommands.length > 0 ? nestedCommands.join('\n') : undefined;

  if (hasShellExec) {
    return makeSedMutation(
      'sed_script_exec',
      writeTargets,
      'sed script uses GNU e shell execution and is blocked fail-closed.',
      nestedScript,
    );
  }

  if (unsafeLongOpt) {
    return makeSedMutation(rule, writeTargets, unsafeLongOpt);
  }

  if (emptyWriteTarget) {
    return makeSedMutation(rule, writeTargets, 'sed script contains a file-write command with an empty target path.');
  }

  const inPlaceTargets = inPlace ? (hasScriptFlag ? pos : pos.slice(1)) : [];
  if (!inPlace && writeTargets.length === 0) return NO_MUTATION;

  const targets = [...inPlaceTargets, ...writeTargets];
  const unparseable =
    inPlace && (inPlaceTargets.length === 0 || viaXargs)
      ? 'sed -i has dynamic or missing target files.'
      : undefined;
  return makeSedMutation(rule, targets, unparseable);
}

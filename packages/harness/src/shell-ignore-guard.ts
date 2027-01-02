/**
 * Pure Isomorphic Shell Ignore Target Extractor (`shell-ignore-guard.ts`).
 * - Extracts file/directory read & write targets from shell commands and redirections
 *   for `.osmatignore` enforcement across `exec_shell` and interactive terminals.
 * - Reuses `tokenizeSegments`, `unwrapCommand`, CWD tracking, and copy/move target helpers.
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import { isAwkVarAssignment, scanAwkInlineScript } from './collab-shell-awk.js';
import {
  GAWK_FILE_WRITING_LONG_OPTIONS,
  GAWK_LONG_OPTIONS,
  matchGnuLongOption,
  SED_LONG_OPTIONS,
} from './collab-shell-long-opts.js';
import {
  advanceSegmentCwd,
  applyDirectCwdBuiltin,
  createCwdTracker,
  type ShellCwdTracker,
} from './collab-shell-cwd.js';
import { collectPositionalArgs, resolveCopyMoveTargets } from './collab-shell-targets.js';
import {
  foldCwdTargets,
  joinRelativePrefix,
  tokenizeSegments,
  unwrapCommand,
  type CwdState,
} from './collab-shell-tokenizer.js';
import type { ShellToken } from './collab-shell-windows.js';

export type ShellIgnoreTargetKind = 'read' | 'write';

export interface ShellIgnoreTarget {
  /** Extracted target path (with tracked relative CWD applied when relative). */
  path: string;
  /** Whether the command reads or mutates/writes the target. */
  kind: ShellIgnoreTargetKind;
  /** True when the token contained unquoted glob wildcards (`*`, `?`, `[`). */
  hasGlob: boolean;
  /** True when the token contained variable or command substitution (`$...`). */
  dynamic: boolean;
  /** Command or redirection source label (e.g. `'cat'`, `'redir_in'`, `'redir_out'`). */
  source: string;
}

export interface ShellIgnoreExtractionResult {
  targets: ShellIgnoreTarget[];
}

const MAX_NESTED_DEPTH = 3;
const SAFE_NULL_DEVICES = new Set(['/dev/null', 'nul', 'null', '$null']);
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'pwsh', 'powershell']);

const SIMPLE_READ_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  cat: new Set(),
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '--lines', '--bytes', '--pid', '-s', '--sleep-interval']),
  less: new Set(['-b', '-h', '-j', '-o', '-O', '-p', '-P', '-t', '-T', '-x', '-y', '-z']),
  more: new Set(['-n']),
  cut: new Set(['-b', '-c', '-d', '-f', '--bytes', '--characters', '--delimiter', '--fields', '--output-delimiter']),
  wc: new Set(['--files0-from']),
  base64: new Set(['-w', '--wrap']),
};

const GREP_VALUE_FLAGS = new Set([
  '-A', '-B', '-C', '-m', '--max-count', '--label', '--include', '--exclude',
  '--exclude-dir', '--color', '--colour', '-D', '-d', '--devices', '--directories',
]);

const RG_VALUE_FLAGS = new Set([
  '-A', '-B', '-C', '-m', '--max-count', '-g', '--glob', '--iglob', '-t', '--type',
  '-T', '--type-not', '--type-add', '-j', '--threads', '-M', '--max-columns',
  '--max-depth', '-d', '--color', '--colors', '--encoding', '-E', '--engine',
  '--path-separator', '--pre', '--pre-glob', '-r', '--replace', '--sort', '--sortr',
]);

const SORT_VALUE_FLAGS = new Set([
  '-k', '-t', '-T', '-S', '--key', '--field-separator', '--temporary-directory', '--buffer-size',
]);
const UNIQ_VALUE_FLAGS = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']);
const CP_VALUE_FLAGS = new Set(['-S', '--suffix', '--backup', '--preserve', '--no-preserve', '--reflink', '--sparse']);
const MV_LN_VALUE_FLAGS = new Set(['-S', '--suffix', '--backup']);
const INSTALL_VALUE_FLAGS = new Set(['-g', '-m', '-o', '-S', '--group', '--mode', '--owner', '--suffix']);
const TOUCH_VALUE_FLAGS = new Set(['-d', '-t', '--date']);
const GET_CONTENT_VALUE_FLAGS = new Set([
  '-totalcount', '-head', '-tail', '-first', '-last', '-encoding', '-delimiter', '-readcount', '-filter', '-include', '-exclude',
]);

function isIgnoredSpecialTarget(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-') return true;
  return SAFE_NULL_DEVICES.has(trimmed.toLowerCase());
}

function makeTarget(
  tok: ShellToken,
  cwd: CwdState,
  kind: ShellIgnoreTargetKind,
  source: string,
): ShellIgnoreTarget | null {
  const raw = tok.value.trim();
  if (isIgnoredSpecialTarget(raw)) return null;
  const resolved = !cwd.invalid && cwd.prefix ? joinRelativePrefix(cwd.prefix, raw) : raw;
  return {
    path: resolved,
    kind,
    hasGlob: tok.hasGlob,
    dynamic: tok.dynamic,
    source,
  };
}

function pushToken(
  out: ShellIgnoreTarget[],
  tok: ShellToken | undefined,
  cwd: CwdState,
  kind: ShellIgnoreTargetKind,
  source: string,
): void {
  if (!tok) return;
  const target = makeTarget(tok, cwd, kind, source);
  if (target) out.push(target);
}

function sliceTokenValue(tok: ShellToken, start: number): ShellToken {
  const value = tok.value.slice(start);
  return { value, quoted: tok.quoted, dynamic: tok.dynamic || value.includes('$'), hasGlob: tok.hasGlob };
}

function extractGrepOrRgTargets(
  cmd: string,
  args: readonly ShellToken[],
  valueFlags: ReadonlySet<string>,
  cwd: CwdState,
  out: ShellIgnoreTarget[],
): void {
  const pos: ShellToken[] = [];
  let hasExplicitPattern = false;
  let endOpts = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (v === '-e' || v === '--regexp') {
        hasExplicitPattern = true;
        if (i + 1 < args.length) i += 1;
        continue;
      }
      if (v.startsWith('--regexp=') || (v.startsWith('-e') && v.length > 2)) {
        hasExplicitPattern = true;
        continue;
      }
      if (v === '-f' || v === '--file') {
        hasExplicitPattern = true;
        if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', cmd);
        continue;
      }
      if (v.startsWith('--file=')) {
        hasExplicitPattern = true;
        pushToken(out, sliceTokenValue(tok, '--file='.length), cwd, 'read', cmd);
        continue;
      }
      if (v.startsWith('-f') && v.length > 2) {
        hasExplicitPattern = true;
        pushToken(out, sliceTokenValue(tok, 2), cwd, 'read', cmd);
        continue;
      }
      if (valueFlags.has(v) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    pos.push(tok);
  }
  const fileArgs = hasExplicitPattern ? pos : pos.slice(1);
  for (const t of fileArgs) pushToken(out, t, cwd, 'read', cmd);
}

function extractAwkTargets(args: readonly ShellToken[], cwd: CwdState, out: ShellIgnoreTarget[]): void {
  const pos: ShellToken[] = [];
  const inlineScripts: ShellToken[] = [];
  let hasProgram = false;
  let inPlace = false;
  let endOpts = false;

  const handleInclude = (tok: ShellToken | undefined): void => {
    if (!tok) return;
    const lower = tok.value.trim().toLowerCase();
    if (!tok.dynamic && (lower === 'inplace' || lower === 'inplace.awk')) {
      inPlace = true;
    } else {
      pushToken(out, tok, cwd, 'read', 'awk');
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
      const matched = matchGnuLongOption(v, GAWK_LONG_OPTIONS);
      if (matched.status === 'matched') {
        if (matched.name === 'file') {
          hasProgram = true;
          if (matched.hasValue) pushToken(out, sliceTokenValue(tok, matched.valueOffset), cwd, 'read', 'awk');
          else if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'awk');
        } else if (matched.name === 'exec') {
          hasProgram = true;
          endOpts = true;
          if (matched.hasValue) pushToken(out, sliceTokenValue(tok, matched.valueOffset), cwd, 'read', 'awk');
          else if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'awk');
        } else if (matched.name === 'source') {
          hasProgram = true;
          if (matched.hasValue) {
            inlineScripts.push({
              value: matched.value ?? '',
              quoted: tok.quoted,
              dynamic: tok.dynamic,
              hasGlob: tok.hasGlob,
            });
          } else if (i + 1 < args.length) {
            inlineScripts.push(args[++i]!);
          }
        } else if (matched.name === 'include') {
          if (matched.hasValue) handleInclude(sliceTokenValue(tok, matched.valueOffset));
          else if (i + 1 < args.length) handleInclude(args[++i]);
        } else if (
          (matched.name === 'load' || matched.name === 'field-separator' || matched.name === 'assign') &&
          !matched.hasValue &&
          i + 1 < args.length
        ) {
          i += 1;
        } else if (GAWK_FILE_WRITING_LONG_OPTIONS.has(matched.name) && matched.hasValue) {
          pushToken(out, sliceTokenValue(tok, matched.valueOffset), cwd, 'write', 'awk');
        }
      }
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      for (let j = 1; j < v.length; j += 1) {
        const ch = v[j]!;
        if (ch === 'f') {
          hasProgram = true;
          if (j + 1 < v.length) pushToken(out, sliceTokenValue(tok, j + 1), cwd, 'read', 'awk');
          else if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'awk');
          break;
        }
        if (ch === 'E') {
          hasProgram = true;
          endOpts = true;
          if (j + 1 < v.length) pushToken(out, sliceTokenValue(tok, j + 1), cwd, 'read', 'awk');
          else if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'awk');
          break;
        }
        if (ch === 'e') {
          hasProgram = true;
          if (j + 1 < v.length) inlineScripts.push(sliceTokenValue(tok, j + 1));
          else if (i + 1 < args.length) inlineScripts.push(args[++i]!);
          break;
        }
        if (ch === 'i') {
          if (j + 1 < v.length) handleInclude(sliceTokenValue(tok, j + 1));
          else if (i + 1 < args.length) handleInclude(args[++i]);
          break;
        }
        if (ch === 'l' || ch === 'F' || ch === 'v' || ch === 'W') {
          if (j + 1 === v.length && i + 1 < args.length) i += 1;
          break;
        }
      }
      continue;
    }
    pos.push(tok);
  }

  if (!hasProgram && pos.length > 0) {
    inlineScripts.push(pos[0]!);
  }
  for (const script of inlineScripts) {
    if (script.dynamic) continue;
    const scan = scanAwkInlineScript(script.value);
    for (const target of scan.outputTargets) {
      pushToken(out, { value: target, quoted: false, dynamic: false, hasGlob: false }, cwd, 'write', 'awk');
    }
  }

  const fileArgs = hasProgram ? pos : pos.slice(1);
  const fileKind: ShellIgnoreTargetKind = inPlace ? 'write' : 'read';
  for (const t of fileArgs) {
    if (isAwkVarAssignment(t)) continue;
    pushToken(out, t, cwd, fileKind, 'awk');
  }
}

function extractSedTargets(args: readonly ShellToken[], cwd: CwdState, out: ShellIgnoreTarget[]): void {
  const pos: ShellToken[] = [];
  let hasScript = false;
  let inPlace = false;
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
      if (matched.status === 'matched') {
        if (matched.name === 'in-place') {
          inPlace = true;
        } else if (matched.name === 'expression') {
          hasScript = true;
          if (!matched.hasValue && i + 1 < args.length) i += 1;
        } else if (matched.name === 'file') {
          hasScript = true;
          if (matched.hasValue) pushToken(out, sliceTokenValue(tok, matched.valueOffset), cwd, 'read', 'sed');
          else if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'sed');
        } else if (matched.name === 'line-length' && !matched.hasValue && i + 1 < args.length) {
          i += 1;
        }
      }
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (v === '-i' || v.startsWith('-i')) {
        inPlace = true;
        continue;
      }
      if (v === '-e') {
        hasScript = true;
        if (i + 1 < args.length) i += 1;
        continue;
      }
      if (v === '-f') {
        hasScript = true;
        if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'sed');
        continue;
      }
      // Handle combined short flags like -ni, -ne, -nf
      for (let k = 1; k < v.length; k += 1) {
        const ch = v[k]!;
        if (ch === 'i') {
          inPlace = true;
          break;
        }
        if (ch === 'e') {
          hasScript = true;
          if (k + 1 >= v.length && i + 1 < args.length) i += 1;
          break;
        }
        if (ch === 'f') {
          hasScript = true;
          if (k + 1 < v.length) {
            pushToken(out, sliceTokenValue(tok, k + 1), cwd, 'read', 'sed');
          } else if (i + 1 < args.length) {
            pushToken(out, args[++i], cwd, 'read', 'sed');
          }
          break;
        }
      }
      continue;
    }
    pos.push(tok);
  }
  const fileArgs = hasScript ? pos : pos.slice(1);
  const kind: ShellIgnoreTargetKind = inPlace ? 'write' : 'read';
  for (const t of fileArgs) pushToken(out, t, cwd, kind, 'sed');
}

function extractGetContentTargets(args: readonly ShellToken[], cwd: CwdState, out: ShellIgnoreTarget[]): void {
  let endOpts = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    const v = tok.value;
    const lower = v.toLowerCase();
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (lower === '-path' || lower === '-literalpath') {
        if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'get-content');
        continue;
      }
      if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) {
        const colon = v.indexOf(':');
        pushToken(out, sliceTokenValue(tok, colon + 1), cwd, 'read', 'get-content');
        continue;
      }
      if (GET_CONTENT_VALUE_FLAGS.has(lower) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    pushToken(out, tok, cwd, 'read', 'get-content');
  }
}

function extractInlineShellScript(args: readonly ShellToken[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value.toLowerCase();
    if (v === '-c' || v === '-lc' || v === '-command' || v === '-encodedcommand') {
      if (v === '-encodedcommand') return null;
      const next = args[i + 1];
      return next && !next.dynamic ? next.value : null;
    }
  }
  return null;
}

function extractCommandTargets(
  cmd: string,
  args: readonly ShellToken[],
  cwd: CwdState,
  out: ShellIgnoreTarget[],
  depth: number,
): void {
  if (!cmd) return;

  if (SHELL_WRAPPERS.has(cmd) && depth < MAX_NESTED_DEPTH) {
    const inline = extractInlineShellScript(args);
    if (inline) {
      inspectCommandString(inline, cwd.invalid ? '' : cwd.prefix, out, depth + 1);
    }
    return;
  }

  const simpleReadFlags = SIMPLE_READ_VALUE_FLAGS[cmd];
  if (simpleReadFlags) {
    const { pos } = collectPositionalArgs(args, simpleReadFlags);
    for (const t of pos) pushToken(out, t, cwd, 'read', cmd);
    return;
  }

  if (cmd === 'sort') {
    const pos: ShellToken[] = [];
    let endOpts = false;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      const v = tok.value;
      if (!endOpts && v === '--') { endOpts = true; continue; }
      if (!endOpts && v.startsWith('-') && v.length > 1) {
        if (v === '-o' || v === '--output') {
          if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'write', 'sort');
          continue;
        }
        if (v.startsWith('--output=')) {
          pushToken(out, sliceTokenValue(tok, '--output='.length), cwd, 'write', 'sort');
          continue;
        }
        if (SORT_VALUE_FLAGS.has(v) && i + 1 < args.length) i += 1;
        continue;
      }
      pos.push(tok);
    }
    for (const t of pos) pushToken(out, t, cwd, 'read', 'sort');
    return;
  }

  if (cmd === 'uniq') {
    const { pos } = collectPositionalArgs(args, UNIQ_VALUE_FLAGS);
    if (pos[0]) pushToken(out, pos[0], cwd, 'read', 'uniq');
    if (pos[1]) pushToken(out, pos[1], cwd, 'write', 'uniq');
    return;
  }

  if (cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep') {
    extractGrepOrRgTargets(cmd, args, GREP_VALUE_FLAGS, cwd, out);
    return;
  }
  if (cmd === 'rg') {
    extractGrepOrRgTargets('rg', args, RG_VALUE_FLAGS, cwd, out);
    return;
  }
  if (cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk' || cmd === 'nawk') {
    extractAwkTargets(args, cwd, out);
    return;
  }
  if (cmd === 'sed') {
    extractSedTargets(args, cwd, out);
    return;
  }
  if (cmd === 'get-content' || cmd === 'gc' || cmd === 'type') {
    extractGetContentTargets(args, cwd, out);
    return;
  }

  if (cmd === 'rm' || cmd === 'unlink' || cmd === 'rmdir' || cmd === 'tee') {
    const { pos } = collectPositionalArgs(args, new Set());
    for (const t of pos) pushToken(out, t, cwd, 'write', cmd);
    return;
  }

  if (cmd === 'touch') {
    const pos: ShellToken[] = [];
    let endOpts = false;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      const v = tok.value;
      if (!endOpts && v === '--') { endOpts = true; continue; }
      if (!endOpts && v.startsWith('-') && v.length > 1) {
        if (v === '-r' || v === '--reference') {
          if (i + 1 < args.length) pushToken(out, args[++i], cwd, 'read', 'touch');
          continue;
        }
        if (v.startsWith('--reference=')) {
          pushToken(out, sliceTokenValue(tok, '--reference='.length), cwd, 'read', 'touch');
          continue;
        }
        if (TOUCH_VALUE_FLAGS.has(v) && i + 1 < args.length) i += 1;
        continue;
      }
      pos.push(tok);
    }
    for (const t of pos) pushToken(out, t, cwd, 'write', 'touch');
    return;
  }

  if (cmd === 'chmod' || cmd === 'chown') {
    let hasReference = false;
    const pos: ShellToken[] = [];
    let endOpts = false;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!;
      const v = tok.value;
      if (!endOpts && v === '--') { endOpts = true; continue; }
      if (!endOpts && v.startsWith('-') && v.length > 1) {
        if (v === '--reference' && i + 1 < args.length) {
          hasReference = true;
          pushToken(out, args[++i], cwd, 'read', cmd);
          continue;
        }
        if (v.startsWith('--reference=')) {
          hasReference = true;
          pushToken(out, sliceTokenValue(tok, '--reference='.length), cwd, 'read', cmd);
          continue;
        }
        continue;
      }
      pos.push(tok);
    }
    const fileArgs = hasReference ? pos : pos.slice(1);
    for (const t of fileArgs) pushToken(out, t, cwd, 'write', cmd);
    return;
  }

  if (cmd === 'cp' || cmd === 'mv' || cmd === 'ln' || cmd === 'install') {
    const valueFlags = cmd === 'cp' ? CP_VALUE_FLAGS : cmd === 'install' ? INSTALL_VALUE_FLAGS : MV_LN_VALUE_FLAGS;
    const { pos, targetDir, flags } = collectPositionalArgs(args, valueFlags);
    const sources = targetDir ? pos : pos.slice(0, -1);
    const srcKind: ShellIgnoreTargetKind = cmd === 'mv' ? 'write' : 'read';
    for (const s of sources) pushToken(out, s, cwd, srcKind, cmd);
    const resolved = resolveCopyMoveTargets({ pos, targetDir, flags, includeSources: false });
    for (const d of resolved.targets) pushToken(out, d, cwd, 'write', cmd);
    return;
  }

  if (cmd === 'dd') {
    for (const tok of args) {
      if (tok.value.startsWith('if=')) {
        pushToken(out, sliceTokenValue(tok, 3), cwd, 'read', 'dd');
      } else if (tok.value.startsWith('of=')) {
        pushToken(out, sliceTokenValue(tok, 3), cwd, 'write', 'dd');
      }
    }
  }
}

function inspectCommandString(
  command: string,
  initialCwd: string | undefined,
  out: ShellIgnoreTarget[],
  depth: number,
): void {
  const { segments } = tokenizeSegments(command);
  const tracker: ShellCwdTracker = createCwdTracker(initialCwd);

  for (const seg of segments) {
    advanceSegmentCwd(tracker, seg);

    for (const redir of seg.redirections) {
      pushToken(out, redir, tracker.cwdState, 'write', 'redir_out');
    }
    for (const inRedir of seg.inputRedirections) {
      pushToken(out, inRedir, tracker.cwdState, 'read', 'redir_in');
    }

    if (depth < MAX_NESTED_DEPTH) {
      for (const nested of seg.nestedCommands) {
        inspectCommandString(nested, tracker.cwdState.invalid ? '' : tracker.cwdState.prefix, out, depth + 1);
      }
    }

    if (seg.tokens.length === 0) continue;
    const unwrapped = unwrapCommand(seg.tokens);
    if (!unwrapped || !unwrapped.cmd) continue;

    if (applyDirectCwdBuiltin(tracker, seg, unwrapped.cmd, unwrapped.args)) {
      continue;
    }

    const effectiveCwd = foldCwdTargets(tracker.cwdState, unwrapped.cwdOverrides, unwrapped.cwdOverrideInvalid);
    extractCommandTargets(unwrapped.cmd, unwrapped.args, effectiveCwd, out, depth);
  }
}

export function extractShellIgnoreTargets(command: string, initialCwd?: string): ShellIgnoreExtractionResult {
  const targets: ShellIgnoreTarget[] = [];
  if (!command || !command.trim()) return { targets };
  inspectCommandString(command, initialCwd, targets, 0);
  return { targets };
}

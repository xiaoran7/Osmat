/**
 * Pure Isomorphic Shell & Script Interpreter Stdin Inspector (`collab-shell-stdin.ts`).
 * - Extracts static scripts piped or redirected via heredoc / here-string / process substitution into shell or script interpreters
 * - Handles `sh`/`bash`/`zsh`/etc., `source`/`.` (including `/dev/stdin`), and `node`/`python`/`python3`/`perl`/`ruby`
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import { tokenizeSegments, type ParsedSegment } from './collab-shell-tokenizer.js';
import { unwrapCommand } from './collab-shell-unwrap.js';
import type { MutationExtraction, ShellToken } from './collab-shell-windows.js';

export const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh']);

export const NODE_WRITE_RE =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rmSync|unlink|unlinkSync|rename|renameSync|mkdir|mkdirSync|copyFile|copyFileSync|cpSync|truncate|truncateSync|chmod|chmodSync|chown|chownSync|symlink|symlinkSync|link|linkSync|createWriteStream|openSync)\b|\bfs\s*\.\s*(?:promises\s*\.\s*)?(?:write|append|rm|unlink|rename|mkdir|copy|cp|truncate|chmod|chown|symlink|link|open|createWriteStream)/i;

export const PYTHON_WRITE_RE =
  /\b(?:open\s*\([^)]*['"][^'"]*[wax+]|write_text|write_bytes|(?:os|pathlib)\.(?:remove|unlink|rename|replace|mkdir|makedirs|rmdir|chmod|chown|truncate|symlink|link)|shutil\.(?:copy|copy2|copyfile|copytree|move|rmtree)|\.unlink\s*\(|\.write\s*\(|\.mkdir\s*\(|\.rmdir\s*\(|\.rename\s*\(|\.replace\s*\(|\.touch\s*\()/i;

export const PERL_RUBY_WRITE_RE =
  /\b(?:open\s*\([^)]*[>]|unlink|rename|mkdir|rmdir|File\.write|File\.open\s*\([^)]*['"][wax+]|File\.delete|FileUtils\.)/i;

const SCRIPT_INTERPRETER_WRITE_RES: Record<string, RegExp> = {
  node: NODE_WRITE_RE,
  python: PYTHON_WRITE_RE,
  python3: PYTHON_WRITE_RE,
  perl: PERL_RUBY_WRITE_RE,
  ruby: PERL_RUBY_WRITE_RE,
};

function extractStaticStdoutScripts(seg: ParsedSegment | undefined): { scripts: string[]; opaque: boolean } {
  if (!seg) return { scripts: [], opaque: true };
  const up = unwrapCommand(seg.tokens);
  if (!up) return { scripts: [], opaque: true };
  if (up.cmd === 'cat') {
    const hasFileArg = up.args.some((t) => t.value !== '-' && !t.value.startsWith('-'));
    const scripts = [...seg.heredocs.map((h) => h.body), ...seg.hereStrings.map((t) => t.value)];
    const opaque = hasFileArg || scripts.length === 0 || seg.hereStrings.some((t) => t.dynamic);
    return { scripts, opaque };
  }
  if (up.cmd === 'echo') {
    let idx = 0;
    while (idx < up.args.length && /^-[neE]+$/.test(up.args[idx]!.value)) idx += 1;
    const rest = up.args.slice(idx);
    return { scripts: [rest.map((t) => t.value).join(' ')], opaque: rest.some((t) => t.dynamic) };
  }
  if (up.cmd === 'printf') {
    const rest = up.args[0]?.value === '--' ? up.args.slice(1) : up.args;
    if (rest.length === 0) return { scripts: [], opaque: false };
    const opaque = rest.some((t) => t.dynamic);
    if (rest.length >= 2 && /^%s(?:\\n|\n)?$/.test(rest[0]!.value)) {
      return { scripts: [rest.slice(1).map((t) => t.value).join('\n')], opaque };
    }
    return { scripts: [rest.map((t) => t.value).join(' ')], opaque };
  }
  return { scripts: [], opaque: true };
}

function isStdinSourceTarget(args: readonly ShellToken[]): boolean {
  const first = args[0]?.value === '--' ? args[1] : args[0];
  if (!first) return false;
  const v = first.value.trim();
  return v === '/dev/stdin' || v === '/dev/fd/0' || v === '/proc/self/fd/0';
}

export function collectShellStdinScripts(
  seg: ParsedSegment,
  prevSeg: ParsedSegment | undefined,
  cmd: string,
  args: readonly ShellToken[],
  hasInlineScript: boolean,
): { scripts: string[]; opaque: boolean } {
  const isShell = SHELL_INTERPRETERS.has(cmd);
  const isSource = cmd === 'source' || cmd === '.';
  if (!isShell && !isSource) return { scripts: [], opaque: false };

  const scripts: string[] = [];
  let opaque = false;

  if ((isShell && !hasInlineScript) || (isSource && isStdinSourceTarget(args))) {
    for (const hd of seg.heredocs) scripts.push(hd.body);
    for (const hs of seg.hereStrings) {
      scripts.push(hs.value);
      if (hs.dynamic) opaque = true;
    }
    if (seg.prevOp === '|') {
      const piped = extractStaticStdoutScripts(prevSeg);
      scripts.push(...piped.scripts);
      if (piped.opaque) opaque = true;
    }
  }

  for (const ps of seg.processSubs) {
    const subTok = tokenizeSegments(ps);
    if (subTok.unclosedQuote || subTok.segments.length !== 1) {
      opaque = true;
    } else {
      const extracted = extractStaticStdoutScripts(subTok.segments[0]);
      scripts.push(...extracted.scripts);
      if (extracted.opaque) opaque = true;
    }
  }

  return { scripts, opaque };
}

export interface InlineScriptFlagMatch {
  attachedCode?: string;
  perlInPlace?: boolean;
}

export function matchInlineScriptFlag(cmd: string, v: string): InlineScriptFlagMatch | null {
  if (cmd === 'node') {
    if (v === '-e' || v === '--eval' || v === '-p' || v === '--print' || v === '-pe' || v === '-ep') return {};
    if (v.startsWith('--eval=')) return { attachedCode: v.slice('--eval='.length) };
    if (v.startsWith('--print=')) return { attachedCode: v.slice('--print='.length) };
    if ((v.startsWith('-e') || v.startsWith('-p')) && v.length > 2) return { attachedCode: v.slice(2) };
    return null;
  }
  if (cmd === 'python' || cmd === 'python3') {
    const pyMatch = /^-[bBdEiIOqsSuvx]*c(.*)$/s.exec(v);
    return pyMatch ? (pyMatch[1] ? { attachedCode: pyMatch[1] } : {}) : null;
  }
  if (cmd === 'ruby') {
    const rbMatch = /^-[alnpsvw]*e(.*)$/s.exec(v);
    return rbMatch ? (rbMatch[1] ? { attachedCode: rbMatch[1] } : {}) : null;
  }
  if (cmd === 'perl') {
    const perlMatch = /^-([aclnpstTuUwWi]*)[eE](.*)$/s.exec(v);
    if (!perlMatch) return null;
    const perlInPlace = perlMatch[1]!.includes('i');
    return perlMatch[2] ? { attachedCode: perlMatch[2], perlInPlace } : { perlInPlace };
  }
  return null;
}

function scriptInterpreterReadsStdin(cmd: string, args: ShellToken[]): boolean {
  const isPython = cmd === 'python' || cmd === 'python3';
  const valueFlags =
    cmd === 'node'
      ? new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '-C', '--conditions', '--env-file'])
      : cmd === 'ruby'
        ? new Set(['-e', '-I', '-r', '-C', '-E', '-K', '-F'])
        : cmd === 'perl'
          ? new Set(['-e', '-E', '-I', '-M', '-m', '-f'])
          : new Set(['-c', '-m', '-W', '-X', '--check-hash-based-pycs']);
  let endOpts = false;
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (matchInlineScriptFlag(cmd, v) !== null || (isPython && /^-[bBdEiIOqsSuvx]*m/.test(v))) {
        return false;
      }
      if ((valueFlags.has(v) || (isPython && /^-[bBdEiIOqsSuvx]*[WX]$/.test(v))) && i + 1 < args.length) i += 1;
      continue;
    }
    if (v === '-' && isPython) return true;
    if (v !== '-') return false;
  }
  return true;
}

export function inspectScriptInterpreterStdin(
  seg: ParsedSegment,
  prevSeg: ParsedSegment | undefined,
  cmd: string,
  args: ShellToken[],
): MutationExtraction | null {
  const re = SCRIPT_INTERPRETER_WRITE_RES[cmd];
  if (!re || !scriptInterpreterReadsStdin(cmd, args)) return null;
  const scripts: string[] = [...seg.heredocs.map((h) => h.body), ...seg.hereStrings.map((t) => t.value)];
  if (seg.prevOp === '|') {
    scripts.push(...extractStaticStdoutScripts(prevSeg).scripts);
  }
  for (const ps of seg.processSubs) {
    const subTok = tokenizeSegments(ps);
    if (!subTok.unclosedQuote && subTok.segments.length === 1) {
      scripts.push(...extractStaticStdoutScripts(subTok.segments[0]).scripts);
    }
  }
  if (scripts.some((s) => re.test(s))) {
    return {
      mutating: true,
      rule: 'inline_script_write',
      targets: [],
      unparseable: `Stdin ${cmd} script performs file mutation.`,
    };
  }
  return null;
}

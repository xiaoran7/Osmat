/**
 * Pure Isomorphic Shell Target Parsing & Directory-Target Expansion (`collab-shell-targets.ts`).
 * - Parses positional arguments and `-t` / `--target-directory` flags
 * - Expands `<dest>/<basename(src)>` for `cp`, `mv`, `git mv`, `ln`, and `install`
 * - Preserves fail-closed dynamic/glob markers and normalizes workspace-relative targets
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { ShellToken } from './collab-shell-windows.js';

export function normalizeShellRelPath(raw: string): string {
  const slashed = (raw ?? '').trim().replaceAll('\\', '/');
  if (!slashed || slashed.includes('\0') || slashed.startsWith('/')) return '';
  const stack: string[] = [];
  for (const seg of slashed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return '';
      stack.pop();
      continue;
    }
    if (stack.length === 0 && /^[a-z]:/i.test(seg)) return '';
    stack.push(seg);
  }
  return stack.join('/');
}

export interface CollectPositionalArgsOptions {
  parseTargetDir?: boolean;
}

function isLongFlagPrefix(optName: string, canonical: string, minPrefix: string): boolean {
  return optName.length >= minPrefix.length && canonical.startsWith(optName);
}

export function hasInstallDirectoryFlag(flags: ReadonlySet<string>): boolean {
  if (flags.has('-d') || flags.has('--directory')) return true;
  for (const f of flags) {
    if (f.startsWith('--') && !f.includes('=') && isLongFlagPrefix(f, '--directory', '--di')) {
      return true;
    }
  }
  return false;
}

function sliceAttachedToken(tok: ShellToken, start: number): ShellToken {
  return { ...tok, value: tok.value.slice(start) };
}

export function collectPositionalArgs(
  args: readonly ShellToken[],
  valueFlags: ReadonlySet<string>,
  options?: CollectPositionalArgsOptions,
): { pos: ShellToken[]; targetDir?: ShellToken; flags: Set<string> } {
  const pos: ShellToken[] = [];
  const flags = new Set<string>();
  const parseTargetDir = options?.parseTargetDir === true;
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
      if (v.startsWith('--')) {
        const eqIdx = v.indexOf('=');
        const optName = eqIdx >= 0 ? v.slice(0, eqIdx) : v;
        if (parseTargetDir && isLongFlagPrefix(optName, '--target-directory', '--t')) {
          flags.add('--target-directory');
          if (eqIdx >= 0) {
            targetDir = sliceAttachedToken(tok, eqIdx + 1);
          } else if (i + 1 < args.length) {
            targetDir = args[++i]!;
          }
        } else if (parseTargetDir && eqIdx < 0 && isLongFlagPrefix(optName, '--no-target-directory', '--no-t')) {
          flags.add('--no-target-directory');
        } else if (eqIdx < 0 && valueFlags.has(v) && i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      for (let j = 1; j < v.length; j += 1) {
        const ch = v[j]!;
        const shortFlag = `-${ch}`;
        flags.add(shortFlag);
        if (parseTargetDir && ch === 't') {
          if (j + 1 < v.length) {
            targetDir = sliceAttachedToken(tok, j + 1);
          } else if (i + 1 < args.length) {
            targetDir = args[++i]!;
          }
          break;
        }
        if (valueFlags.has(shortFlag)) {
          if (j + 1 === v.length && i + 1 < args.length) {
            i += 1;
          }
          break;
        }
      }
      continue;
    }
    pos.push(tok);
  }
  return { pos, targetDir, flags };
}

function basenameOfShellPath(raw: string): string {
  const norm = (raw ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (!norm) return '';
  const lastSlash = norm.lastIndexOf('/');
  const base = lastSlash >= 0 ? norm.slice(lastSlash + 1) : norm;
  if (!base || base === '.' || base === '..') return '';
  return base;
}

function isDefiniteDirectoryTarget(raw: string): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return false;
  return (
    trimmed.endsWith('/') ||
    trimmed.endsWith('\\') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.endsWith('/.') ||
    trimmed.endsWith('/..') ||
    trimmed.endsWith('\\.') ||
    trimmed.endsWith('\\..')
  );
}

function joinShellDestPath(dest: ShellToken, src: ShellToken): ShellToken {
  if (dest.dynamic || dest.hasGlob || !dest.value.trim()) {
    return dest;
  }
  if (src.dynamic || src.hasGlob || !src.value.trim()) {
    return {
      value: `${dest.value}/${src.value}`,
      quoted: false,
      dynamic: true,
      hasGlob: dest.hasGlob || src.hasGlob,
    };
  }
  const base = basenameOfShellPath(src.value);
  if (!base) {
    return {
      value: `${dest.value}/${src.value}`,
      quoted: false,
      dynamic: true,
      hasGlob: dest.hasGlob,
    };
  }
  const destNorm = dest.value.trim().replaceAll('\\', '/');
  const cleanDest = destNorm.replace(/\/+$/, '');
  const joined = cleanDest ? `${cleanDest}/${base}` : `/${base}`;
  return {
    value: joined,
    quoted: dest.quoted && src.quoted,
    dynamic: false,
    hasGlob: false,
  };
}

export function resolveCopyMoveTargets(params: {
  pos: readonly ShellToken[];
  targetDir?: ShellToken;
  flags?: ReadonlySet<string>;
  includeSources: boolean;
}): { valid: boolean; targets: ShellToken[] } {
  const { pos, targetDir, flags, includeSources } = params;
  const valid = targetDir ? pos.length >= 1 : pos.length >= 2;
  if (!valid) return { valid: false, targets: [] };

  const sources = targetDir ? pos : pos.slice(0, -1);
  const dest = targetDir ?? pos[pos.length - 1]!;
  const noTargetDirectory = Boolean(flags?.has('-T') || flags?.has('--no-target-directory'));
  const out: ShellToken[] = includeSources ? [...sources] : [];

  if (noTargetDirectory && !targetDir) {
    out.push(dest);
    return { valid: true, targets: out };
  }

  const definiteDir = Boolean(targetDir) || sources.length > 1 || isDefiniteDirectoryTarget(dest.value);
  if (definiteDir) {
    for (const src of sources) {
      out.push(joinShellDestPath(dest, src));
    }
    return { valid: true, targets: out };
  }

  // Ambiguous candidate directory: validate both `<dest>` and `<dest>/<basename(src)>`.
  out.push(dest);
  out.push(joinShellDestPath(dest, sources[0]!));
  return { valid: true, targets: out };
}

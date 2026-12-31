/**
 * Zero-Dependency `.osmatignore` Policy Engine (`workspace-ignore.ts`).
 * - Standard gitignore syntax: comments (`#`), blank lines, negation (`!`),
 *   root-anchored (`/`), directory-only (trailing `/`), `*`, `**`, `?`, character classes (`[...]`).
 * - Per-workspace-root cache keyed by `mtimeMs` and `size` (auto-reloads on live edits).
 * - Fail-closed when `.osmatignore` is unreadable, non-regular, binary, oversized, or malformed.
 * - Self-protects root `.osmatignore` from agent writes, edits, deletes, and shell mutations.
 * Author: Tanner
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { extractShellIgnoreTargets, globToRegExp } from '@osmat/harness';
import { canonicalizeSegment, isPathInsideRoot, isRelativeEscape } from './workspace-path-guard.js';

export const OSMATIGNORE_FILENAME = '.osmatignore';
const MAX_OSMATIGNORE_BYTES = 256 * 1024;
const MAX_POLICY_CACHE_ENTRIES = 128;

export type WorkspaceIgnoreAccessMode = 'read' | 'write';

export interface WorkspaceIgnoreRule {
  raw: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

export interface WorkspaceIgnorePolicy {
  status: 'absent' | 'loaded' | 'invalid';
  signature: string;
  error?: string;
  rules: readonly WorkspaceIgnoreRule[];
}

interface CachedIgnorePolicy {
  mtimeMs: number;
  size: number;
  policy: WorkspaceIgnorePolicy;
}

const policyCache = new Map<string, CachedIgnorePolicy>();

const ABSENT_POLICY: WorkspaceIgnorePolicy = {
  status: 'absent',
  signature: 'absent',
  rules: [],
};

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function stripTrailingUnescapedSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let slashes = 0;
    for (let j = end - 2; j >= 0 && line[j] === '\\'; j -= 1) slashes += 1;
    if (slashes % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
}

function compilePatternBody(pattern: string): { ok: true; regex: RegExp } | { ok: false; error: string } {
  let rx = '^';
  let i = 0;
  const n = pattern.length;

  while (i < n) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      if (i + 1 >= n) {
        return { ok: false, error: 'trailing unescaped backslash' };
      }
      rx += escapeRegexChar(pattern[i + 1]!);
      i += 2;
      continue;
    }
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // Consume consecutive stars
        let j = i + 2;
        while (j < n && pattern[j] === '*') j += 1;
        const prevIsStartOrSlash = i === 0 || pattern[i - 1] === '/';
        const nextIsEnd = j === n;
        const nextIsSlash = j < n && pattern[j] === '/';
        if (prevIsStartOrSlash && nextIsSlash) {
          rx += '(?:.*/)?';
          i = j + 1;
          continue;
        }
        // Only a complete ** path segment can span directory boundaries.
        rx += prevIsStartOrSlash && nextIsEnd ? '.*' : '[^/]*';
        i = j;
        continue;
      }
      rx += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      rx += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (j >= n) return { ok: false, error: 'unclosed character class "["' };
      let cls = '[';
      if (pattern[j] === '!' || pattern[j] === '^') {
        cls += '^';
        j += 1;
      }
      let closed = false;
      let firstInClass = true;
      while (j < n) {
        const c = pattern[j]!;
        if (c === ']' && !firstInClass) {
          closed = true;
          j += 1;
          break;
        }
        firstInClass = false;
        if (c === '\\') {
          if (j + 1 >= n) return { ok: false, error: 'unclosed character class "["' };
          cls += `\\${pattern[j + 1]!}`;
          j += 2;
          continue;
        }
        if (c === '[') {
          cls += '\\[';
        } else {
          cls += c;
        }
        j += 1;
      }
      if (!closed) return { ok: false, error: 'unclosed character class "["' };
      cls += ']';
      rx += cls;
      i = j;
      continue;
    }
    rx += escapeRegexChar(ch);
    i += 1;
  }

  rx += '$';
  try {
    const flags = process.platform === 'win32' ? 'i' : '';
    return { ok: true, regex: new RegExp(rx, flags) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'invalid pattern' };
  }
}

export function parseOsmatIgnoreContent(content: string): { ok: true; rules: WorkspaceIgnoreRule[] } | { ok: false; error: string } {
  if (content.includes('\0')) {
    return { ok: false, error: 'WorkspaceIgnoreError: .osmatignore contains NUL bytes and cannot be parsed.' };
  }
  const lines = content.split('\n');
  const rules: WorkspaceIgnoreRule[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = (lines[idx] ?? '').replace(/\r$/, '');
    const stripped = stripTrailingUnescapedSpaces(rawLine);
    if (!stripped.trim()) continue;
    if (stripped.startsWith('#')) continue;

    let body = stripped;
    let negated = false;
    if (body.startsWith('!')) {
      negated = true;
      body = body.slice(1);
    }

    let dirOnly = false;
    if (body.endsWith('/')) {
      dirOnly = true;
      while (body.endsWith('/')) body = body.slice(0, -1);
    }
    if (!body) continue;

    let anchored = false;
    if (body.startsWith('/')) {
      anchored = true;
      while (body.startsWith('/')) body = body.slice(1);
    }
    if (!body) continue;
    if (body.includes('/')) {
      anchored = true;
    }

    const compiled = compilePatternBody(body);
    if (!compiled.ok) {
      return {
        ok: false,
        error: `WorkspaceIgnoreError: malformed rule in .osmatignore at line ${idx + 1} ("${rawLine.trim()}"): ${compiled.error}.`,
      };
    }

    rules.push({
      raw: rawLine,
      negated,
      dirOnly,
      anchored,
      regex: compiled.regex,
    });
  }

  return { ok: true, rules };
}

function setCachedPolicy(key: string, entry: CachedIgnorePolicy): void {
  if (!policyCache.has(key) && policyCache.size >= MAX_POLICY_CACHE_ENTRIES) {
    const oldest = policyCache.keys().next().value;
    if (oldest !== undefined) policyCache.delete(oldest);
  }
  policyCache.set(key, entry);
}

export function loadWorkspaceIgnorePolicy(realRoot: string): WorkspaceIgnorePolicy {
  const ignorePath = join(realRoot, OSMATIGNORE_FILENAME);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(ignorePath, { throwIfNoEntry: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 'invalid',
      signature: `invalid:stat:${msg}`,
      error: `WorkspaceIgnoreError: unable to stat .osmatignore (${msg}). Access blocked fail-closed.`,
      rules: [],
    };
  }

  if (!lst) {
    policyCache.delete(realRoot);
    return ABSENT_POLICY;
  }

  if (!lst.isFile()) {
    const policy: WorkspaceIgnorePolicy = {
      status: 'invalid',
      signature: `invalid:nonfile:${lst.mtimeMs}:${lst.size}`,
      error: 'WorkspaceIgnoreError: .osmatignore must be a regular file (symlinks and directories are rejected fail-closed).',
      rules: [],
    };
    setCachedPolicy(realRoot, { mtimeMs: lst.mtimeMs, size: lst.size, policy });
    return policy;
  }

  if (lst.size > MAX_OSMATIGNORE_BYTES) {
    const policy: WorkspaceIgnorePolicy = {
      status: 'invalid',
      signature: `invalid:size:${lst.mtimeMs}:${lst.size}`,
      error: `WorkspaceIgnoreError: .osmatignore exceeds ${MAX_OSMATIGNORE_BYTES} bytes limit. Access blocked fail-closed.`,
      rules: [],
    };
    setCachedPolicy(realRoot, { mtimeMs: lst.mtimeMs, size: lst.size, policy });
    return policy;
  }

  const cached = policyCache.get(realRoot);
  if (cached && cached.mtimeMs === lst.mtimeMs && cached.size === lst.size) {
    return cached.policy;
  }

  let rawContent: string;
  try {
    rawContent = readFileSync(ignorePath, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const policy: WorkspaceIgnorePolicy = {
      status: 'invalid',
      signature: `invalid:read:${lst.mtimeMs}:${lst.size}`,
      error: `WorkspaceIgnoreError: unable to read .osmatignore (${msg}). Access blocked fail-closed.`,
      rules: [],
    };
    // Do not cache transient/permission read failures permanently so fixing chmod takes effect immediately.
    policyCache.delete(realRoot);
    return policy;
  }

  const parsed = parseOsmatIgnoreContent(rawContent);
  const policy: WorkspaceIgnorePolicy = parsed.ok
    ? {
        status: 'loaded',
        signature: `loaded:${lst.mtimeMs}:${lst.size}`,
        rules: parsed.rules,
      }
    : {
        status: 'invalid',
        signature: `invalid:parse:${lst.mtimeMs}:${lst.size}`,
        error: `${parsed.error} Access blocked fail-closed.`,
        rules: [],
      };
  setCachedPolicy(realRoot, { mtimeMs: lst.mtimeMs, size: lst.size, policy });
  return policy;
}

function normalizeRelPath(relPath: string): string {
  return relPath.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

export function isOsmatIgnoreFile(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.includes('/')) return false;
  return canonicalizeSegment(norm) === OSMATIGNORE_FILENAME;
}

function evaluateCandidate(rules: readonly WorkspaceIgnoreRule[], candidatePath: string, isDir: boolean): boolean {
  const slash = candidatePath.lastIndexOf('/');
  const base = slash >= 0 ? candidatePath.slice(slash + 1) : candidatePath;
  let ignored = false;
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!;
    if (rule.dirOnly && !isDir) continue;
    const matched = rule.anchored ? rule.regex.test(candidatePath) : rule.regex.test(base);
    if (matched) ignored = !rule.negated;
  }
  return ignored;
}

export function isPathIgnoredByPolicy(policy: WorkspaceIgnorePolicy, relPath: string, isDirectory = false): boolean {
  if (policy.status === 'invalid') return true;
  if (policy.status === 'absent' || policy.rules.length === 0) return false;
  const norm = normalizeRelPath(relPath);
  if (!norm) return false;

  const parts = norm.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length - 1; i += 1) {
    prefix = i === 0 ? parts[i]! : `${prefix}/${parts[i]!}`;
    if (evaluateCandidate(policy.rules, prefix, true)) {
      return true;
    }
  }
  return evaluateCandidate(policy.rules, norm, isDirectory);
}

export function assertWorkspaceIgnoreAccess(
  realRoot: string,
  relPath: string,
  options?: { mode?: WorkspaceIgnoreAccessMode; isDirectory?: boolean },
): void {
  const mode = options?.mode ?? 'read';
  if (mode === 'write' && isOsmatIgnoreFile(relPath)) {
    throw new Error('WorkspaceIgnoreError: ".osmatignore" is self-protected and cannot be modified or deleted by agent tools.');
  }
  const policy = loadWorkspaceIgnorePolicy(realRoot);
  if (policy.status === 'invalid') {
    throw new Error(policy.error ?? 'WorkspaceIgnoreError: .osmatignore is invalid. Access blocked fail-closed.');
  }
  if (policy.status === 'absent' || !relPath) return;
  if (isPathIgnoredByPolicy(policy, relPath, options?.isDirectory ?? false)) {
    throw new Error(`WorkspaceIgnoreError: access to "${normalizeRelPath(relPath)}" is blocked by .osmatignore.`);
  }
}

function resolveCanonicalRelInWorkspace(
  realRoot: string,
  rawTarget: string,
): { rawRel: string; canonicalRel: string; isDirectory: boolean } | null {
  const trimmed = rawTarget.trim().replaceAll('\\', '/');
  if (!trimmed || trimmed.includes('\0')) return null;
  const candidate = isAbsolute(trimmed) || (process.platform === 'win32' && /^[a-z]:\//i.test(trimmed))
    ? resolve(trimmed)
    : resolve(realRoot, trimmed);
  if (!isPathInsideRoot(realRoot, candidate)) return null;
  const rawRel = relative(realRoot, candidate).replaceAll('\\', '/');
  if (isRelativeEscape(rawRel)) return null;

  let probe = candidate;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  let canonicalRel = rawRel;
  let isDirectory = false;
  try {
    const probeReal = realpathSync.native(probe);
    if (isPathInsideRoot(realRoot, probeReal)) {
      const joined = join(probeReal, relative(probe, candidate));
      const relCanon = relative(realRoot, joined).replaceAll('\\', '/');
      if (!isRelativeEscape(relCanon)) canonicalRel = relCanon;
    }
    if (existsSync(candidate)) {
      isDirectory = statSync(candidate).isDirectory();
    }
  } catch {
    // Fall back to rawRel when stat/realpath fails on non-existent or restricted targets.
  }

  return { rawRel, canonicalRel, isDirectory };
}

export function validateShellCommandAgainstOsmatIgnore(
  realRoot: string,
  command: string,
  cwdAbs?: string,
): string | undefined {
  const policy = loadWorkspaceIgnorePolicy(realRoot);
  if (policy.status === 'invalid') {
    return policy.error ?? 'WorkspaceIgnoreError: .osmatignore is invalid. Shell command blocked fail-closed.';
  }

  let initialRelCwd = '';
  if (cwdAbs) {
    const rel = relative(realRoot, cwdAbs).replaceAll('\\', '/');
    if (rel && !isRelativeEscape(rel)) {
      initialRelCwd = rel;
      if (policy.status === 'loaded' && isPathIgnoredByPolicy(policy, initialRelCwd, true)) {
        return `WorkspaceIgnoreError: working directory "${initialRelCwd}" is blocked by .osmatignore.`;
      }
    }
  }

  const { targets } = extractShellIgnoreTargets(command, initialRelCwd);
  for (const target of targets) {
    if (target.dynamic) continue;

    if (target.hasGlob) {
      const normGlob = normalizeRelPath(target.path);
      if (target.kind === 'write' && normGlob) {
        try {
          if (globToRegExp(normGlob).test(OSMATIGNORE_FILENAME)) {
            return 'WorkspaceIgnoreError: shell command cannot modify or delete ".osmatignore" (self-protected).';
          }
        } catch { /* ignore invalid glob regex */ }
      }
      if (policy.status === 'loaded' && normGlob && isPathIgnoredByPolicy(policy, normGlob, false)) {
        return `WorkspaceIgnoreError: shell command references "${normGlob}" which is blocked by .osmatignore.`;
      }
      continue;
    }

    const resolved = resolveCanonicalRelInWorkspace(realRoot, target.path);
    if (!resolved) continue;

    if (target.kind === 'write' && (isOsmatIgnoreFile(resolved.rawRel) || isOsmatIgnoreFile(resolved.canonicalRel))) {
      return 'WorkspaceIgnoreError: shell command cannot modify or delete ".osmatignore" (self-protected).';
    }

    if (policy.status === 'loaded') {
      if (resolved.canonicalRel && isPathIgnoredByPolicy(policy, resolved.canonicalRel, resolved.isDirectory)) {
        return `WorkspaceIgnoreError: shell command references "${resolved.canonicalRel}" which is blocked by .osmatignore.`;
      }
      if (resolved.rawRel && resolved.rawRel !== resolved.canonicalRel && isPathIgnoredByPolicy(policy, resolved.rawRel, resolved.isDirectory)) {
        return `WorkspaceIgnoreError: shell command references "${resolved.rawRel}" which is blocked by .osmatignore.`;
      }
    }
  }

  return undefined;
}

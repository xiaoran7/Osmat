/**
 * Shared Workspace Jail & Path Boundary Helpers (`workspace-jail.ts`).
 * Single source of truth for workspace containment, symlink escape detection,
 * forbidden directory blocking, and `dataDir` isolation across `workspace-ops.ts`
 * and `/v1/arbiter/*` routes.
 * Author: Tanner
 */
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { stripLeadingSlashWindowsDrivePath } from '@osmat/harness';

import { decodeUtf8Prefix } from './workspace-fs-helpers.js';
import { hasForbiddenPathSegment, isPathInsideRoot, isRelativeEscape } from './workspace-path-guard.js';
import { assertWorkspaceIgnoreAccess, type WorkspaceIgnoreAccessMode } from './workspace-ignore.js';

export const MAX_READ_FILE_BYTES = 16 * 1024 * 1024;
export const BINARY_CHECK_BYTES = 8_192;

export function isBinaryBuffer(buf: Buffer): boolean {
  const truncated = buf.length > BINARY_CHECK_BYTES;
  const sniff = truncated ? buf.subarray(0, BINARY_CHECK_BYTES) : buf;
  return decodeUtf8Prefix(sniff, truncated) === null;
}

/** Count lines directly over raw UTF-8 Buffer bytes without decoding or regex splitting; returns undefined if binary (NUL byte). */
export function countLinesInBuffer(buf: Buffer): number | undefined {
  const len = buf.length;
  if (len === 0) return 0;
  let lines = 1;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i]!;
    if (b === 0) return undefined;
    if (b === 10) lines += 1;
    else if (b === 13 && (i + 1 >= len || buf[i + 1] !== 10)) lines += 1;
  }
  return lines;
}

export type BoundedTextFileResult =
  | { ok: true; buf: Buffer }
  | { ok: false; error: string };

export async function readBoundedTextFile(
  absPath: string,
  relPath: string,
  action: 'edit' | 'write',
): Promise<BoundedTextFileResult> {
  const st = await stat(absPath);
  if (!st.isFile()) {
    return { ok: false, error: `Not a regular file: "${relPath}"` };
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    return {
      ok: false,
      error: `File "${relPath}" (${Math.round(st.size / (1024 * 1024))} MiB) exceeds 16 MiB text ${action} limit.`,
    };
  }
  const buf = await readFile(absPath);
  if (decodeUtf8Prefix(buf, false) === null) {
    const verb = action === 'edit' ? 'edited' : 'overwritten';
    return {
      ok: false,
      error: `File "${relPath}" appears to be binary (contains NUL bytes or invalid UTF-8) and cannot be ${verb} as UTF-8 text.`,
    };
  }
  return { ok: true, buf };
}

export function hasForbiddenSegment(relOrPath: string): boolean {
  if (!relOrPath) return false;
  return hasForbiddenPathSegment(relOrPath);
}

function throwSanitizedFsError(rawPath: string, err: unknown): never {
  const code = typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
  if (code === 'ELOOP') {
    throw new Error(`WorkspaceBoundaryError: symlink loop detected in "${rawPath}" (ELOOP).`);
  }
  if (code === 'ENOTDIR') {
    throw new Error(`WorkspaceBoundaryError: path "${rawPath}" traverses a non-directory (ENOTDIR).`);
  }
  const suffix = code ? ` (${code})` : '';
  throw new Error(`WorkspaceBoundaryError: unable to resolve path "${rawPath}"${suffix}.`);
}

function resolveRealPathOrAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const tailSegments: string[] = [];
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return abs;
    tailSegments.unshift(relative(parent, probe));
    probe = parent;
  }
  try {
    // Only the native call expands Windows 8.3 names and subst drives.
    const realBase = realpathSync.native(probe);
    return tailSegments.length > 0 ? join(realBase, ...tailSegments) : realBase;
  } catch {
    return abs;
  }
}

export interface ProtectedDataDirContext {
  protectedDataDir: string | null;
  protectedDataDirReal: string | null;
}

export function createProtectedDataDirContext(dataDir?: string | null): ProtectedDataDirContext {
  const protectedDataDir = dataDir?.trim() ? resolve(dataDir.trim()) : null;
  const protectedDataDirReal = protectedDataDir ? resolveRealPathOrAncestor(protectedDataDir) : null;
  return { protectedDataDir, protectedDataDirReal };
}

export function isProtectedDataPath(
  ctx: ProtectedDataDirContext,
  absOrReal: string,
  skipRealpathFallback = false,
): boolean {
  if (!ctx.protectedDataDir) return false;
  if (isPathInsideRoot(ctx.protectedDataDir, absOrReal)) return true;
  if (ctx.protectedDataDirReal && isPathInsideRoot(ctx.protectedDataDirReal, absOrReal)) return true;
  if (skipRealpathFallback) return false;
  try {
    if (ctx.protectedDataDirReal && existsSync(absOrReal)) {
      return isPathInsideRoot(ctx.protectedDataDirReal, realpathSync.native(absOrReal));
    }
  } catch { /* ignore */ }
  return false;
}

export interface ResolveJailedPathOptions {
  /** Evaluate `.osmatignore` rules on canonicalized `relPath` (default: `true`; pass `false` for internal setup helpers). */
  enforceIgnore?: boolean;
  /** Access mode for `.osmatignore` self-protection (`'write'` blocks mutations to `.osmatignore`). */
  ignoreMode?: WorkspaceIgnoreAccessMode;
  /** Optional hint that the target path is a directory (used when path does not exist yet). */
  isDirectory?: boolean;
}

export function resolveJailedWorkspacePath(
  realRoot: string,
  rawPath: string,
  dataDirCtx: ProtectedDataDirContext,
  allowRoot = false,
  options?: ResolveJailedPathOptions,
): { absPath: string; relPath: string } {
  const enforceIgnore = options?.enforceIgnore !== false;
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error('WorkspaceBoundaryError: invalid or null-byte path rejected.');
  }
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (!trimmed) {
    if (allowRoot) {
      if (enforceIgnore) assertWorkspaceIgnoreAccess(realRoot, '', { mode: options?.ignoreMode, isDirectory: true });
      return { absPath: realRoot, relPath: '' };
    }
    throw new Error('WorkspaceBoundaryError: empty path rejected.');
  }
  if (trimmed.startsWith('//')) {
    throw new Error(`WorkspaceBoundaryError: UNC path "${trimmed}" rejected.`);
  }
  const normalized = stripLeadingSlashWindowsDrivePath(trimmed, process.platform);
  const drivePrefix = process.platform === 'win32' && /^[a-z]:\//i.test(normalized);
  if ((drivePrefix ? normalized.slice(2) : normalized).includes(':')) {
    throw new Error(`WorkspaceBoundaryError: NTFS alternate data stream ":" in "${rawPath}" rejected.`);
  }
  const candidate = resolve(realRoot, normalized);
  const rel = relative(realRoot, candidate);
  if (isRelativeEscape(rel) || (!allowRoot && rel === '')) {
    throw new Error(`WorkspaceBoundaryError: path "${rawPath}" escapes workspace root.`);
  }
  if (rel !== '' && hasForbiddenSegment(rel)) {
    throw new Error(`WorkspaceBoundaryError: access to protected directory in "${rawPath}" is forbidden.`);
  }
  if ((rel !== '' || !allowRoot) && isProtectedDataPath(dataDirCtx, candidate)) {
    throw new Error(`WorkspaceBoundaryError: access to Osmat dataDir via "${rawPath}" is forbidden.`);
  }

  let probe = candidate;
  while (!existsSync(probe)) {
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(probe, { throwIfNoEntry: false });
    } catch (err) {
      throwSanitizedFsError(rawPath, err);
    }
    if (lst?.isSymbolicLink()) {
      throw new Error(`WorkspaceBoundaryError: broken symlink "${rawPath}" rejected.`);
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (probe !== candidate) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(probe);
    } catch (err) {
      throwSanitizedFsError(rawPath, err);
    }
    if (!st.isDirectory()) {
      throw new Error(`WorkspaceBoundaryError: path "${rawPath}" traverses a non-directory.`);
    }
  }
  let probeReal: string;
  try {
    probeReal = realpathSync.native(probe);
  } catch (err) {
    throwSanitizedFsError(rawPath, err);
  }
  const relReal = relative(realRoot, probeReal);
  if (isRelativeEscape(relReal)) {
    throw new Error(`WorkspaceBoundaryError: symlink target for "${rawPath}" escapes workspace root.`);
  }
  if (relReal !== '' && hasForbiddenSegment(relReal)) {
    throw new Error(`WorkspaceBoundaryError: symlink target for "${rawPath}" enters protected directory.`);
  }
  if ((relReal !== '' || !allowRoot) && isProtectedDataPath(dataDirCtx, probeReal)) {
    throw new Error(`WorkspaceBoundaryError: symlink target for "${rawPath}" enters Osmat dataDir.`);
  }
  const canonical = relative(realRoot, join(probeReal, relative(probe, candidate)));
  const relPath = canonical.replaceAll('\\', '/');
  if (enforceIgnore) {
    let isDir = Boolean(options?.isDirectory);
    if (!isDir && existsSync(candidate)) {
      try { isDir = statSync(candidate).isDirectory(); } catch { /* ignore */ }
    }
    assertWorkspaceIgnoreAccess(realRoot, relPath, { mode: options?.ignoreMode, isDirectory: isDir });
    const rawRelNorm = rel.replaceAll('\\', '/');
    if (rawRelNorm && rawRelNorm !== relPath) {
      assertWorkspaceIgnoreAccess(realRoot, rawRelNorm, { mode: options?.ignoreMode, isDirectory: isDir });
    }
  }
  return { absPath: candidate, relPath };
}

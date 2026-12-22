/**
 * Shared Workspace Jail & Path Boundary Helpers (`workspace-jail.ts`).
 * Single source of truth for workspace containment, symlink escape detection,
 * forbidden directory blocking, and `dataDir` isolation across `workspace-ops.ts`
 * and `/v1/arbiter/*` routes.
 * Author: Tanner
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const MAX_READ_FILE_BYTES = 16 * 1024 * 1024;
export const FORBIDDEN_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);

export function canonicalizeSegment(seg: string): string {
  return seg.trim().replace(/[. ]+$/, '').toLowerCase();
}

export function hasNtfsAdsColon(rawPath: string): boolean {
  if (!rawPath || !rawPath.includes(':')) return false;
  const trimmed = rawPath.trim();
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]!;
    if (i === 0 && /^[a-zA-Z]:$/.test(p) && /^[a-zA-Z]:(?:[/\\]|$)/.test(trimmed)) continue;
    if (p.includes(':')) return true;
  }
  return false;
}

export function hasForbiddenSegment(relOrPath: string): boolean {
  if (!relOrPath) return false;
  const parts = relOrPath.split(/[/\\]+/);
  for (let i = 0; i < parts.length; i += 1) {
    if (FORBIDDEN_SEGMENTS.has(canonicalizeSegment(parts[i]!))) return true;
  }
  return false;
}

export function isRelativeEscape(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

export function isPathWithin(baseDir: string, targetPath: string): boolean {
  const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const rel = relative(normBase, normTarget);
  return rel === '' || !isRelativeEscape(rel);
}

export function resolveRealPathOrAncestor(targetPath: string): string {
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
    const realBase = realpathSync(probe);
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
  if (isPathWithin(ctx.protectedDataDir, absOrReal)) return true;
  if (ctx.protectedDataDirReal && isPathWithin(ctx.protectedDataDirReal, absOrReal)) return true;
  if (skipRealpathFallback) return false;
  try {
    if (ctx.protectedDataDirReal && existsSync(absOrReal)) {
      return isPathWithin(ctx.protectedDataDirReal, realpathSync(absOrReal));
    }
  } catch { /* ignore */ }
  return false;
}

export function resolveJailedWorkspacePath(
  rootDir: string,
  rawPath: string,
  options?: {
    allowRoot?: boolean;
    dataDir?: string | null;
    dataDirCtx?: ProtectedDataDirContext;
    rootAlreadyReal?: boolean;
  },
): { absPath: string; relPath: string } {
  const allowRoot = options?.allowRoot === true;
  const realRoot = options?.rootAlreadyReal ? rootDir : realpathSync(rootDir);
  const dataDirCtx = options?.dataDirCtx ?? createProtectedDataDirContext(options?.dataDir);

  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error('WorkspaceBoundaryError: invalid or null-byte path rejected.');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    if (allowRoot) return { absPath: realRoot, relPath: '' };
    throw new Error('WorkspaceBoundaryError: empty path rejected.');
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new Error(`WorkspaceBoundaryError: UNC path "${trimmed}" rejected.`);
  }
  if (hasNtfsAdsColon(trimmed)) {
    throw new Error(`WorkspaceBoundaryError: NTFS alternate data stream ":" in "${rawPath}" rejected.`);
  }
  const candidate = isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)
    ? resolve(trimmed)
    : resolve(realRoot, trimmed);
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
    if (lstatSync(probe, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`WorkspaceBoundaryError: broken symlink "${rawPath}" rejected.`);
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const probeReal = realpathSync(probe);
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
  return { absPath: candidate, relPath: rel.replaceAll('\\', '/') };
}

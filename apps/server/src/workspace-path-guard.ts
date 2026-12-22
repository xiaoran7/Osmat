/**
 * Workspace path validation, case-sensitivity, protected-directory, and symlink guards (`workspace-path-guard.ts`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, relative, resolve } from 'node:path';

export const FORBIDDEN_PATH_SEGMENTS = new Set([
  '.git',
  '.osmat',
  '.osmat-data',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
]);

export const IGNORED_TREE_DIRS = new Set([
  'node_modules',
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  'target',
  'dist',
  'build',
  '.gradle',
  '.osmat',
  '.osmat-data',
]);

export const SENSITIVE_PREVIEW_BASENAMES: readonly RegExp[] = [
  /^(?:\.env(?:\..+)?|.+\.env)$/i,
  /^\.dev\.vars(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519|ed25519_sk)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|keystore\.properties)$/i,
  /^(?:google-services\.json|GoogleService-Info\.plist|fcm-service-account.*\.json|.*firebase-adminsdk.*\.json|service-account.*\.json)$/i,
];

const POSIX_PROTECTED_SYSTEM_DIRS: readonly string[] = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/sbin',
  '/usr/sbin',
  '/bin',
  '/usr/bin',
  '/lib',
  '/lib64',
  '/run',
  '/var/run',
  '/System',
  '/Library',
  '/private/etc',
  '/private/var/db',
];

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

export function hasForbiddenPathSegment(rawPath: string): boolean {
  if (!rawPath) return false;
  if (hasNtfsAdsColon(rawPath)) return true;
  const parts = rawPath.split(/[/\\]+/);
  for (let i = 0; i < parts.length; i += 1) {
    const seg = canonicalizeSegment(parts[i]!);
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return true;
  }
  return false;
}

export function isSensitivePreviewFile(filePath: string): boolean {
  const leaf = basename(filePath).trim().replace(/[. ]+$/, '');
  return Boolean(leaf) && SENSITIVE_PREVIEW_BASENAMES.some((re) => re.test(leaf));
}

export function makeWorkspaceId(absPath: string): string {
  const clean = resolve(absPath);
  const slug = (basename(clean) || 'root').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24).toLowerCase();
  const hashInput = process.platform === 'win32' ? clean.toLowerCase() : clean;
  const hash = createHash('sha256').update(hashInput).digest('hex').slice(0, 12);
  return `ws-${slug}-${hash}`;
}

export function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

export function safeLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

export function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function expandHomeDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function isAbsoluteWorkspacePath(expanded: string): boolean {
  if (process.platform === 'win32') {
    return /^[a-zA-Z]:[/\\]/.test(expanded);
  }
  return isAbsolute(expanded);
}

export function hasInvalidPathChars(rawPath: string): boolean {
  if (/[\x00-\x1f]/.test(rawPath)) return true;
  if (process.platform === 'win32') {
    if (/^\\\\/.test(rawPath) || /^\/\//.test(rawPath)) return true;
    const root = parse(rawPath).root;
    const rest = root ? rawPath.slice(root.length) : rawPath;
    if (/[<>"|?*]/.test(rest)) return true;
  }
  return false;
}

export function isFilesystemRootPath(absPath: string): boolean {
  const clean = resolve(absPath);
  const root = parse(clean).root;
  return Boolean(root) && clean === root;
}

export function isProtectedSystemPath(absPath: string): boolean {
  const clean = resolve(absPath);
  const home = homedir();
  if (home && isPathInsideRoot(resolve(home, '.config', 'gcloud'), clean)) {
    return true;
  }
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const drive = parse(sysRoot).root || 'C:\\';
    const winProtected = [
      sysRoot,
      join(drive, 'Program Files'),
      join(drive, 'Program Files (x86)'),
      join(drive, 'ProgramData'),
      join(drive, 'System Volume Information'),
      join(drive, '$Recycle.Bin'),
    ];
    return winProtected.some((dir) => isPathInsideRoot(resolve(dir), clean));
  }
  return POSIX_PROTECTED_SYSTEM_DIRS.some((dir) => isPathInsideRoot(dir, clean));
}

/**
 * Workspace path validation, case-sensitivity, protected-directory, and symlink guards (`workspace-path-guard.ts`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { stripLeadingSlashWindowsDrivePath } from '@osmat/harness';

export const FORBIDDEN_PATH_SEGMENTS = new Set([
  '.git',
  '.osmat',
  '.osmat-data',
  '.agenthub',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
]);

export const IGNORED_TREE_DIRS = new Set(['node_modules', 'target', 'dist', 'build', '.gradle', ...FORBIDDEN_PATH_SEGMENTS]);

const SENSITIVE_PREVIEW_BASENAMES: readonly RegExp[] = [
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
  '/sbin',
  '/usr',
  '/bin',
  '/lib',
  '/lib64',
  '/run',
  '/var/run',
  '/System',
  '/system',
  '/Library',
  '/private/etc',
  '/private/var/db',
];

export function canonicalizeSegment(seg: string): string {
  return seg.trim().replace(/[. ]+$/, '').toLowerCase();
}

export function hasForbiddenPathSegment(rawPath: string): boolean {
  // The drive prefix is the only permitted colon (NTFS alternate data streams).
  const normalized = stripLeadingSlashWindowsDrivePath(rawPath.trim(), process.platform);
  if (normalized.replace(/^[a-z]:(?=[/\\]|$)/i, '').includes(':')) return true;
  if (/(?:^|[/\\])\.config[/\\]gcloud(?:[/\\]|$)/i.test(normalized)) return true;
  return normalized.split(/[/\\]+/).some(part => FORBIDDEN_PATH_SEGMENTS.has(canonicalizeSegment(part)));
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

export function isRelativeEscape(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

export function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = relative(normRoot, normTarget);
  return !isRelativeEscape(rel);
}

export function expandHomeDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return stripLeadingSlashWindowsDrivePath(trimmed, process.platform);
}

export function isAbsoluteWorkspacePath(expanded: string): boolean {
  const normalized = stripLeadingSlashWindowsDrivePath(expanded, process.platform);
  if (process.platform === 'win32') {
    return /^[a-zA-Z]:[/\\]/.test(normalized);
  }
  return isAbsolute(normalized);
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

export function isProtectedSystemPath(absPath: string): boolean {
  const clean = resolve(absPath);
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const drive = parse(sysRoot).root || 'C:\\';
    const winProtected = [
      sysRoot,
      process.env.ProgramFiles || join(drive, 'Program Files'),
      process.env['ProgramFiles(x86)'] || join(drive, 'Program Files (x86)'),
      process.env.ProgramData || join(drive, 'ProgramData'),
      join(drive, 'System Volume Information'),
      join(drive, '$Recycle.Bin'),
    ];
    return winProtected.some((dir) => isPathInsideRoot(resolve(dir), clean));
  }
  return POSIX_PROTECTED_SYSTEM_DIRS.some((dir) => isPathInsideRoot(dir, clean));
}

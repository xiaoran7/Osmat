/**
 * Osmat Workspace MCP Trust Store (`mcp-trust.ts`):
 * Persists user-approved `<workspaceRoot>/.Osmat/mcp.json` SHA-256 content hashes under
 * `<osmatHomeDir>/mcp-trust.json`, keyed by canonical `realpath` of `workspaceRoot`.
 * Any edit to `.Osmat/mcp.json` changes its SHA-256 and automatically requires re-approval.
 *
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

export interface WorkspaceMcpTrustRecord {
  sha256: string;
  approvedAt: string;
}

export type WorkspaceMcpConfigPathErrorCode = 'workspace_unavailable' | 'workspace_symlink_escape';

export type SafeWorkspaceMcpConfigPathResult =
  | { ok: true; realRoot: string; configDir: string; configPath: string; exists: boolean }
  | { ok: false; error: WorkspaceMcpConfigPathErrorCode; message: string; messageZh: string; path?: string };

interface WorkspaceMcpTrustStoreFile {
  version: 1;
  workspaces: Record<string, WorkspaceMcpTrustRecord>;
}

const TRUST_FILE_NAME = 'mcp-trust.json';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function normalizePathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function canonicalizeWorkspaceRoot(workspaceRoot?: string | null, allowFallback = false): string | null {
  const trimmed = workspaceRoot?.trim();
  if (!trimmed) return null;
  const resolvedPath = resolve(trimmed);
  try {
    return normalizePathKey(realpathSync.native(resolvedPath));
  } catch {
    return allowFallback ? normalizePathKey(resolvedPath) : null;
  }
}

export function canonicalizePath(targetPath?: string | null): string {
  const trimmed = targetPath?.trim();
  if (!trimmed) return '';
  const abs = resolve(trimmed);
  try {
    return normalizePathKey(realpathSync.native(abs));
  } catch {
    return normalizePathKey(abs);
  }
}

export function canonicalizeWorkspaceMcpConfigPath(workspaceRoot?: string | null): string {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot, true);
  return canonicalRoot ? normalizePathKey(join(canonicalRoot, '.Osmat', 'mcp.json')) : '';
}

export function isSameCanonicalPath(pathA: string, pathB: string): boolean {
  return canonicalizePath(pathA) === canonicalizePath(pathB);
}

export function resolveProjectMcpTrustFilePath(osmatHomeDir?: string | null): string {
  const home = osmatHomeDir?.trim() || resolveDefaultOsmatHomeDir();
  return join(resolve(home), TRUST_FILE_NAME);
}

function workspaceSymlinkEscapeError(targetPath: string): SafeWorkspaceMcpConfigPathResult {
  return {
    ok: false,
    error: 'workspace_symlink_escape',
    path: targetPath,
    message: `Workspace MCP config path "${targetPath}" must be a regular directory/file inside the workspace root (symlinks are not allowed).`,
    messageZh: `工作区 MCP 配置路径 "${targetPath}" 必须是工作区内的真实目录与常规文件，禁止使用符号链接或越界路径。`,
  };
}

export function resolveSafeWorkspaceMcpConfigPath(workspaceRoot?: string | null): SafeWorkspaceMcpConfigPathResult {
  const trimmed = workspaceRoot?.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'workspace_unavailable',
      message: 'No active workspace directory is available for workspace mcp.json.',
      messageZh: '当前没有可用的工作区目录来访问工作区级 mcp.json。',
    };
  }

  let realRoot: string;
  try {
    realRoot = realpathSync.native(resolve(trimmed));
    if (!statSync(realRoot).isDirectory()) {
      return {
        ok: false,
        error: 'workspace_unavailable',
        message: 'Workspace root is not a valid directory.',
        messageZh: '工作区根目录不是有效的目录。',
      };
    }
  } catch {
    return {
      ok: false,
      error: 'workspace_unavailable',
      message: 'Workspace directory is unavailable.',
      messageZh: '工作区目录不可用。',
    };
  }

  const configDir = join(realRoot, '.Osmat');
  const configPath = join(configDir, 'mcp.json');

  let dirStat;
  try {
    dirStat = lstatSync(configDir, { throwIfNoEntry: false });
  } catch {
    return workspaceSymlinkEscapeError(configDir);
  }
  if (!dirStat) {
    return { ok: true, realRoot, configDir, configPath, exists: false };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return workspaceSymlinkEscapeError(configDir);
  }
  try {
    const realConfigDir = realpathSync.native(configDir);
    if (!isPathInsideRoot(realRoot, realConfigDir)) {
      return workspaceSymlinkEscapeError(configDir);
    }
  } catch {
    return workspaceSymlinkEscapeError(configDir);
  }

  let fileStat;
  try {
    fileStat = lstatSync(configPath, { throwIfNoEntry: false });
  } catch {
    return workspaceSymlinkEscapeError(configPath);
  }
  if (!fileStat) {
    return { ok: true, realRoot, configDir, configPath, exists: false };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return workspaceSymlinkEscapeError(configPath);
  }
  try {
    const realConfigPath = realpathSync.native(configPath);
    if (!isPathInsideRoot(realRoot, realConfigPath)) {
      return workspaceSymlinkEscapeError(configPath);
    }
  } catch {
    return workspaceSymlinkEscapeError(configPath);
  }

  return { ok: true, realRoot, configDir, configPath, exists: true };
}

export function computeProjectMcpConfigHash(workspaceRoot?: string | null): string | null {
  const safe = resolveSafeWorkspaceMcpConfigPath(workspaceRoot);
  if (!safe.ok || !safe.exists) return null;
  try {
    const rawBytes = readFileSync(safe.configPath);
    return createHash('sha256').update(rawBytes).digest('hex');
  } catch {
    return null;
  }
}

function readTrustStore(trustFilePath: string): WorkspaceMcpTrustStoreFile {
  const parsed = readJsonFileSafe<unknown>(trustFilePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, workspaces: {} };
  }
  const rawWorkspaces = (parsed as { workspaces?: unknown }).workspaces;
  if (!rawWorkspaces || typeof rawWorkspaces !== 'object' || Array.isArray(rawWorkspaces)) {
    return { version: 1, workspaces: {} };
  }
  const workspaces: Record<string, WorkspaceMcpTrustRecord> = {};
  for (const [key, val] of Object.entries(rawWorkspaces as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const sha256 = (val as { sha256?: unknown }).sha256;
    const approvedAt = (val as { approvedAt?: unknown }).approvedAt;
    if (typeof sha256 === 'string' && SHA256_HEX_RE.test(sha256)) {
      workspaces[key] = {
        sha256,
        approvedAt: typeof approvedAt === 'string' ? approvedAt : '',
      };
    }
  }
  return { version: 1, workspaces };
}

function writeTrustStore(trustFilePath: string, store: WorkspaceMcpTrustStoreFile): void {
  mkdirSync(dirname(trustFilePath), { recursive: true });
  writeAtomicUtf8Sync(trustFilePath, `${JSON.stringify(store, null, 2)}\n`, false);
}

export function isProjectMcpApproved(workspaceRoot?: string | null, osmatHomeDir?: string | null): boolean {
  const wsKey = canonicalizeWorkspaceRoot(workspaceRoot, false);
  if (!wsKey) return false;
  const currentHash = computeProjectMcpConfigHash(workspaceRoot);
  if (!currentHash) return false;
  const trustPath = resolveProjectMcpTrustFilePath(osmatHomeDir);
  const store = readTrustStore(trustPath);
  const record = store.workspaces[wsKey];
  return Boolean(record && record.sha256 === currentHash);
}

export function approveProjectMcpConfig(
  workspaceRoot: string,
  osmatHomeDir?: string | null,
):
  | { ok: true; workspaceKey: string; sha256: string; approvedAt: string }
  | { ok: false; error: WorkspaceMcpConfigPathErrorCode | 'project_mcp_config_missing' } {
  const safe = resolveSafeWorkspaceMcpConfigPath(workspaceRoot);
  if (!safe.ok) return { ok: false, error: safe.error };
  if (!safe.exists) return { ok: false, error: 'project_mcp_config_missing' };
  const wsKey = normalizePathKey(safe.realRoot);
  let currentHash: string;
  try {
    currentHash = createHash('sha256').update(readFileSync(safe.configPath)).digest('hex');
  } catch {
    return { ok: false, error: 'project_mcp_config_missing' };
  }
  const trustPath = resolveProjectMcpTrustFilePath(osmatHomeDir);
  const store = readTrustStore(trustPath);
  const approvedAt = new Date().toISOString();
  store.workspaces[wsKey] = { sha256: currentHash, approvedAt };
  writeTrustStore(trustPath, store);
  return { ok: true, workspaceKey: wsKey, sha256: currentHash, approvedAt };
}

export function revokeProjectMcpConfig(workspaceRoot: string, osmatHomeDir?: string | null): boolean {
  const wsKey = canonicalizeWorkspaceRoot(workspaceRoot, true);
  if (!wsKey) return false;
  const trustPath = resolveProjectMcpTrustFilePath(osmatHomeDir);
  if (!existsSync(trustPath)) return false;
  const store = readTrustStore(trustPath);
  if (!Object.prototype.hasOwnProperty.call(store.workspaces, wsKey)) return false;
  delete store.workspaces[wsKey];
  writeTrustStore(trustPath, store);
  return true;
}

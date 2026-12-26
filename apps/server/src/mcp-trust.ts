/**
 * Osmat Workspace MCP Trust Store (`mcp-trust.ts`):
 * Persists user-approved `<workspaceRoot>/.Osmat/mcp.json` SHA-256 content hashes under
 * `<osmatHomeDir>/mcp-trust.json`, keyed by canonical `realpath` of `workspaceRoot`.
 * Any edit to `.Osmat/mcp.json` changes its SHA-256 and automatically requires re-approval.
 *
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';

export interface WorkspaceMcpTrustRecord {
  sha256: string;
  approvedAt: string;
}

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
    return normalizePathKey(realpathSync(resolvedPath));
  } catch {
    return allowFallback ? normalizePathKey(resolvedPath) : null;
  }
}

export function canonicalizePath(targetPath?: string | null): string {
  const trimmed = targetPath?.trim();
  if (!trimmed) return '';
  const abs = resolve(trimmed);
  try {
    return normalizePathKey(realpathSync(abs));
  } catch {
    return normalizePathKey(abs);
  }
}

export function isSameCanonicalPath(pathA: string, pathB: string): boolean {
  return canonicalizePath(pathA) === canonicalizePath(pathB);
}

export function resolveProjectMcpTrustFilePath(osmatHomeDir?: string | null): string {
  const home = osmatHomeDir?.trim() || resolveDefaultOsmatHomeDir();
  return join(resolve(home), TRUST_FILE_NAME);
}

export function computeProjectMcpConfigHash(workspaceRoot?: string | null): string | null {
  const trimmed = workspaceRoot?.trim();
  if (!trimmed) return null;
  const configPath = join(resolve(trimmed), '.Osmat', 'mcp.json');
  if (!existsSync(configPath)) return null;
  try {
    const rawBytes = readFileSync(configPath);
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
  | { ok: false; error: 'workspace_unavailable' | 'project_mcp_config_missing' } {
  const wsKey = canonicalizeWorkspaceRoot(workspaceRoot, false);
  if (!wsKey) return { ok: false, error: 'workspace_unavailable' };
  const currentHash = computeProjectMcpConfigHash(workspaceRoot);
  if (!currentHash) return { ok: false, error: 'project_mcp_config_missing' };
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

/**
 * Osmat Workspace Hooks Trust Store (`hooks-trust.ts`):
 * Enforces explicit SHA-256 trust approval for workspace hook scripts under
 * `<workspaceRoot>/.Osmat/hooks/` persisted in `<osmatHomeDir>/hooks-trust.json`,
 * keyed by canonical `realpath` of `workspaceRoot` and filename.
 * Rejects symlinks and paths outside the canonical workspace root.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { HookTrustStatus } from '@osmat/protocol';
import { canonicalizeWorkspaceRoot } from './mcp-trust.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

export interface WorkspaceHookTrustRecord {
  sha256: string;
  approvedAt: string;
}

interface WorkspaceHooksTrustStoreFile {
  version: 1;
  workspaces: Record<string, Record<string, WorkspaceHookTrustRecord>>;
}

export type WorkspaceHookPathErrorCode = 'workspace_unavailable' | 'workspace_symlink_escape';

export type SafeWorkspaceHooksDirResult =
  | { ok: true; realRoot: string; hooksDir: string; exists: boolean }
  | { ok: false; error: WorkspaceHookPathErrorCode; message: string; path?: string };

export type SafeWorkspaceHookFileResult =
  | { ok: true; realRoot: string; hooksDir: string; filePath: string; exists: boolean }
  | { ok: false; error: WorkspaceHookPathErrorCode; message: string; path?: string };

const TRUST_FILE_NAME = 'hooks-trust.json';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function normalizePathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function resolveHooksTrustFilePath(osmatHomeDir?: string | null): string {
  const home = osmatHomeDir?.trim() || resolveDefaultOsmatHomeDir();
  return join(resolve(home), TRUST_FILE_NAME);
}

function symlinkEscapeError(targetPath: string): { ok: false; error: 'workspace_symlink_escape'; message: string; path: string } {
  return {
    ok: false,
    error: 'workspace_symlink_escape',
    path: targetPath,
    message: `Workspace hook path "${targetPath}" must be a regular directory/file inside the workspace root (symlinks are not allowed).`,
  };
}

export function resolveSafeWorkspaceHooksDir(
  workspaceRoot?: string | null,
  create = false,
): SafeWorkspaceHooksDirResult {
  const trimmed = workspaceRoot?.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'workspace_unavailable',
      message: 'No active workspace directory is available for workspace hooks.',
    };
  }
  let realRoot: string;
  try {
    realRoot = realpathSync.native(resolve(trimmed));
    if (!statSync(realRoot).isDirectory()) {
      return { ok: false, error: 'workspace_unavailable', message: 'Workspace root is not a valid directory.' };
    }
  } catch {
    return { ok: false, error: 'workspace_unavailable', message: 'Workspace directory is unavailable.' };
  }

  let current = realRoot;
  for (const segment of ['.Osmat', 'hooks']) {
    const child = join(current, segment);
    let st;
    try {
      st = lstatSync(child, { throwIfNoEntry: false });
    } catch {
      return symlinkEscapeError(child);
    }
    if (!st) {
      if (!create) {
        return { ok: true, realRoot, hooksDir: join(realRoot, '.Osmat', 'hooks'), exists: false };
      }
      mkdirSync(child);
      st = lstatSync(child);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return symlinkEscapeError(child);
    }
    try {
      const realChild = realpathSync.native(child);
      if (!isPathInsideRoot(realRoot, realChild)) {
        return symlinkEscapeError(child);
      }
      current = realChild;
    } catch {
      return symlinkEscapeError(child);
    }
  }

  return { ok: true, realRoot, hooksDir: current, exists: true };
}

export function resolveSafeWorkspaceHookFile(
  workspaceRoot: string | null | undefined,
  filename: string,
  createDir = false,
): SafeWorkspaceHookFileResult {
  const dirRes = resolveSafeWorkspaceHooksDir(workspaceRoot, createDir);
  if (!dirRes.ok) return dirRes;
  const filePath = join(dirRes.hooksDir, filename);
  if (!dirRes.exists) {
    return { ok: true, realRoot: dirRes.realRoot, hooksDir: dirRes.hooksDir, filePath, exists: false };
  }
  let st;
  try {
    st = lstatSync(filePath, { throwIfNoEntry: false });
  } catch {
    return symlinkEscapeError(filePath);
  }
  if (!st) {
    return { ok: true, realRoot: dirRes.realRoot, hooksDir: dirRes.hooksDir, filePath, exists: false };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return symlinkEscapeError(filePath);
  }
  try {
    const realFile = realpathSync.native(filePath);
    if (!isPathInsideRoot(dirRes.realRoot, realFile)) {
      return symlinkEscapeError(filePath);
    }
  } catch {
    return symlinkEscapeError(filePath);
  }
  return { ok: true, realRoot: dirRes.realRoot, hooksDir: dirRes.hooksDir, filePath, exists: true };
}

export function computeHookSha256(filePath: string): string {
  const rawBytes = readFileSync(filePath);
  return createHash('sha256').update(rawBytes).digest('hex');
}

function readTrustStore(trustFilePath: string): WorkspaceHooksTrustStoreFile {
  const parsed = readJsonFileSafe<unknown>(trustFilePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, workspaces: {} };
  }
  const rawWorkspaces = (parsed as { workspaces?: unknown }).workspaces;
  if (!rawWorkspaces || typeof rawWorkspaces !== 'object' || Array.isArray(rawWorkspaces)) {
    return { version: 1, workspaces: {} };
  }
  const workspaces: Record<string, Record<string, WorkspaceHookTrustRecord>> = {};
  for (const [wsKey, rawScripts] of Object.entries(rawWorkspaces as Record<string, unknown>)) {
    if (!rawScripts || typeof rawScripts !== 'object' || Array.isArray(rawScripts)) continue;
    const scripts: Record<string, WorkspaceHookTrustRecord> = {};
    for (const [fileKey, val] of Object.entries(rawScripts as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const sha256 = (val as { sha256?: unknown }).sha256;
      const approvedAt = (val as { approvedAt?: unknown }).approvedAt;
      if (typeof sha256 === 'string' && SHA256_HEX_RE.test(sha256)) {
        scripts[fileKey] = {
          sha256,
          approvedAt: typeof approvedAt === 'string' ? approvedAt : '',
        };
      }
    }
    if (Object.keys(scripts).length > 0) workspaces[wsKey] = scripts;
  }
  return { version: 1, workspaces };
}

function writeTrustStore(trustFilePath: string, store: WorkspaceHooksTrustStoreFile): void {
  mkdirSync(dirname(trustFilePath), { recursive: true });
  writeAtomicUtf8Sync(trustFilePath, `${JSON.stringify(store, null, 2)}\n`, false);
}

export function getWorkspaceHookTrustStatus(
  workspaceRoot: string,
  filename: string,
  currentSha256: string,
  osmatHomeDir?: string | null,
): { status: HookTrustStatus; approvedAt?: string } {
  const wsKey = canonicalizeWorkspaceRoot(workspaceRoot, false);
  if (!wsKey) return { status: 'untrusted' };
  const store = readTrustStore(resolveHooksTrustFilePath(osmatHomeDir));
  const record = store.workspaces[wsKey]?.[filename];
  if (!record) return { status: 'untrusted' };
  if (record.sha256 === currentSha256) {
    return { status: 'trusted', ...(record.approvedAt ? { approvedAt: record.approvedAt } : {}) };
  }
  return { status: 'modified' };
}

export function approveWorkspaceHook(
  workspaceRoot: string,
  filename: string,
  osmatHomeDir?: string | null,
):
  | { ok: true; workspaceKey: string; sha256: string; approvedAt: string }
  | { ok: false; error: WorkspaceHookPathErrorCode | 'hook_not_found'; message: string } {
  const safe = resolveSafeWorkspaceHookFile(workspaceRoot, filename, false);
  if (!safe.ok) return { ok: false, error: safe.error, message: safe.message };
  if (!safe.exists) {
    return { ok: false, error: 'hook_not_found', message: `Workspace hook "${filename}" not found.` };
  }
  let sha256: string;
  try {
    sha256 = computeHookSha256(safe.filePath);
  } catch {
    return { ok: false, error: 'hook_not_found', message: `Workspace hook "${filename}" is unreadable.` };
  }
  const wsKey = normalizePathKey(safe.realRoot);
  const trustPath = resolveHooksTrustFilePath(osmatHomeDir);
  const store = readTrustStore(trustPath);
  const approvedAt = new Date().toISOString();
  store.workspaces[wsKey] = {
    ...(store.workspaces[wsKey] ?? {}),
    [filename]: { sha256, approvedAt },
  };
  writeTrustStore(trustPath, store);
  return { ok: true, workspaceKey: wsKey, sha256, approvedAt };
}

export function revokeWorkspaceHook(
  workspaceRoot: string,
  filename: string,
  osmatHomeDir?: string | null,
): boolean {
  const wsKey = canonicalizeWorkspaceRoot(workspaceRoot, true);
  if (!wsKey) return false;
  const trustPath = resolveHooksTrustFilePath(osmatHomeDir);
  if (!existsSync(trustPath)) return false;
  const store = readTrustStore(trustPath);
  const wsRecords = store.workspaces[wsKey];
  if (!wsRecords || !Object.prototype.hasOwnProperty.call(wsRecords, filename)) return false;
  delete wsRecords[filename];
  if (Object.keys(wsRecords).length === 0) delete store.workspaces[wsKey];
  writeTrustStore(trustPath, store);
  return true;
}

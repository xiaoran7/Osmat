/**
 * Cohesive Workspace Selection Helpers for `ComposerWorkspaceMenu.tsx`.
 * Author: Tanner
 */
import type { WorkspaceDirectoryEntry } from '@osmat/protocol';

function isWindowsWorkspacePlatform(platform?: string | null): boolean | null {
  if (!platform) return null;
  const normalized = platform.trim().toLowerCase();
  if (normalized === 'windows' || normalized === 'win32') return true;
  if (
    normalized === 'linux' ||
    normalized === 'darwin' ||
    normalized === 'android' ||
    normalized === 'macos' ||
    normalized === 'posix'
  ) {
    return false;
  }
  return null;
}

function looksLikeWindowsPath(rawPath: string): boolean {
  return /^[a-zA-Z]:(?:[\\/]|$)/.test(rawPath) || /^\\\\[^\\]/.test(rawPath);
}

function normalizeForPlatform(rawPath: string, useWindows: boolean): string {
  const slashes = useWindows ? rawPath.replace(/\\/g, '/').toLowerCase() : rawPath;
  const collapsed = /^\/\/[^/]/.test(slashes)
    ? `//${slashes.slice(2).replace(/\/+/g, '/')}`
    : slashes.replace(/\/+/g, '/');
  if (collapsed === '/' || (useWindows && /^[a-z]:\/$/.test(collapsed))) return collapsed;
  return collapsed.replace(/\/+$/, '');
}

export function normalizeWorkspacePathKey(rawPath?: string | null, platform?: string | null): string {
  if (!rawPath || !rawPath.trim()) return '';
  const platformHint = isWindowsWorkspacePlatform(platform);
  const useWindows = platformHint ?? looksLikeWindowsPath(rawPath);
  return normalizeForPlatform(rawPath, useWindows);
}

export function isSameWorkspacePath(
  left?: string | null,
  right?: string | null,
  platform?: string | null,
): boolean {
  if (!left || !right || !left.trim() || !right.trim()) return false;
  const platformHint = isWindowsWorkspacePlatform(platform);
  const useWindows = platformHint ?? (looksLikeWindowsPath(left) || looksLikeWindowsPath(right));
  const a = normalizeForPlatform(left, useWindows);
  const b = normalizeForPlatform(right, useWindows);
  return Boolean(a && b && a === b);
}

export function formatCompactPath(rawPath: string): string {
  const parts = rawPath.split(/[/\\]+/).filter(Boolean);
  if (parts.length <= 2) return rawPath;
  return `…/${parts.slice(-2).join('/')}`;
}

export function filterSavedWorkspaces(
  workspaces: WorkspaceDirectoryEntry[],
  searchQuery: string,
): WorkspaceDirectoryEntry[] {
  const q = searchQuery.trim().toLowerCase();
  if (!q) return workspaces;
  return workspaces.filter(
    (ws) =>
      ws.label.toLowerCase().includes(q) ||
      ws.path.toLowerCase().includes(q) ||
      (ws.gitBranch ?? '').toLowerCase().includes(q) ||
      (ws.gitRepoName ?? '').toLowerCase().includes(q),
  );
}

export async function confirmWorkspaceSelection(params: {
  path: string;
  selectWorkspacePath: (path: string, signal?: AbortSignal) => Promise<{ ok: boolean; error?: string }>;
  onClearRemoteTarget?: () => void;
  onClose: () => void;
  signal?: AbortSignal;
  skipStoreSelect?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const { path, selectWorkspacePath, onClearRemoteTarget, onClose, signal, skipStoreSelect } = params;
  if (skipStoreSelect) {
    onClearRemoteTarget?.();
    onClose();
    return { ok: true };
  }
  const res = await selectWorkspacePath(path, signal);
  if (signal?.aborted || !res.ok) return { ok: false, error: res.error };
  onClearRemoteTarget?.();
  onClose();
  return { ok: true };
}

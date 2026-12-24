/**
 * Cohesive Workspace Selection Helpers for `ComposerWorkspaceMenu.tsx`.
 * Author: Tanner
 */
import type { WorkspaceDirectoryEntry } from '@osmat/protocol';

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

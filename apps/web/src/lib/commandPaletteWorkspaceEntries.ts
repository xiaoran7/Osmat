/**
 * Pure builder for CommandPaletteModal saved workspace entries (`commandPaletteWorkspaceEntries.ts`).
 * Maps `store.workspaces` into searchable `PaletteEntry` items gated by `!isPlatformGateway`,
 * with compact path keywords, git branch metadata, current-workspace badge, and zero emoji.
 * Author: Tanner
 */
import type { WorkspaceDirectoryEntry } from '@osmat/protocol';
import type { PaletteEntry } from '../components/commandPaletteItems';
import { formatCompactPath } from '../components/composerWorkspaceSelection';
import {
  canonicalWorkspaceKey,
  extractPlatformWorkspaceBasename,
  normalizeWorkspaceDisplayPath,
} from './sidebarWorkspaceFilter';

export interface WorkspacePaletteLabels {
  currentBadge: string;
}

export interface BuildWorkspacePaletteEntriesParams {
  isPlatformGateway: boolean;
  workspaces: ReadonlyArray<WorkspaceDirectoryEntry>;
  selectedWorkspacePath: string;
  activeSessionWorkspacePath?: string;
  platform?: string | null;
  labels: WorkspacePaletteLabels;
  onSelectWorkspace: (path: string) => void;
}

export function buildWorkspacePaletteEntries({
  isPlatformGateway,
  workspaces,
  selectedWorkspacePath,
  activeSessionWorkspacePath,
  platform,
  labels,
  onSelectWorkspace,
}: BuildWorkspacePaletteEntriesParams): PaletteEntry[] {
  if (isPlatformGateway || workspaces.length === 0) return [];

  const currentPath = selectedWorkspacePath || activeSessionWorkspacePath || '';
  const currentKey = canonicalWorkspaceKey(currentPath, platform);

  return workspaces.map((ws): PaletteEntry => {
    const normalizedPath = normalizeWorkspaceDisplayPath(ws.path, platform);
    const compactPath = formatCompactPath(normalizedPath || ws.path);
    const label = ws.label.trim() || extractPlatformWorkspaceBasename(normalizedPath) || ws.path;
    const wsKey = canonicalWorkspaceKey(ws.path, platform);
    const isCurrent = Boolean(currentKey) && Boolean(wsKey) && wsKey === currentKey;
    const badge = isCurrent ? labels.currentBadge : (ws.gitBranch?.trim() || undefined);
    const keywords = [
      label,
      compactPath,
      normalizedPath,
      ws.path,
      ws.gitBranch,
      ws.gitRepoName,
      'workspace',
      'project',
      'repo',
      'folder',
      '工作区',
      '项目',
      '目录',
      '切换',
    ]
      .filter(Boolean)
      .join(' ');

    return {
      id: `ws-${ws.id}`,
      group: 'workspaces',
      label,
      badge,
      keywords,
      run: () => onSelectWorkspace(ws.path),
    };
  });
}

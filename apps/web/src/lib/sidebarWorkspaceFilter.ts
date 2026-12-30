/**
 * Osmat — Pure canonical workspace normalization & sidebar filter option builders (`sidebarWorkspaceFilter.ts`).
 * Unifies Osmat native (`kind: 'local'`) and AgentHub remote session workspace paths into
 * deduplicated canonical keys while excluding opaque internal `ws-*` IDs.
 * Author: Tanner
 */
import { isOpaqueWorkspaceId } from './agenthubWorkspaceFormat';

export interface WorkspaceFilterOption {
  id: string;
  label: string;
  count: number;
  displayPath?: string;
  duplicateLabel?: boolean;
}

export interface WorkspacePathCarrier {
  workspacePath?: string;
  workspaceKey?: string;
  workspaceLeaf?: string;
  kind?: string;
  platform?: string | null;
}

function isWindowsWorkspacePlatform(platform?: string | null): boolean | null {
  if (!platform) return null;
  const normalized = platform.trim().toLowerCase();
  if (normalized === 'windows' || normalized === 'win32') return true;
  if (
    normalized === 'linux'
    || normalized === 'darwin'
    || normalized === 'android'
    || normalized === 'macos'
    || normalized === 'posix'
  ) {
    return false;
  }
  return null;
}

function looksLikeWindowsWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return /^[A-Za-z]:(?:[\\/]|$)/.test(trimmed)
    || /^[A-Za-z]:\s+\S/.test(trimmed)
    || /^\\\\[^\\]/.test(trimmed);
}

function resolveUseWindows(rawPath: string, platform?: string | null): boolean {
  const platformHint = isWindowsWorkspacePlatform(platform);
  return platformHint ?? looksLikeWindowsWorkspacePath(rawPath);
}

export function normalizeWorkspaceDisplayPath(
  rawPath: string | undefined,
  platform?: string | null,
): string {
  if (!rawPath || !rawPath.trim()) return '';
  if (resolveUseWindows(rawPath, platform)) {
    const trimmed = rawPath.trim();
    let out = trimmed.replace(/\\/g, '/');
    out = out.replace(/^([A-Za-z]):\s+/, '$1:/');
    out = out.replace(/^([A-Za-z]):\/+/, '$1:/');
    if (/^\/+$/.test(out)) return '/';
    out = /^\/\/[^/]/.test(out)
      ? `//${out.slice(2).replace(/\/+/g, '/')}`
      : out.replace(/\/+/g, '/');
    if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) {
      out = out.replace(/\/+$/, '');
    }
    return out;
  }

  if (/^\/+$/.test(rawPath)) return '/';
  const collapsed = /^\/\/[^/]/.test(rawPath)
    ? `//${rawPath.slice(2).replace(/\/+/g, '/')}`
    : rawPath.replace(/\/+/g, '/');
  if (collapsed === '/' || collapsed === '//') return collapsed;
  return collapsed.replace(/\/+$/, '');
}

export function extractPlatformWorkspaceBasename(displayPath: string): string {
  if (!displayPath || displayPath === '.') return '';
  if (displayPath === '~' || displayPath === '/' || displayPath === '//' || /^[A-Za-z]:\/?$/.test(displayPath)) {
    return displayPath;
  }
  const parts = displayPath.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? displayPath;
}

/**
 * Returns a platform-aware canonical workspace key for filtering and deduplication across local and remote sessions.
 * - On Windows (or Windows drive/UNC paths when platform is omitted), normalizes slashes, drive syntax
 *   (`D: Workspace/...` -> `D:/Workspace/...`), UNC prefixes, trailing slashes, and folds case.
 * - On POSIX, preserves case (including `~/Repo` vs `~/repo`), literal backslashes, trailing spaces,
 *   and distinguishes `//server/share` from `/server/share`.
 * - Excludes empty paths, `.`, and opaque internal `ws-*` IDs lacking readable paths.
 */
export function canonicalWorkspaceKey(
  rawPath: string | undefined,
  platform?: string | null,
): string {
  if (!rawPath || !rawPath.trim()) return '';
  const useWindows = resolveUseWindows(rawPath, platform);
  const normalized = normalizeWorkspaceDisplayPath(rawPath, useWindows ? 'win32' : 'posix');
  if (!normalized || normalized === '.' || isOpaqueWorkspaceId(normalized)) return '';
  const basename = extractPlatformWorkspaceBasename(normalized);
  if (!basename || isOpaqueWorkspaceId(basename)) return '';
  return useWindows ? normalized.toLowerCase() : normalized;
}

function prefersReadableCasing(candidate: string, existing: string): boolean {
  return /[A-Z]/.test(candidate.slice(2)) && !/[A-Z]/.test(existing.slice(2));
}

export function shouldShowWorkspaceFilter(
  workspaceOptions: readonly WorkspaceFilterOption[],
  selectedWorkspaceKey: string,
): boolean {
  if (selectedWorkspaceKey !== 'all') return true;
  const namedOptions = workspaceOptions.filter((opt) => opt.id !== 'all');
  if (namedOptions.length > 1) return true;
  if (namedOptions.length === 1) {
    const allCount = workspaceOptions.find((opt) => opt.id === 'all')?.count ?? 0;
    return namedOptions[0]!.count !== allCount;
  }
  return false;
}

export function conversationWorkspaceKey(
  item: WorkspacePathCarrier,
  hostPlatform?: string | null,
): string {
  if (item.workspaceKey) return item.workspaceKey;
  const itemPlatform = item.kind && item.kind !== 'local'
    ? item.platform
    : (item.platform ?? hostPlatform);
  return canonicalWorkspaceKey(item.workspacePath, itemPlatform);
}

export function buildWorkspaceFilterOptions(
  items: readonly WorkspacePathCarrier[],
  selectedWorkspaceKey: string,
  isEn: boolean,
  hostPlatform?: string | null,
): WorkspaceFilterOption[] {
  const groups = new Map<string, { displayPath: string; count: number }>();

  for (const item of items) {
    const itemPlatform = item.kind && item.kind !== 'local'
      ? item.platform
      : (item.platform ?? hostPlatform);
    const key = conversationWorkspaceKey(item, hostPlatform);
    if (!key) continue;
    const displayPath = normalizeWorkspaceDisplayPath(item.workspacePath, itemPlatform) || item.workspacePath || key;
    const prev = groups.get(key);
    if (prev) {
      prev.count += 1;
      if (prefersReadableCasing(displayPath, prev.displayPath)) {
        prev.displayPath = displayPath;
      }
    } else {
      groups.set(key, { displayPath, count: 1 });
    }
  }

  const targetKey = selectedWorkspaceKey && selectedWorkspaceKey !== 'all'
    ? selectedWorkspaceKey
    : 'all';

  if (targetKey !== 'all' && !groups.has(targetKey)) {
    groups.set(targetKey, { displayPath: targetKey, count: 0 });
  }

  const rawEntries = Array.from(groups.entries()).map(([id, entry]) => ({
    id,
    label: extractPlatformWorkspaceBasename(entry.displayPath) || entry.displayPath,
    count: entry.count,
    displayPath: entry.displayPath,
  }));

  rawEntries.sort((left, right) =>
    right.count - left.count
    || left.label.localeCompare(right.label)
    || left.id.localeCompare(right.id),
  );

  const labelCounts = new Map<string, number>();
  for (const entry of rawEntries) {
    const normalizedLabel = entry.label.trim().toLowerCase();
    labelCounts.set(normalizedLabel, (labelCounts.get(normalizedLabel) ?? 0) + 1);
  }

  const workspaceEntries: WorkspaceFilterOption[] = rawEntries.map((entry) => ({
    ...entry,
    duplicateLabel: (labelCounts.get(entry.label.trim().toLowerCase()) ?? 0) > 1,
  }));

  return [
    { id: 'all', label: isEn ? 'All workspaces' : '全部工作区', count: items.length },
    ...workspaceEntries,
  ];
}

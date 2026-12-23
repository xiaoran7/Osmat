/**
 * Workspace Git Diff Client (`workspaceGitDiffClient.ts`).
 * Extracted from `productApiClient.ts` so review-panel Git diff fetching stays focused
 * and keeps `productApiClient.ts` well below the 800-line limit.
 * Author: Tanner
 */
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';

export interface WorkspaceGitFileDiff {
  filePath: string;
  oldPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  added: number;
  removed: number;
  patch: string;
  truncated?: boolean;
}

export interface WorkspaceGitDiffPayload {
  ok?: boolean;
  error?: string;
  message?: string;
  workspacePath?: string;
  isGitRepo?: boolean;
  branch?: string;
  totalAdded?: number;
  totalRemoved?: number;
  files?: WorkspaceGitFileDiff[];
  truncatedFiles?: number;
}

export async function fetchWorkspaceGitDiff(
  workspacePath: string,
  signal: AbortSignal,
  isEn: boolean,
): Promise<{ ok: true; data: WorkspaceGitDiffPayload } | { ok: false; error: string; aborted?: boolean }> {
  try {
    const url = resolveHubApiUrl(`/v1/workspaces/diff?workspacePath=${encodeURIComponent(workspacePath)}`);
    const res = await fetch(url, withAndroidLoopbackAuth(url, { signal }));
    if (signal.aborted) return { ok: false, error: '', aborted: true };
    const data = (await res.json().catch(() => null)) as WorkspaceGitDiffPayload | null;
    if (signal.aborted) return { ok: false, error: '', aborted: true };
    if (!res.ok) {
      return {
        ok: false,
        error: data?.message || data?.error || (isEn ? `Failed to load Git diff (HTTP ${res.status})` : `读取 Git 变更失败（HTTP ${res.status}）`),
      };
    }
    if (!data || !data.ok) {
      return {
        ok: false,
        error: data?.message || data?.error || (isEn ? 'Invalid Git diff response' : 'Git 变更返回格式异常'),
      };
    }
    return { ok: true, data };
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return { ok: false, error: '', aborted: true };
    }
    return {
      ok: false,
      error: err instanceof Error && err.message ? err.message : (isEn ? 'Failed to load Git diff' : '无法读取工作区 Git 变更'),
    };
  }
}

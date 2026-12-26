/**
 * Local & Embedded Product Workspace API Helpers (`productWorkspaceApi.ts`).
 * Extracted from `productApiClient.ts` to keep modules cohesive and under 800 lines.
 * Author: Tanner
 */
import type {
  WorkspaceBrowseResult,
  WorkspaceDirectoryEntry,
  WorkspaceTreeFileItem,
} from '@osmat/protocol';
import { withAndroidLoopbackAuth } from './productAndroidBridge';
import {
  fetchProductJson,
  getActiveConnectionInfo,
  jsonPost,
  resolveHubApiUrl,
} from './productApiClient';

function formatLocalWorkspaceFilesError(status: number, data: Record<string, unknown> | null): string {
  const msg = typeof data?.message === 'string' && data.message.trim() ? data.message.trim() : '';
  if (msg) return msg;
  const code = typeof data?.error === 'string' ? data.error : '';
  switch (code) {
    case 'workspace_not_registered':
      return '当前工作区未注册或已失效，请重新选择';
    case 'forbidden_path':
      return '无权访问该目录';
    default:
      return code ? `读取目录失败（${code}）` : status > 0 ? `读取目录失败 (HTTP ${status})` : '读取目录失败，请重试';
  }
}

export async function fetchProductWorkspaceGit(
  path?: string,
  refresh = true,
): Promise<WorkspaceDirectoryEntry | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const params = new URLSearchParams();
  if (path?.trim()) params.set('path', path.trim());
  if (refresh) params.set('refresh', '1');
  const res = await fetchProductJson(resolveHubApiUrl(`/v1/workspaces/git?${params.toString()}`), {}, 3_500);
  return res.ok && res.data?.workspace ? (res.data.workspace as WorkspaceDirectoryEntry) : null;
}

export async function selectProductWorkspace(
  path: string,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  created?: boolean;
  workspace?: WorkspaceDirectoryEntry;
  workspaces?: WorkspaceDirectoryEntry[];
  error?: string;
}> {
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'android-standalone') {
    const clean = path.trim();
    if (!clean) return { ok: false, error: '工作区路径不能为空' };
    const ws: WorkspaceDirectoryEntry = { id: 'ws-android', path: clean, label: clean.split('/').pop() || 'workspace', exists: true };
    return { ok: true, created: false, workspace: ws, workspaces: [ws] };
  }
  if (mode !== 'server-hub') {
    return { ok: false, error: '连接本机服务后可切换工作目录' };
  }
  const res = await fetchProductJson(resolveHubApiUrl('/v1/workspaces/select'), { ...jsonPost('POST', { path }), signal }, 15_000);
  if (res.ok && res.data?.workspace) {
    return {
      ok: true,
      created: res.data.created === true,
      workspace: res.data.workspace as WorkspaceDirectoryEntry,
      workspaces: Array.isArray(res.data.workspaces) ? (res.data.workspaces as WorkspaceDirectoryEntry[]) : undefined,
    };
  }
  return { ok: false, error: String(res.data?.message ?? '目录无法打开或自动创建') };
}

export async function browseProductDirectory(
  path?: string,
  signal?: AbortSignal,
): Promise<WorkspaceBrowseResult> {
  if (getActiveConnectionInfo().mode === 'server-hub') {
    const qs = path ? `?path=${encodeURIComponent(path)}` : '';
    const res = await fetchProductJson(
      resolveHubApiUrl(`/v1/workspaces/browse${qs}`),
      signal ? { signal } : {},
      8_000,
    );
    if (res.ok && res.data?.ok) return res.data as unknown as WorkspaceBrowseResult;
    const currentPath = typeof res.data?.currentPath === 'string' && res.data.currentPath ? res.data.currentPath : (path || '');
    const parentPath = typeof res.data?.parentPath === 'string' && res.data.parentPath ? res.data.parentPath : null;
    const error = typeof res.data?.error === 'string' ? res.data.error : undefined;
    return {
      ok: false,
      ...(error ? { error } : {}),
      currentPath,
      parentPath,
      entries: [],
      message: String(res.data?.message ?? '目录读取失败，请重试'),
      roots: Array.isArray(res.data?.roots) ? (res.data.roots as string[]) : [],
    };
  }
  return {
    ok: false,
    currentPath: path || '',
    parentPath: null,
    roots: [],
    entries: [],
    message: '本机服务未连接，无法浏览本地目录',
  };
}

export async function fetchProductWorkspaceFiles(
  workspacePath?: string,
  subPath?: string,
  recursive = false,
  onTruncated?: (truncated: boolean) => void,
  signal?: AbortSignal,
  throwOnError = false,
): Promise<WorkspaceTreeFileItem[]> {
  const mode = getActiveConnectionInfo().mode;
  if (workspacePath === '' || (workspacePath !== undefined && !workspacePath.trim())) {
    onTruncated?.(false);
    return [];
  }
  if (mode !== 'server-hub' && mode !== 'android-standalone') {
    onTruncated?.(false);
    if (throwOnError) {
      throw new Error('本机服务未连接，无法读取工作区目录');
    }
    return [];
  }
  const params = new URLSearchParams();
  if (workspacePath && mode === 'server-hub') params.set('workspacePath', workspacePath);
  if (subPath) params.set('subPath', subPath);
  if (recursive) params.set('recursive', '1');
  const url = resolveHubApiUrl(`/v1/workspaces/files?${params.toString()}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('读取目录超时，请稍后重试', 'TimeoutError')), 3_000);
  try {
    const authedInit = withAndroidLoopbackAuth(url, signal ? { signal } : {});
    const reqSignal = authedInit.signal ? AbortSignal.any([authedInit.signal, ctrl.signal]) : ctrl.signal;
    const res = await fetch(url, { ...authedInit, signal: reqSignal });
    const isJson = (res.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
    const data = isJson ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
    if (res.ok && data && data.ok !== false && Array.isArray(data.files)) {
      onTruncated?.(Boolean(data.truncated));
      return data.files as WorkspaceTreeFileItem[];
    }
    onTruncated?.(false);
    throw new Error(formatLocalWorkspaceFilesError(res.status, data));
  } catch (err) {
    onTruncated?.(false);
    if (signal?.aborted) {
      throw err instanceof Error ? err : new DOMException('Aborted', 'AbortError');
    }
    if (ctrl.signal.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
      throw Object.assign(new Error('读取目录超时，请稍后重试'), { name: 'TimeoutError' });
    }
    if (err instanceof Error && err.message) throw err;
    throw new Error('读取目录失败，请检查本机服务连接');
  } finally {
    clearTimeout(timer);
  }
}

export async function readProductWorkspaceFile(
  workspacePath: string | undefined,
  relFile: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; path: string; content: string; truncated: boolean }> {
  const mode = getActiveConnectionInfo().mode;
  if (workspacePath === '' || (workspacePath !== undefined && !workspacePath.trim())) {
    return { ok: false, path: relFile, content: '请先选择项目工作区后再预览文件内容。', truncated: false };
  }
  if (mode !== 'server-hub' && mode !== 'android-standalone') {
    return { ok: false, path: relFile, content: '连接本机服务后可预览文件内容。', truncated: false };
  }
  const params = new URLSearchParams({ readFile: relFile });
  if (workspacePath && mode === 'server-hub') params.set('workspacePath', workspacePath);
  const res = await fetchProductJson(
    resolveHubApiUrl(`/v1/workspaces/files?${params.toString()}`),
    signal ? { signal } : {},
    3_500,
  );
  if (res.data && typeof res.data.content === 'string') {
    return {
      ok: Boolean(res.data.ok),
      path: String(res.data.path ?? relFile),
      content: res.data.content,
      truncated: Boolean(res.data.truncated),
    };
  }
  return { ok: false, path: relFile, content: '读取文件失败。', truncated: false };
}

/**
 * Local Registered Workspace Switcher, Scoped Registration, Folder Browser & File Tree Routes (`routes-workspaces.ts`).
 * Extracted from `routes-agenthub-v3.ts` for strict single-file hygiene (<= 800 lines).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { isRemoteWorkspaceId } from './local-runner-direct.js';
import type { AgentHubRouteContext } from './routes-agenthub-v3.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import { safeRealpathAsync } from './workspace-fs-helpers.js';
import { collectWorkspaceGitDiff } from './workspace-git-diff.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

export async function handleWorkspaceRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  ctx: AgentHubRouteContext,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();
  const { workspaceBrowser } = ctx;

  if (method === 'GET' && pathname === '/v1/workspaces') {
    const refresh = reqUrl.searchParams.get('refresh') === '1' || reqUrl.searchParams.get('refresh') === 'true';
    const workspaces = await workspaceBrowser.listWorkspaces(refresh);
    sendJson(res, 200, { ok: true, workspaces });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/git') {
    const targetPath = reqUrl.searchParams.get('path') ?? undefined;
    const refresh = reqUrl.searchParams.get('refresh') === '1' || reqUrl.searchParams.get('refresh') === 'true';
    const workspace = await workspaceBrowser.getWorkspaceGitInfo(targetPath, refresh);
    if (!workspace) {
      sendJson(res, 404, { ok: false, error: 'workspace_not_found', message: 'Workspace is not registered or unavailable.' });
      return true;
    }
    sendJson(res, 200, { ok: true, workspace });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/workspaces/register') {
    const body = await readJsonBody(req);
    const outcome = await workspaceBrowser.registerScopedWorkspace(typeof body.path === 'string' ? body.path : '');
    if (!outcome.ok || !outcome.workspace) {
      const status = outcome.error === 'forbidden_workspace_path'
        ? 403
        : outcome.error === 'workspace_not_found' || outcome.error === 'path_not_found'
          ? 404
          : 400;
      sendJson(res, status, {
        ok: false,
        error: outcome.error ?? 'invalid_workspace_path',
        message: outcome.message ?? 'Workspace could not be registered.',
      });
      return true;
    }
    sendJson(res, 200, { ok: true, scoped: true, workspace: outcome.workspace });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/workspaces/select') {
    const body = await readJsonBody(req);
    const rawPath = typeof body.path === 'string' ? body.path : '';
    const outcome = await workspaceBrowser.selectWorkspaceDetailed(rawPath);
    if (!outcome.ok || !outcome.workspace) {
      sendJson(res, 400, {
        ok: false,
        error: outcome.error ?? 'invalid_workspace_path',
        message: outcome.message ?? 'Selected directory could not be opened or created.',
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      created: outcome.created,
      workspace: outcome.workspace,
      workspaces: workspaceBrowser.getWorkspacesSnapshot(),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/browse') {
    const pathParam = reqUrl.searchParams.get('path') ?? undefined;
    const result = await workspaceBrowser.browseDirectory(pathParam);
    sendJson(res, result.ok ? 200 : result.error === 'forbidden_workspace_path' ? 403 : 400, result);
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/files') {
    const workspacePath = reqUrl.searchParams.get('workspacePath') ?? undefined;
    const readFile = reqUrl.searchParams.get('readFile');
    if (readFile) {
      const preview = await workspaceBrowser.readWorkspaceFilePreview(workspacePath, readFile);
      sendJson(res, preview.status, preview);
      return true;
    }
    const subPath = reqUrl.searchParams.get('subPath') ?? undefined;
    const recursive = reqUrl.searchParams.get('recursive') === '1' || reqUrl.searchParams.get('recursive') === 'true';
    const listed = await workspaceBrowser.listWorkspaceFiles(workspacePath, subPath, recursive);
    if (!listed.ok) {
      const error = listed.error ?? 'workspace_not_registered';
      const status =
        error === 'workspace_missing' || error === 'path_not_found'
          ? 404
          : error === 'not_a_directory'
            ? 400
            : error === 'workspace_not_registered' || error === 'forbidden_path' || error === 'permission_denied'
              ? 403
              : 500;
      sendJson(res, status, {
        ok: false,
        error,
        ...(listed.workspacePath ? { workspacePath: listed.workspacePath } : {}),
        files: [],
      });
      return true;
    }
    sendJson(res, 200, { ok: true, workspacePath: listed.workspacePath, files: listed.files, truncated: Boolean(listed.truncated) });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/workspaces/diff') {
    const rawWs = reqUrl.searchParams.get('workspacePath') ?? undefined;
    const resolved = await workspaceBrowser.resolveRegisteredWorkspaceStatusAsync(rawWs);
    if (resolved.status === 'missing') {
      sendJson(res, 404, {
        ok: false,
        error: 'workspace_missing',
        workspacePath: resolved.path,
        isGitRepo: false,
        totalAdded: 0,
        totalRemoved: 0,
        files: [],
      });
      return true;
    }
    let resolvedRoot: string | null = resolved.status === 'ok' ? resolved.path : null;
    if (!resolvedRoot && rawWs?.trim() && ctx.localRunnerDirect) {
      const liveSnap = await ctx.localRunnerDirect.fetchLiveSnapshot().catch(() => null);
      const absReq = resolve(rawWs.trim());
      const requested = await safeRealpathAsync(absReq);
      if (liveSnap && requested && !workspaceBrowser.isProtectedPath(requested)) {
        for (const ws of Object.values(liveSnap.workspaceLabels)) {
          const cleanWs = ws.trim();
          if (!cleanWs || isRemoteWorkspaceId(cleanWs)) continue;
          const root = await safeRealpathAsync(cleanWs);
          if (root && isPathInsideRoot(root, requested)) {
            resolvedRoot = requested;
            break;
          }
        }
      }
    }
    if (!resolvedRoot) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', isGitRepo: false, totalAdded: 0, totalRemoved: 0, files: [] });
      return true;
    }
    const result = await collectWorkspaceGitDiff(resolvedRoot);
    const status = result.ok ? 200 : result.error === 'workspace_missing' ? 404 : 500;
    sendJson(res, status, result);
    return true;
  }

  return false;
}

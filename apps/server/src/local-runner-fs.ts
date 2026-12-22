/**
 * Local-First Direct Remote Filesystem Handler (`/v3/remote/runners/:id/fs/*`) (`local-runner-fs.ts`).
 * Serves `fs/dirs`, `fs/mkdir`, and `fs/select` directly for the local `osmat-runner`
 * while enforcing the same path security fences as `RegisteredWorkspaceBrowser`.
 * Author: Tanner
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';
import {
  canonicalizeSegment,
  expandHomeDir,
  FORBIDDEN_PATH_SEGMENTS,
  hasForbiddenPathSegment,
  hasInvalidPathChars,
  isAbsoluteWorkspacePath,
  isProtectedSystemPath,
  safeLstat,
  safeRealpath,
} from './workspace-path-guard.js';

function isValidFolderName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  if (hasInvalidPathChars(name)) return false;
  if (FORBIDDEN_PATH_SEGMENTS.has(canonicalizeSegment(name))) return false;
  return true;
}

export async function tryHandleLocalRunnerFsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  safePath: string,
  reqUrl: URL,
  localDirect: LocalOsmatRunnerDirectClient | undefined,
  workspaceBrowser: RegisteredWorkspaceBrowser,
): Promise<boolean> {
  if (!localDirect) return false;
  const fsMatch = /^\/v3\/remote\/runners\/([^/]+)\/fs\/(dirs|mkdir|select)$/.exec(safePath);
  if (!fsMatch) return false;
  const targetRunnerId = decodeURIComponent(fsMatch[1]!);
  const action = fsMatch[2]!;
  if (!(await localDirect.matchesLocalRunnerId(targetRunnerId))) return false;

  if (action === 'dirs' && method === 'GET') {
    const rawPath = reqUrl.searchParams.get('path') ?? undefined;
    const browse = workspaceBrowser.browseDirectory(rawPath);
    if (!browse.ok) {
      const code = browse.error === 'forbidden_workspace_path' ? 'workspace_path_forbidden' : (browse.error ?? 'path_not_found');
      sendJson(res, code === 'workspace_path_forbidden' ? 403 : 400, {
        ok: false,
        local_direct: true,
        error: code,
        message: browse.message,
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      local_direct: true,
      current_path: browse.currentPath,
      display_path: browse.currentPath,
      parent_path: browse.parentPath,
      home_path: homedir(),
      roots: browse.roots,
      entries: browse.entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        has_children: entry.hasChildren,
      })),
    });
    return true;
  }

  if (action === 'mkdir' && method === 'POST') {
    const body = await readJsonBody(req);
    const rawParent = typeof body.path === 'string' ? body.path.trim() : '';
    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!rawParent || !isValidFolderName(rawName)) {
      sendJson(res, 400, { ok: false, local_direct: true, error: 'invalid_folder_name' });
      return true;
    }
    const expandedParent = expandHomeDir(rawParent);
    if (hasInvalidPathChars(expandedParent) || !isAbsoluteWorkspacePath(expandedParent)) {
      sendJson(res, 400, { ok: false, local_direct: true, error: 'invalid_body' });
      return true;
    }
    const parentAbs = resolve(expandedParent);
    if (workspaceBrowser.isProtectedWorkspacePath(parentAbs, true)) {
      sendJson(res, 403, { ok: false, local_direct: true, error: 'workspace_path_forbidden' });
      return true;
    }
    const parentLstat = safeLstat(parentAbs);
    if (!parentLstat) {
      sendJson(res, 404, { ok: false, local_direct: true, error: 'path_not_found' });
      return true;
    }
    if (parentLstat.isSymbolicLink() && !existsSync(parentAbs)) {
      sendJson(res, 400, { ok: false, local_direct: true, error: 'broken_symlink' });
      return true;
    }
    try {
      if (!statSync(parentAbs).isDirectory()) {
        sendJson(res, 400, { ok: false, local_direct: true, error: 'path_not_found' });
        return true;
      }
    } catch {
      sendJson(res, 403, { ok: false, local_direct: true, error: 'permission_denied' });
      return true;
    }
    const realParent = safeRealpath(parentAbs);
    if (!realParent || hasForbiddenPathSegment(realParent) || isProtectedSystemPath(realParent)) {
      sendJson(res, 403, { ok: false, local_direct: true, error: 'workspace_path_forbidden' });
      return true;
    }
    const targetDir = join(parentAbs, rawName);
    if (workspaceBrowser.isProtectedWorkspacePath(targetDir, false)) {
      sendJson(res, 403, { ok: false, local_direct: true, error: 'workspace_path_forbidden' });
      return true;
    }
    if (safeLstat(targetDir) !== null) {
      sendJson(res, 409, { ok: false, local_direct: true, error: 'already_exists' });
      return true;
    }
    try {
      mkdirSync(targetDir);
      sendJson(res, 200, { ok: true, local_direct: true, created_path: targetDir });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const errCode = code === 'EEXIST' ? 'already_exists' : code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'mkdir_failed';
      sendJson(res, errCode === 'already_exists' ? 409 : errCode === 'permission_denied' ? 403 : 400, {
        ok: false,
        local_direct: true,
        error: errCode,
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (action === 'select' && method === 'POST') {
    const body = await readJsonBody(req);
    const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!rawPath) {
      sendJson(res, 400, { ok: false, local_direct: true, error: 'invalid_body' });
      return true;
    }
    const selected = await workspaceBrowser.selectWorkspaceDetailed(rawPath);
    if (!selected.ok || !selected.workspace) {
      const code = selected.error === 'forbidden_workspace_path' ? 'workspace_path_forbidden' : (selected.error ?? 'path_not_found');
      sendJson(res, code === 'workspace_path_forbidden' ? 403 : 400, {
        ok: false,
        local_direct: true,
        error: code,
        message: selected.message,
      });
      return true;
    }
    const auth = await localDirect.authorizeWorkspaceDirect(targetRunnerId, selected.workspace.path);
    if (!auth.handled || auth.status >= 400) {
      sendJson(res, auth.handled ? auth.status : 503, auth.handled ? auth.body : { ok: false, error: 'runner_offline' });
      return true;
    }
    const workspaceId = typeof auth.body.workspace === 'string' && auth.body.workspace.trim()
      ? auth.body.workspace.trim()
      : selected.workspace.path;
    sendJson(res, 200, {
      ok: true,
      local_direct: true,
      workspace_id: workspaceId,
      display_path: selected.workspace.path,
      label: basename(selected.workspace.path) || selected.workspace.path,
    });
    return true;
  }

  return false;
}

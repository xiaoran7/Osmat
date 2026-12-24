import { mkdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { runnerWorkspaceId } from './local-runner-merge.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';

export async function tryHandleLocalRunnerFsRoute(
  req: IncomingMessage, res: ServerResponse, method: string, safePath: string, url: URL,
  direct: LocalOsmatRunnerDirectClient, browser: RegisteredWorkspaceBrowser,
): Promise<boolean> {
  const match = /^\/v3\/remote\/runners\/([^/]+)\/fs\/(dirs|mkdir|select)$/.exec(safePath);
  if (!match) return false;
  const runnerId = decodeURIComponent(match[1]!);
  const action = match[2];
  if (method !== (action === 'dirs' ? 'GET' : 'POST') || !(await direct.matchesLocalRunnerId(runnerId))) return false;

  function fail(reason: string) {
    const error = reason === 'forbidden_workspace_path' ? 'workspace_path_forbidden' : reason;
    const status: Record<string, number> = {
      workspace_path_forbidden: 403, permission_denied: 403, path_not_found: 404,
      already_exists: 409, runner_offline: 503, authorize_workspace_failed: 502,
    };
    sendJson(res, Object.hasOwn(status, error) ? status[error]! : 400, { ok: false, local_direct: true, error });
    return true;
  }

  if (action === 'dirs') {
    const result = await browser.browseDirectory(url.searchParams.get('path') || homedir());
    if (!result.ok) return fail(result.error ?? 'path_not_found');
    sendJson(res, 200, {
      ok: true, local_direct: true, current_path: result.currentPath, display_path: result.currentPath,
      parent_path: result.parentPath, home_path: homedir(), roots: result.roots,
      entries: result.entries.map(({ name, path, hasChildren }) => ({ name, path, has_children: hasChildren })),
    });
    return true;
  }

  const body = await readJsonBody(req);
  if (typeof body.path !== 'string' || !body.path.trim()) return fail('invalid_body');
  const checked = await browser.checkDirectory(body.path, false);
  if (checked.error) return fail(checked.error);

  if (action === 'mkdir') {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120 || /[/\\:<>"|?*\p{Cc}]|\.$/u.test(name) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) {
      return fail('invalid_folder_name');
    }
    const target = join(checked.real, name);
    if (browser.isProtectedPath(target)) return fail('workspace_path_forbidden');
    try {
      await mkdir(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return fail('already_exists');
      if (code === 'ENOENT') return fail('path_not_found');
      return fail(code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'mkdir_failed');
    }
    sendJson(res, 200, { ok: true, local_direct: true, created_path: target });
    return true;
  }

  const auth = await direct.authorizeWorkspaceDirect(runnerId, checked.real);
  if (!auth.workspace) return fail(auth.error ?? 'authorize_workspace_failed');
  sendJson(res, 200, {
    ok: true, local_direct: true, workspace_id: runnerWorkspaceId(auth.workspace),
    display_path: auth.workspace, label: basename(auth.workspace) || auth.workspace,
  });
  return true;
}

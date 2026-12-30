/**
 * Osmat Workspace-Guarded Project Rules HTTP Routes (`routes-rules.ts`).
 * - `GET /v1/rules?workspacePath=<registered>`
 * - `POST /v1/rules` (create global, root, or modular `.Osmat/rules/*.md` file)
 * - `PATCH /v1/rules` / `PATCH /v1/rules/:id` (edit content or toggle enabled state)
 * - `DELETE /v1/rules` / `DELETE /v1/rules/:id` (remove allowed rule file)
 * Validates every workspacePath with `resolveStrictRegisteredWorkspace` and invalidates
 * both preview and live prompt caches on mutations.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProjectRuleScope } from '@osmat/protocol';
import { invalidatePreviewPromptCache } from './prompt-preview.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import {
  createProjectRule,
  deleteProjectRule,
  updateProjectRule,
} from './rules-sync.js';
import {
  invalidateProjectRulesCache,
  resolveEnabledProjectRulesAsync,
} from './rules-sync-async.js';

function readOptionalString(body: Record<string, unknown>, reqUrl: URL, key: string): string {
  if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim();
  return reqUrl.searchParams.get(key)?.trim() ?? '';
}

function parseRuleScope(raw: unknown): ProjectRuleScope | null {
  if (raw === 'global' || raw === 'workspace-root' || raw === 'workspace') return raw;
  return null;
}

function resolveValidatedWorkspace(
  rawPath: string,
  options: OsmatProductRouteOptions,
): { ok: true; workspaceRoot: string | null } | { ok: false; status: number; error: string; message: string } {
  if (!rawPath) return { ok: true, workspaceRoot: null };
  const resolved = resolveStrictRegisteredWorkspace(rawPath, options);
  if (!resolved) {
    return {
      ok: false,
      status: 400,
      error: 'workspace_not_registered',
      message: `Workspace path "${rawPath}" is not registered.`,
    };
  }
  return { ok: true, workspaceRoot: resolved };
}

function invalidateRulesCaches(options: OsmatProductRouteOptions): void {
  invalidateProjectRulesCache(options.productStore.osmatHome?.rootDir);
  invalidatePreviewPromptCache(options.productStore.promptCache);
  options.productStore.promptCache.invalidateAll?.();
}

export async function handleProductRulesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();
  const isBase = pathname === '/v1/rules';
  const itemMatch = isBase ? null : /^\/v1\/rules\/([^/]+)$/.exec(pathname);
  if (!isBase && !itemMatch) return false;

  const osmatHomeDir = options.productStore.osmatHome?.rootDir;

  if (method === 'GET' && isBase) {
    const rawWs = reqUrl.searchParams.get('workspacePath')?.trim() ?? '';
    const ws = resolveValidatedWorkspace(rawWs, options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const { summary } = await resolveEnabledProjectRulesAsync(osmatHomeDir, ws.workspaceRoot);
    sendJson(res, 200, { ok: true, workspacePath: ws.workspaceRoot, ...summary });
    return true;
  }

  if (method === 'POST' && isBase) {
    const body = await readJsonBody(req);
    const scope = parseRuleScope(body.scope);
    if (!scope) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_scope',
        message: 'Rule scope must be "global", "workspace-root", or "workspace".',
      });
      return true;
    }
    const ws = resolveValidatedWorkspace(readOptionalString(body, reqUrl, 'workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const name = typeof body.name === 'string' ? body.name : '';
    const content = typeof body.content === 'string' ? body.content : '';
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;

    const outcome = createProjectRule({
      osmatHomeDir,
      workspaceRoot: ws.workspaceRoot,
      scope,
      name,
      content,
      enabled,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { ok: false, error: outcome.error, message: outcome.message });
      return true;
    }
    invalidateRulesCaches(options);
    sendJson(res, 200, { ok: true, workspacePath: ws.workspaceRoot, rule: outcome.rule, ...outcome.summary });
    return true;
  }

  if (method === 'PATCH') {
    const body = await readJsonBody(req);
    const ws = resolveValidatedWorkspace(readOptionalString(body, reqUrl, 'workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const id = itemMatch ? decodeURIComponent(itemMatch[1]!) : readOptionalString(body, reqUrl, 'id');
    const content = typeof body.content === 'string' ? body.content : undefined;
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
    if (content === undefined && enabled === undefined) {
      sendJson(res, 400, { ok: false, error: 'empty_patch', message: 'Provide "content" and/or "enabled" to update a rule.' });
      return true;
    }

    const outcome = updateProjectRule({
      osmatHomeDir,
      workspaceRoot: ws.workspaceRoot,
      id,
      content,
      enabled,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { ok: false, error: outcome.error, message: outcome.message });
      return true;
    }
    invalidateRulesCaches(options);
    sendJson(res, 200, { ok: true, workspacePath: ws.workspaceRoot, rule: outcome.rule, ...outcome.summary });
    return true;
  }

  if (method === 'DELETE') {
    const body = await readJsonBody(req);
    const ws = resolveValidatedWorkspace(readOptionalString(body, reqUrl, 'workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const id = itemMatch ? decodeURIComponent(itemMatch[1]!) : readOptionalString(body, reqUrl, 'id');
    const outcome = deleteProjectRule({
      osmatHomeDir,
      workspaceRoot: ws.workspaceRoot,
      id,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { ok: false, error: outcome.error, message: outcome.message });
      return true;
    }
    invalidateRulesCaches(options);
    sendJson(res, 200, { ok: true, deleted: true, id, workspacePath: ws.workspaceRoot, ...outcome.summary });
    return true;
  }

  return false;
}

/**
 * Osmat Workspace-Guarded Lifecycle Hooks HTTP Routes (`routes-hooks.ts`).
 * - `GET /v1/hooks?workspacePath=<registered>`
 * - `POST /v1/hooks` (create global or workspace hook script)
 * - `PATCH /v1/hooks` / `PATCH /v1/hooks/:id` (edit script content or toggle enabled state)
 * - `POST /v1/hooks/trust` / `POST /v1/hooks/:id/trust` (approve or revoke workspace SHA-256 trust)
 * - `DELETE /v1/hooks` / `DELETE /v1/hooks/:id` (delete hook script)
 * Validates every workspacePath with `resolveStrictRegisteredWorkspace`.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HookScope } from '@osmat/protocol';
import {
  createHook,
  deleteHook,
  discoverHooks,
  isAgentHookEventName,
  setHookTrust,
  updateHook,
} from './hooks-sync.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';

function readOptionalString(body: Record<string, unknown>, reqUrl: URL, key: string): string {
  if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim();
  return reqUrl.searchParams.get(key)?.trim() ?? '';
}

function parseHookScope(raw: unknown): HookScope | null {
  if (raw === 'global' || raw === 'workspace') return raw;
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

export async function handleProductHooksRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();
  const isBase = pathname === '/v1/hooks';
  const isTrustBase = pathname === '/v1/hooks/trust';
  const itemTrustMatch = /^\/v1\/hooks\/([^/]+)\/trust$/.exec(pathname);
  const itemMatch = isBase || isTrustBase || itemTrustMatch ? null : /^\/v1\/hooks\/([^/]+)$/.exec(pathname);
  if (!isBase && !isTrustBase && !itemTrustMatch && !itemMatch) return false;

  const osmatHomeDir = options.productStore.osmatHome?.rootDir;

  if (method === 'GET' && isBase) {
    const rawWs = reqUrl.searchParams.get('workspacePath')?.trim() ?? '';
    const ws = resolveValidatedWorkspace(rawWs, options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const { summary } = discoverHooks(osmatHomeDir, ws.workspaceRoot);
    sendJson(res, 200, { ok: true, workspacePath: ws.workspaceRoot, ...summary });
    return true;
  }

  if (method === 'POST' && (isTrustBase || itemTrustMatch)) {
    const body = await readJsonBody(req);
    const ws = resolveValidatedWorkspace(readOptionalString(body, reqUrl, 'workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const id = itemTrustMatch ? decodeURIComponent(itemTrustMatch[1]!) : readOptionalString(body, reqUrl, 'id');
    const approved = typeof body.approved === 'boolean' ? body.approved : true;
    const outcome = setHookTrust({
      osmatHomeDir,
      workspaceRoot: ws.workspaceRoot,
      id,
      approved,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { ok: false, error: outcome.error, message: outcome.message });
      return true;
    }
    sendJson(res, 200, { ok: true, workspacePath: ws.workspaceRoot, hook: outcome.hook, ...outcome.summary });
    return true;
  }

  if (method === 'POST' && isBase) {
    const body = await readJsonBody(req);
    const scope = parseHookScope(body.scope);
    if (!scope) {
      sendJson(res, 400, { ok: false, error: 'invalid_scope', message: 'Hook scope must be "global" or "workspace".' });
      return true;
    }
    if (!isAgentHookEventName(body.eventName)) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_event_name',
        message: 'Hook eventName must be one of PreToolUse, PostToolUse, TaskStart, TaskComplete.',
      });
      return true;
    }
    const ws = resolveValidatedWorkspace(readOptionalString(body, reqUrl, 'workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const name = typeof body.name === 'string' ? body.name : undefined;
    const content = typeof body.content === 'string' ? body.content : '';
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;

    const outcome = createHook({
      osmatHomeDir,
      workspaceRoot: ws.workspaceRoot,
      scope,
      eventName: body.eventName,
      name,
      content,
      enabled,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { ok: false, error: outcome.error, message: outcome.message });
      return true;
    }
    sendJson(res, 200, { ok: true, workspacePath: ws.workspaceRoot, hook: outcome.hook, ...outcome.summary });
    return true;
  }

  if (method === 'PATCH' && (isBase || itemMatch)) {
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
      sendJson(res, 400, { ok: false, error: 'empty_patch', message: 'Provide "content" and/or "enabled" to update a hook.' });
      return true;
    }
    const outcome = updateHook({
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
    sendJson(res, 200, { ok: true, workspacePath: ws.workspaceRoot, hook: outcome.hook, ...outcome.summary });
    return true;
  }

  if (method === 'DELETE' && (isBase || itemMatch)) {
    const body = await readJsonBody(req);
    const ws = resolveValidatedWorkspace(readOptionalString(body, reqUrl, 'workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, ws.status, { ok: false, error: ws.error, message: ws.message });
      return true;
    }
    const id = itemMatch ? decodeURIComponent(itemMatch[1]!) : readOptionalString(body, reqUrl, 'id');
    const outcome = deleteHook({
      osmatHomeDir,
      workspaceRoot: ws.workspaceRoot,
      id,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { ok: false, error: outcome.error, message: outcome.message });
      return true;
    }
    sendJson(res, 200, { ok: true, deleted: true, id, workspacePath: ws.workspaceRoot, ...outcome.summary });
    return true;
  }

  return false;
}

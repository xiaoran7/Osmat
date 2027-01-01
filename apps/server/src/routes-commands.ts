/**
 * Osmat Workspace-Guarded Slash Commands HTTP Routes (`routes-commands.ts`).
 * Mirrors `routes-skills.ts` conventions:
 * - `GET /v1/commands` (optional `workspacePath` layered view: global -> project)
 * - `POST /v1/commands`, `PATCH /v1/commands/:id`, `DELETE /v1/commands/:id`
 *   with strict registered `workspacePath` validation and HTTP 409 guards for project-scoped commands.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { SlashCommandScope } from '@osmat/protocol';
import {
  createGlobalSlashCommand,
  deleteGlobalSlashCommand,
  loadLayeredSlashCommandsAsync,
  updateGlobalSlashCommand,
} from './command-sync.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';

interface ResolvedCommandWriteContext {
  ok: true;
  commandsDir: string;
  resolvedWs: string | null;
  projectCommandIds: Set<string>;
}

interface RejectedCommandWriteContext {
  ok: false;
  status: number;
  error: string;
  message: string;
}

function readOptionalString(body: Record<string, unknown>, reqUrl: URL, key: string): string {
  if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim();
  return reqUrl.searchParams.get(key)?.trim() ?? '';
}

function parseWriteScope(raw: string): SlashCommandScope | 'invalid' | null {
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (lowered === 'global' || lowered === 'project') return lowered;
  return 'invalid';
}

function resolveGlobalCommandsDir(options: OsmatProductRouteOptions): string {
  return options.productStore.osmatHome?.commandsDir ?? join(resolveDefaultOsmatHomeDir(), 'commands');
}

async function resolveCommandWriteContext(
  body: Record<string, unknown>,
  reqUrl: URL,
  options: OsmatProductRouteOptions,
): Promise<ResolvedCommandWriteContext | RejectedCommandWriteContext> {
  const scope = parseWriteScope(readOptionalString(body, reqUrl, 'scope'));
  if (scope === 'invalid') {
    return {
      ok: false,
      status: 400,
      error: 'invalid_scope',
      message: 'Command write scope must be "global" or "project".',
    };
  }
  if (scope === 'project') {
    return {
      ok: false,
      status: 409,
      error: 'project_command_read_only',
      message: 'Project-scoped commands in <workspace>/.Osmat/commands/ are read-only via /v1/commands; edit the workspace files directly.',
    };
  }

  const commandsDir = resolveGlobalCommandsDir(options);
  const rawWorkspacePath = readOptionalString(body, reqUrl, 'workspacePath');
  if (!rawWorkspacePath) {
    return { ok: true, commandsDir, resolvedWs: null, projectCommandIds: new Set() };
  }

  const resolvedWs = resolveStrictRegisteredWorkspace(rawWorkspacePath, options);
  if (!resolvedWs) {
    return {
      ok: false,
      status: 400,
      error: 'workspace_not_registered',
      message: `Workspace path "${rawWorkspacePath}" is not registered.`,
    };
  }

  const layered = await loadLayeredSlashCommandsAsync(commandsDir, resolvedWs);
  return {
    ok: true,
    commandsDir,
    resolvedWs,
    projectCommandIds: new Set(layered.projectCommandIds),
  };
}

export async function handleProductCommandsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'GET' && pathname === '/v1/commands') {
    const wsParam = reqUrl.searchParams.get('workspacePath')?.trim();
    const resolvedWs = wsParam ? resolveStrictRegisteredWorkspace(wsParam, options) : null;
    if (wsParam && !resolvedWs) {
      sendJson(res, 400, {
        ok: false,
        error: 'workspace_not_registered',
        message: `Workspace path "${wsParam}" is not registered.`,
      });
      return true;
    }
    const { commands } = await loadLayeredSlashCommandsAsync(resolveGlobalCommandsDir(options), resolvedWs);
    sendJson(res, 200, { ok: true, commands });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/commands') {
    const body = await readJsonBody(req);
    const ctx = await resolveCommandWriteContext(body, reqUrl, options);
    if (!ctx.ok) {
      sendJson(res, ctx.status, { ok: false, error: ctx.error, message: ctx.message });
      return true;
    }
    const rawId = typeof body.id === 'string' ? body.id : typeof body.name === 'string' ? body.name : '';
    const rawBody = typeof body.body === 'string' ? body.body : typeof body.content === 'string' ? body.content : '';
    const description = typeof body.description === 'string' ? body.description : '';

    if (ctx.projectCommandIds.has(rawId.trim())) {
      const { commands } = await loadLayeredSlashCommandsAsync(ctx.commandsDir, ctx.resolvedWs);
      sendJson(res, 409, {
        ok: false,
        error: 'project_command_read_only',
        message: `Command "/${rawId.trim()}" is defined in <workspace>/.Osmat/commands/ and is read-only via /v1/commands.`,
        commands,
      });
      return true;
    }

    const created = createGlobalSlashCommand(ctx.commandsDir, { id: rawId, description, body: rawBody });
    const { commands } = await loadLayeredSlashCommandsAsync(ctx.commandsDir, ctx.resolvedWs);
    if (!created.ok) {
      sendJson(res, created.status, { ok: false, error: created.error, message: created.message, commands });
      return true;
    }
    sendJson(res, 200, { ok: true, command: created.command, commands });
    return true;
  }

  const itemMatch = /^\/v1\/commands\/([^/]+)$/.exec(pathname);
  if (!itemMatch) return false;

  const commandId = decodeURIComponent(itemMatch[1]!);

  if (method === 'PATCH') {
    const body = await readJsonBody(req);
    const ctx = await resolveCommandWriteContext(body, reqUrl, options);
    if (!ctx.ok) {
      sendJson(res, ctx.status, { ok: false, error: ctx.error, message: ctx.message });
      return true;
    }
    if (ctx.projectCommandIds.has(commandId.trim())) {
      const { commands } = await loadLayeredSlashCommandsAsync(ctx.commandsDir, ctx.resolvedWs);
      sendJson(res, 409, {
        ok: false,
        error: 'project_command_read_only',
        message: `Command "/${commandId.trim()}" is defined in <workspace>/.Osmat/commands/ and is read-only via /v1/commands.`,
        commands,
      });
      return true;
    }
    const patchBody = typeof body.body === 'string'
      ? body.body
      : typeof body.content === 'string'
        ? body.content
        : undefined;
    const updated = await updateGlobalSlashCommand(ctx.commandsDir, commandId, {
      ...(typeof body.description === 'string' ? { description: body.description } : {}),
      ...(patchBody !== undefined ? { body: patchBody } : {}),
    });
    const { commands } = await loadLayeredSlashCommandsAsync(ctx.commandsDir, ctx.resolvedWs);
    if (!updated.ok) {
      sendJson(res, updated.status, { ok: false, error: updated.error, message: updated.message, commands });
      return true;
    }
    sendJson(res, 200, { ok: true, command: updated.command, commands });
    return true;
  }

  if (method === 'DELETE') {
    const body = await readJsonBody(req);
    const ctx = await resolveCommandWriteContext(body, reqUrl, options);
    if (!ctx.ok) {
      sendJson(res, ctx.status, { ok: false, error: ctx.error, message: ctx.message });
      return true;
    }
    if (ctx.projectCommandIds.has(commandId.trim())) {
      const { commands } = await loadLayeredSlashCommandsAsync(ctx.commandsDir, ctx.resolvedWs);
      sendJson(res, 409, {
        ok: false,
        error: 'project_command_read_only',
        message: `Command "/${commandId.trim()}" is defined in <workspace>/.Osmat/commands/ and is read-only via /v1/commands.`,
        commands,
      });
      return true;
    }
    const deleted = deleteGlobalSlashCommand(ctx.commandsDir, commandId);
    const { commands } = await loadLayeredSlashCommandsAsync(ctx.commandsDir, ctx.resolvedWs);
    if (!deleted.ok) {
      sendJson(res, deleted.status, { ok: false, error: deleted.error, message: deleted.message, commands });
      return true;
    }
    sendJson(res, 200, { ok: true, deleted: true, id: commandId, commands });
    return true;
  }

  return false;
}

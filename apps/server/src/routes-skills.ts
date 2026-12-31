/**
 * Osmat v2.0.0 Workspace-Guarded Skills HTTP Routes (`routes-skills.ts`).
 * Extracted from `routes-product.ts` to keep route modules cleanly under 800 lines.
 * - `GET /v1/skills` (optional `workspacePath` layered view)
 * - `POST /v1/skills`, `PATCH /v1/skills/:id`, `DELETE /v1/skills/:id`
 *   with strict registered `workspacePath` validation and `resolveWorkspaceSkillsAsync`
 *   project-override 409 write guards.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SkillCategory } from '@osmat/protocol';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import { resolveWorkspaceSkillsAsync, type WorkspaceSkillResolution } from './skill-sync.js';

type SkillWriteScope = 'global' | 'project';

interface ResolvedSkillWriteContext {
  ok: true;
  wsResolution: WorkspaceSkillResolution | null;
}

interface RejectedSkillWriteContext {
  ok: false;
  status: number;
  error: string;
  message: string;
}

function readOptionalString(body: Record<string, unknown>, reqUrl: URL, key: string): string {
  if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim();
  return reqUrl.searchParams.get(key)?.trim() ?? '';
}

function parseWriteScope(raw: string): SkillWriteScope | 'invalid' | null {
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (lowered === 'global' || lowered === 'project') return lowered;
  return 'invalid';
}

async function resolveSkillWriteContext(
  body: Record<string, unknown>,
  reqUrl: URL,
  options: OsmatProductRouteOptions,
): Promise<ResolvedSkillWriteContext | RejectedSkillWriteContext> {
  const scope = parseWriteScope(readOptionalString(body, reqUrl, 'scope'));
  if (scope === 'invalid') {
    return {
      ok: false,
      status: 400,
      error: 'invalid_scope',
      message: 'Skill write scope must be "global" or "project".',
    };
  }
  if (scope === 'project') {
    return {
      ok: false,
      status: 409,
      error: 'project_skill_read_only',
      message: 'Project-scoped skills in <workspace>/.Osmat/skills/ are read-only via /v1/skills; edit the workspace files directly.',
    };
  }

  const rawWorkspacePath = readOptionalString(body, reqUrl, 'workspacePath');
  if (!rawWorkspacePath) {
    return { ok: true, wsResolution: null };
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

  const wsResolution = await resolveWorkspaceSkillsAsync(options.productStore, resolvedWs, { forceRefresh: true });
  return { ok: true, wsResolution };
}

function resolveMutationErrorStatus(
  error: string | undefined,
  wsResolution: WorkspaceSkillResolution | null,
  skillId?: string,
): number {
  if (wsResolution) {
    const cleanId = skillId?.trim();
    if ((cleanId && wsResolution.projectSkillIds.includes(cleanId)) || error?.includes('.Osmat/skills/')) {
      return 409;
    }
  }
  return error?.includes('not found') ? 404 : 400;
}

function listResponseSkills(options: OsmatProductRouteOptions, wsResolution: WorkspaceSkillResolution | null) {
  return wsResolution ? wsResolution.registry.list() : options.productStore.listSkills({ skipSync: true });
}

export async function handleProductSkillsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();
  const { productStore } = options;

  if (method === 'GET' && pathname === '/v1/skills') {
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
    let skills;
    if (resolvedWs) {
      skills = (await resolveWorkspaceSkillsAsync(productStore, resolvedWs)).skills;
    } else {
      await productStore.syncDiskSkillsIfStaleAsync();
      skills = productStore.listSkills({ skipSync: true });
    }
    sendJson(res, 200, { ok: true, skills });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/skills') {
    const body = await readJsonBody(req);
    const ctx = await resolveSkillWriteContext(body, reqUrl, options);
    if (!ctx.ok) {
      sendJson(res, ctx.status, { ok: false, error: ctx.error, message: ctx.message });
      return true;
    }
    if (typeof body.name !== 'string' || !body.name.trim() || typeof body.content !== 'string' || !body.content.trim()) {
      sendJson(res, 400, { ok: false, error: 'invalid_skill', message: 'Non-empty skill name and content are required.' });
      return true;
    }
    const createInput = {
      id: typeof body.id === 'string' ? body.id : undefined,
      name: body.name,
      category: typeof body.category === 'string' ? (body.category as SkillCategory) : 'custom',
      summary: typeof body.summary === 'string' ? body.summary : body.name,
      content: body.content,
      autoLoad: typeof body.autoLoad === 'boolean' ? body.autoLoad : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      requiresTools: Array.isArray(body.requiresTools) ? body.requiresTools.map((t) => String(t)) : undefined,
    };
    const created = ctx.wsResolution
      ? ctx.wsResolution.registry.create(createInput)
      : productStore.createSkill(createInput);
    const status = created.ok ? 200 : resolveMutationErrorStatus(created.error, ctx.wsResolution, createInput.id);
    sendJson(res, status, { ...created, skills: listResponseSkills(options, ctx.wsResolution) });
    return true;
  }

  const skillItemMatch = /^\/v1\/skills\/([^/]+)$/.exec(pathname);
  if (!skillItemMatch) return false;

  const skillId = decodeURIComponent(skillItemMatch[1]!);

  if (method === 'PATCH') {
    const body = await readJsonBody(req);
    const ctx = await resolveSkillWriteContext(body, reqUrl, options);
    if (!ctx.ok) {
      sendJson(res, ctx.status, { ok: false, error: ctx.error, message: ctx.message });
      return true;
    }
    if (body.content !== undefined && (typeof body.content !== 'string' || !body.content.trim())) {
      sendJson(res, 400, { ok: false, error: 'invalid_skill', message: 'Skill content must be non-empty.' });
      return true;
    }
    const onlyToggle =
      typeof body.enabled === 'boolean' &&
      body.name === undefined && body.summary === undefined && body.content === undefined &&
      body.category === undefined && body.autoLoad === undefined && body.requiresTools === undefined;
    const patchInput = {
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
      ...(typeof body.content === 'string' ? { content: body.content } : {}),
      ...(typeof body.category === 'string' ? { category: body.category as SkillCategory } : {}),
      ...(typeof body.autoLoad === 'boolean' ? { autoLoad: body.autoLoad } : {}),
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(Array.isArray(body.requiresTools) ? { requiresTools: body.requiresTools.map((t) => String(t)) } : {}),
    };
    const updated = onlyToggle
      ? (ctx.wsResolution ? ctx.wsResolution.registry.toggle(skillId, Boolean(body.enabled)) : productStore.toggleSkill(skillId, Boolean(body.enabled)))
      : (ctx.wsResolution ? ctx.wsResolution.registry.patch(skillId, patchInput) : productStore.patchSkill(skillId, patchInput));
    const status = updated.ok ? 200 : resolveMutationErrorStatus(updated.error, ctx.wsResolution, skillId);
    sendJson(res, status, { ...updated, skills: listResponseSkills(options, ctx.wsResolution) });
    return true;
  }

  if (method === 'DELETE') {
    const body = await readJsonBody(req);
    const ctx = await resolveSkillWriteContext(body, reqUrl, options);
    if (!ctx.ok) {
      sendJson(res, ctx.status, { ok: false, error: ctx.error, message: ctx.message });
      return true;
    }
    const deleted = ctx.wsResolution
      ? ctx.wsResolution.registry.delete(skillId)
      : productStore.deleteSkill(skillId);
    const status = deleted.ok ? 200 : resolveMutationErrorStatus(deleted.error, ctx.wsResolution, skillId);
    sendJson(res, status, {
      ...deleted,
      ...(deleted.ok ? { deleted: true, id: skillId } : {}),
      skills: listResponseSkills(options, ctx.wsResolution),
    });
    return true;
  }

  return false;
}

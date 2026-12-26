/**
 * Osmat Local MCP Management HTTP Routes (`routes-local-mcp.ts`):
 * - `GET  /v1/mcp/local/status`    Live status & tool counts for global + workspace MCP servers
 * - `POST /v1/mcp/local/reconnect` Evict pooled session/process and re-probe a single MCP server
 * - `POST /v1/mcp/local/trust`     Approve or revoke trust for the active workspace `.Osmat/mcp.json`
 * - `GET  /v1/mcp/local/config`    Read raw global or workspace `mcp.json`
 * - `PUT  /v1/mcp/local/config`    Validate JSON + `mcpServers` schema, save atomically, and reload status
 * - `GET  /v1/mcp/local/discover`  Read-only discovery of external local MCP configs (secrets masked)
 * - `POST /v1/mcp/local/import`    Selective allowlisted import into global or workspace `mcp.json`
 *
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  discoverLocalMcpConfigs,
  importDiscoveredLocalMcpServers,
  type LocalMcpConflictAction,
  type LocalMcpImportSelection,
} from './local-mcp-discovery.js';
import {
  probeLocalMcpServersStatus,
  readLocalMcpConfigFile,
  reconnectLocalMcpServer,
  saveLocalMcpConfigAndReload,
  trustWorkspaceLocalMcpConfig,
  type LocalMcpScope,
} from './local-mcp-management.js';
import { invalidatePreviewPromptCache } from './prompt-preview.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';

function parseScope(raw: unknown): LocalMcpScope | null {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'global' || val === 'home') return 'global';
  if (val === 'workspace' || val === 'project') return 'workspace';
  return null;
}

function resolveRequestedWorkspace(
  rawWorkspacePath: string | null | undefined,
  options: OsmatProductRouteOptions,
): { ok: true; workspaceRoot: string } | { ok: false } {
  const trimmed = rawWorkspacePath?.trim() ?? '';
  if (!trimmed) return { ok: true, workspaceRoot: options.workspace.rootDir };
  const resolved = resolveStrictRegisteredWorkspace(trimmed, options);
  if (!resolved) return { ok: false };
  return { ok: true, workspaceRoot: resolved };
}

function resolveOsmatHomeDir(options: OsmatProductRouteOptions): string | null | undefined {
  return options.productStore.osmatHome?.rootDir ?? options.productStore.dataDir;
}

function invalidateLocalMcpPromptCaches(options: OsmatProductRouteOptions): void {
  options.productStore.promptCache.invalidateAll();
  invalidatePreviewPromptCache(options.productStore.promptCache);
}

export async function handleLocalMcpRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  if (!pathname.startsWith('/v1/mcp/local/')) return false;
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'GET' && pathname === '/v1/mcp/local/status') {
    const ws = resolveRequestedWorkspace(reqUrl.searchParams.get('workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
      return true;
    }
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    try {
      const snapshot = await probeLocalMcpServersStatus({
        osmatHomeDir: resolveOsmatHomeDir(options),
        workspaceRoot: ws.workspaceRoot,
        fetchImpl: options.fetchImpl,
        signal: controller.signal,
      });
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, { ok: true, ...snapshot });
      }
    } finally {
      res.off('close', onClose);
    }
    return true;
  }

  if (method === 'POST' && pathname === '/v1/mcp/local/reconnect') {
    const body = await readJsonBody(req);
    const serverName = typeof body.server === 'string' ? body.server.trim() : '';
    const ws = resolveRequestedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : null, options);
    if (!ws.ok) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
      return true;
    }
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    try {
      const result = await reconnectLocalMcpServer(serverName, {
        osmatHomeDir: resolveOsmatHomeDir(options),
        workspaceRoot: ws.workspaceRoot,
        fetchImpl: options.fetchImpl,
        signal: controller.signal,
      });
      if (result.ok) {
        invalidateLocalMcpPromptCaches(options);
      }
      if (!res.writableEnded && !res.destroyed) {
        if (!result.ok) {
          sendJson(res, result.status, { ok: false, error: result.error, message: result.message });
        } else {
          sendJson(res, 200, { ok: true, server: result.server });
        }
      }
    } finally {
      res.off('close', onClose);
    }
    return true;
  }

  if (method === 'POST' && pathname === '/v1/mcp/local/trust') {
    const body = await readJsonBody(req);
    const approved = body.approved !== false;
    const ws = resolveRequestedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : null, options);
    if (!ws.ok) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
      return true;
    }
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    try {
      const result = await trustWorkspaceLocalMcpConfig(approved, {
        osmatHomeDir: resolveOsmatHomeDir(options),
        workspaceRoot: ws.workspaceRoot,
        fetchImpl: options.fetchImpl,
        signal: controller.signal,
      });
      if (result.ok) {
        invalidateLocalMcpPromptCaches(options);
      }
      if (!res.writableEnded && !res.destroyed) {
        if (!result.ok) {
          sendJson(res, result.status, {
            ok: false,
            error: result.error,
            message: result.message,
            ...(result.messageZh ? { messageZh: result.messageZh } : {}),
            ...(result.path ? { path: result.path } : {}),
          });
        } else {
          sendJson(res, 200, result);
        }
      }
    } finally {
      res.off('close', onClose);
    }
    return true;
  }

  if (method === 'GET' && pathname === '/v1/mcp/local/config') {
    const scope = parseScope(reqUrl.searchParams.get('scope') ?? 'global');
    if (!scope) {
      sendJson(res, 400, { ok: false, error: 'invalid_scope', message: 'Scope must be "global" or "workspace".' });
      return true;
    }
    const ws = resolveRequestedWorkspace(reqUrl.searchParams.get('workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
      return true;
    }
    const result = readLocalMcpConfigFile(scope, {
      osmatHomeDir: resolveOsmatHomeDir(options),
      workspaceRoot: ws.workspaceRoot,
    });
    if ('ok' in result && result.ok === false) {
      sendJson(res, result.status ?? 400, result);
      return true;
    }
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/mcp/local/config') {
    const body = await readJsonBody(req);
    const scope = parseScope(body.scope);
    if (!scope) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_scope',
        message: 'Scope must be "global" or "workspace".',
        messageZh: '作用域必须为 "global" 或 "workspace"。',
      });
      return true;
    }
    if (typeof body.content !== 'string') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_content',
        message: 'Config "content" must be a JSON string.',
        messageZh: '配置内容 "content" 必须是 JSON 字符串。',
      });
      return true;
    }
    const ws = resolveRequestedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : null, options);
    if (!ws.ok) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
      return true;
    }
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    try {
      const result = await saveLocalMcpConfigAndReload(scope, body.content, {
        osmatHomeDir: resolveOsmatHomeDir(options),
        workspaceRoot: ws.workspaceRoot,
        fetchImpl: options.fetchImpl,
        signal: controller.signal,
      });
      if (result.ok) {
        invalidateLocalMcpPromptCaches(options);
      }
      if (!res.writableEnded && !res.destroyed) {
        if (!result.ok) {
          sendJson(res, result.status, {
            ok: false,
            error: result.code,
            message: result.message,
            messageZh: result.messageZh,
            ...('path' in result && result.path ? { path: result.path } : {}),
            ...('line' in result && result.line ? { line: result.line } : {}),
            ...('column' in result && result.column ? { column: result.column } : {}),
          });
        } else {
          sendJson(res, 200, result);
        }
      }
    } finally {
      res.off('close', onClose);
    }
    return true;
  }

  if (method === 'GET' && pathname === '/v1/mcp/local/discover') {
    const ws = resolveRequestedWorkspace(reqUrl.searchParams.get('workspacePath'), options);
    if (!ws.ok) {
      sendJson(res, 403, {
        ok: false,
        error: 'workspace_not_registered',
        message: 'Workspace path is not registered.',
        messageZh: '工作区路径未注册。',
      });
      return true;
    }
    const discovered = discoverLocalMcpConfigs({
      osmatHomeDir: resolveOsmatHomeDir(options),
      workspaceRoot: ws.workspaceRoot,
    });
    sendJson(res, 200, { ok: true, ...discovered });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/mcp/local/import') {
    const body = await readJsonBody(req);
    const scope = parseScope(body.scope);
    if (!scope) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_scope',
        message: 'Scope must be "global" or "workspace".',
        messageZh: '作用域必须为 "global" 或 "workspace"。',
      });
      return true;
    }
    const ws = resolveRequestedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : null, options);
    if (!ws.ok) {
      sendJson(res, 403, {
        ok: false,
        error: 'workspace_not_registered',
        message: 'Workspace path is not registered.',
        messageZh: '工作区路径未注册。',
      });
      return true;
    }
    if (!Array.isArray(body.selections)) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_selections',
        message: 'Field "selections" must be a non-empty array.',
        messageZh: '字段 "selections" 必须为非空数组。',
      });
      return true;
    }
    const selections: LocalMcpImportSelection[] = body.selections.map((item) => {
      const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      const conflictAction: LocalMcpConflictAction | undefined =
        rec.conflictAction === 'overwrite' || rec.conflictAction === 'skip' ? rec.conflictAction : undefined;
      return {
        sourceId: typeof rec.sourceId === 'string' ? rec.sourceId : '',
        serverName: typeof rec.serverName === 'string' ? rec.serverName : '',
        ...(conflictAction ? { conflictAction } : {}),
      };
    });
    const defaultConflictAction: LocalMcpConflictAction | undefined =
      body.defaultConflictAction === 'overwrite' || body.defaultConflictAction === 'skip'
        ? body.defaultConflictAction
        : undefined;

    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    try {
      const result = await importDiscoveredLocalMcpServers(
        { scope, selections, defaultConflictAction },
        {
          osmatHomeDir: resolveOsmatHomeDir(options),
          workspaceRoot: ws.workspaceRoot,
          fetchImpl: options.fetchImpl,
          signal: controller.signal,
        },
      );
      if (result.ok) {
        invalidateLocalMcpPromptCaches(options);
      }
      if (!res.writableEnded && !res.destroyed) {
        if (!result.ok) {
          sendJson(res, result.status, {
            ok: false,
            error: result.code,
            message: result.message,
            messageZh: result.messageZh,
          });
        } else {
          sendJson(res, 200, result);
        }
      }
    } finally {
      res.off('close', onClose);
    }
    return true;
  }

  return false;
}

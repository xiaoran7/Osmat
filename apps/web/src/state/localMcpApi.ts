/**
 * Osmat Local MCP Management Frontend API & Client-Side Schema Validator (`localMcpApi.ts`).
 * - Talks to `/v1/mcp/local/{status,reconnect,config}` via `fetchProductJson` + `resolveHubApiUrl`
 * - Provides instant localized client-side JSON & `mcpServers` schema validation
 *
 * Author: Tanner
 */
import {
  validateLocalMcpJsonText,
  type LocalMcpConfigError,
  type LocalMcpConfigReadResult,
  type LocalMcpConfigSource,
  type LocalMcpScope,
  type LocalMcpServerStatus,
  type LocalMcpStatusSnapshot,
  type LocalMcpToolSummary,
} from '@osmat/protocol';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from './productApiClient';

export type {
  LocalMcpConfigError,
  LocalMcpConfigReadResult,
  LocalMcpConfigSource,
  LocalMcpScope,
  LocalMcpServerStatus,
  LocalMcpStatusSnapshot,
  LocalMcpToolSummary,
};

export interface LocalMcpStatusResponse extends LocalMcpStatusSnapshot {
  ok: boolean;
  error?: string;
}

export interface LocalMcpConfigResponse extends LocalMcpConfigReadResult {
  ok: boolean;
}

export interface LocalMcpSaveResponse {
  ok: boolean;
  scope?: LocalMcpScope;
  path?: string;
  saved?: boolean;
  content?: string;
  servers?: LocalMcpServerStatus[];
  configPaths?: { global: string; workspace: string | null };
  configErrors?: LocalMcpConfigError[];
  checkedAt?: string;
  error?: string;
  message?: string;
  messageZh?: string;
  line?: number;
  column?: number;
}

export interface LocalMcpReconnectResponse {
  ok: boolean;
  server?: LocalMcpServerStatus;
  error?: string;
  message?: string;
}

export interface LocalMcpTrustResponse {
  ok: boolean;
  approved?: boolean;
  sha256?: string | null;
  servers?: LocalMcpServerStatus[];
  configPaths?: { global: string; workspace: string | null };
  configErrors?: LocalMcpConfigError[];
  checkedAt?: string;
  error?: string;
  message?: string;
}

export interface LocalMcpClientValidationResult {
  ok: boolean;
  code?: string;
  message?: string;
  line?: number;
  column?: number;
  serverCount?: number;
}

export function validateLocalMcpJsonClient(rawText: string, isEn: boolean): LocalMcpClientValidationResult {
  const result = validateLocalMcpJsonText(rawText);
  if (result.ok) {
    return { ok: true, serverCount: result.serverCount };
  }
  return {
    ok: false,
    code: result.code,
    message: isEn ? result.message : result.messageZh,
    ...(result.line !== undefined ? { line: result.line } : {}),
    ...(result.column !== undefined ? { column: result.column } : {}),
  };
}

function buildQuery(params: Record<string, string | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v?.trim()) sp.set(k, v.trim());
  }
  const q = sp.toString();
  return q ? `?${q}` : '';
}

export async function fetchLocalMcpStatus(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<LocalMcpStatusResponse> {
  const url = resolveHubApiUrl(`/v1/mcp/local/status${buildQuery({ workspacePath })}`);
  const res = await fetchProductJson(url, { method: 'GET', signal }, 18_000);
  if (res.ok && res.data?.ok === true) {
    return {
      ok: true,
      servers: Array.isArray(res.data.servers) ? (res.data.servers as LocalMcpServerStatus[]) : [],
      configPaths: (res.data.configPaths as { global: string; workspace: string | null }) ?? { global: '~/.Osmat/mcp.json', workspace: null },
      configErrors: Array.isArray(res.data.configErrors) ? (res.data.configErrors as LocalMcpConfigError[]) : [],
      checkedAt: typeof res.data.checkedAt === 'string' ? res.data.checkedAt : new Date().toISOString(),
    };
  }
  return {
    ok: false,
    servers: [],
    configPaths: { global: '~/.Osmat/mcp.json', workspace: null },
    configErrors: [],
    checkedAt: new Date().toISOString(),
    error: typeof res.data?.message === 'string' ? res.data.message : (typeof res.data?.error === 'string' ? res.data.error : 'request_failed'),
  };
}

export async function reconnectLocalMcpServerApi(
  server: string,
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<LocalMcpReconnectResponse> {
  const url = resolveHubApiUrl('/v1/mcp/local/reconnect');
  const res = await fetchProductJson(
    url,
    { ...jsonPost('POST', { server, ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}) }), signal },
    18_000,
  );
  if (res.ok && res.data?.ok === true && res.data.server) {
    return { ok: true, server: res.data.server as LocalMcpServerStatus };
  }
  return {
    ok: false,
    error: typeof res.data?.error === 'string' ? res.data.error : 'reconnect_failed',
    message: typeof res.data?.message === 'string' ? res.data.message : 'Failed to reconnect MCP server.',
  };
}

export async function trustLocalMcpWorkspaceApi(
  workspacePath?: string,
  approved = true,
  signal?: AbortSignal,
): Promise<LocalMcpTrustResponse> {
  const url = resolveHubApiUrl('/v1/mcp/local/trust');
  const res = await fetchProductJson(
    url,
    {
      ...jsonPost('POST', {
        approved,
        ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}),
      }),
      signal,
    },
    18_000,
  );
  if (res.ok && res.data?.ok === true) {
    return {
      ok: true,
      approved: Boolean(res.data.approved),
      sha256: typeof res.data.sha256 === 'string' ? res.data.sha256 : null,
      servers: Array.isArray(res.data.servers) ? (res.data.servers as LocalMcpServerStatus[]) : [],
      configPaths: res.data.configPaths as { global: string; workspace: string | null } | undefined,
      configErrors: Array.isArray(res.data.configErrors) ? (res.data.configErrors as LocalMcpConfigError[]) : [],
      checkedAt: typeof res.data.checkedAt === 'string' ? res.data.checkedAt : undefined,
    };
  }
  return {
    ok: false,
    error: typeof res.data?.error === 'string' ? res.data.error : 'trust_failed',
    message: typeof res.data?.message === 'string' ? res.data.message : 'Failed to update workspace MCP trust.',
  };
}

export async function fetchLocalMcpConfig(
  scope: LocalMcpScope,
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<LocalMcpConfigResponse> {
  const url = resolveHubApiUrl(`/v1/mcp/local/config${buildQuery({ scope, workspacePath })}`);
  const res = await fetchProductJson(url, { method: 'GET', signal }, 6_000);
  if (res.ok && res.data?.ok === true) {
    return {
      ok: true,
      scope,
      path: typeof res.data.path === 'string' ? res.data.path : '',
      exists: Boolean(res.data.exists),
      content: typeof res.data.content === 'string' ? res.data.content : '{\n  "mcpServers": {}\n}\n',
      valid: res.data.valid !== false,
      error: typeof res.data.error === 'string' ? res.data.error : undefined,
      errorZh: typeof res.data.errorZh === 'string' ? res.data.errorZh : undefined,
      line: typeof res.data.line === 'number' ? res.data.line : undefined,
      column: typeof res.data.column === 'number' ? res.data.column : undefined,
    };
  }
  return {
    ok: false,
    scope,
    path: '',
    exists: false,
    content: '{\n  "mcpServers": {}\n}\n',
    valid: false,
    error: typeof res.data?.message === 'string' ? res.data.message : 'Failed to load mcp.json.',
  };
}

export async function saveLocalMcpConfig(
  scope: LocalMcpScope,
  content: string,
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<LocalMcpSaveResponse> {
  const url = resolveHubApiUrl('/v1/mcp/local/config');
  const res = await fetchProductJson(
    url,
    {
      ...jsonPost('PUT', {
        scope,
        content,
        ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}),
      }),
      signal,
    },
    18_000,
  );
  if (res.ok && res.data?.ok === true) {
    return {
      ok: true,
      scope,
      path: typeof res.data.path === 'string' ? res.data.path : undefined,
      saved: true,
      content: typeof res.data.content === 'string' ? res.data.content : content,
      servers: Array.isArray(res.data.servers) ? (res.data.servers as LocalMcpServerStatus[]) : [],
      configPaths: res.data.configPaths as { global: string; workspace: string | null } | undefined,
      configErrors: Array.isArray(res.data.configErrors) ? (res.data.configErrors as LocalMcpConfigError[]) : [],
      checkedAt: typeof res.data.checkedAt === 'string' ? res.data.checkedAt : undefined,
    };
  }
  return {
    ok: false,
    error: typeof res.data?.error === 'string' ? res.data.error : 'save_failed',
    message: typeof res.data?.message === 'string' ? res.data.message : 'Failed to save mcp.json.',
    messageZh: typeof res.data?.messageZh === 'string' ? res.data.messageZh : undefined,
    line: typeof res.data?.line === 'number' ? res.data.line : undefined,
    column: typeof res.data?.column === 'number' ? res.data.column : undefined,
  };
}

export type LocalMcpConflictAction = 'skip' | 'overwrite';

export interface LocalMcpDiscoveredSourceSummary {
  sourceId: string;
  sourceLabel: string;
  found: boolean;
  serverCount: number;
  skippedMalformed?: boolean;
}

export interface LocalMcpDiscoveredCandidate {
  sourceId: string;
  sourceLabel: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  disabled: boolean;
  conflict: {
    global: boolean;
    workspace: boolean;
  };
}

export interface LocalMcpDiscoverResponse {
  ok: boolean;
  sources: LocalMcpDiscoveredSourceSummary[];
  candidates: LocalMcpDiscoveredCandidate[];
  checkedAt: string;
  error?: string;
  message?: string;
  messageZh?: string;
}

export interface LocalMcpImportSelection {
  sourceId: string;
  serverName: string;
  conflictAction?: LocalMcpConflictAction;
}

export interface LocalMcpImportResponse {
  ok: boolean;
  scope?: LocalMcpScope;
  path?: string;
  saved?: boolean;
  imported?: string[];
  overwritten?: string[];
  skipped?: string[];
  content?: string;
  servers?: LocalMcpServerStatus[];
  configPaths?: { global: string; workspace: string | null };
  configErrors?: LocalMcpConfigError[];
  checkedAt?: string;
  error?: string;
  message?: string;
  messageZh?: string;
}

export async function discoverLocalMcpConfigs(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<LocalMcpDiscoverResponse> {
  const url = resolveHubApiUrl(`/v1/mcp/local/discover${buildQuery({ workspacePath })}`);
  const res = await fetchProductJson(url, { method: 'GET', signal }, 10_000);
  if (res.ok && res.data?.ok === true) {
    return {
      ok: true,
      sources: Array.isArray(res.data.sources) ? (res.data.sources as LocalMcpDiscoveredSourceSummary[]) : [],
      candidates: Array.isArray(res.data.candidates) ? (res.data.candidates as LocalMcpDiscoveredCandidate[]) : [],
      checkedAt: typeof res.data.checkedAt === 'string' ? res.data.checkedAt : new Date().toISOString(),
    };
  }
  return {
    ok: false,
    sources: [],
    candidates: [],
    checkedAt: new Date().toISOString(),
    error: typeof res.data?.error === 'string' ? res.data.error : 'discover_failed',
    message: typeof res.data?.message === 'string' ? res.data.message : 'Failed to scan local MCP configs.',
    messageZh: typeof res.data?.messageZh === 'string' ? res.data.messageZh : undefined,
  };
}

export async function importLocalMcpServers(
  params: {
    scope: LocalMcpScope;
    selections: LocalMcpImportSelection[];
    workspacePath?: string;
  },
  signal?: AbortSignal,
): Promise<LocalMcpImportResponse> {
  const url = resolveHubApiUrl('/v1/mcp/local/import');
  const res = await fetchProductJson(
    url,
    {
      ...jsonPost('POST', {
        scope: params.scope,
        selections: params.selections,
        ...(params.workspacePath?.trim() ? { workspacePath: params.workspacePath.trim() } : {}),
      }),
      signal,
    },
    18_000,
  );
  if (res.ok && res.data?.ok === true) {
    return {
      ok: true,
      scope: params.scope,
      path: typeof res.data.path === 'string' ? res.data.path : undefined,
      saved: Boolean(res.data.saved),
      imported: Array.isArray(res.data.imported) ? (res.data.imported as string[]) : [],
      overwritten: Array.isArray(res.data.overwritten) ? (res.data.overwritten as string[]) : [],
      skipped: Array.isArray(res.data.skipped) ? (res.data.skipped as string[]) : [],
      content: typeof res.data.content === 'string' ? res.data.content : undefined,
      servers: Array.isArray(res.data.servers) ? (res.data.servers as LocalMcpServerStatus[]) : [],
      configPaths: res.data.configPaths as { global: string; workspace: string | null } | undefined,
      configErrors: Array.isArray(res.data.configErrors) ? (res.data.configErrors as LocalMcpConfigError[]) : [],
      checkedAt: typeof res.data.checkedAt === 'string' ? res.data.checkedAt : undefined,
    };
  }
  return {
    ok: false,
    error: typeof res.data?.error === 'string' ? res.data.error : 'import_failed',
    message: typeof res.data?.message === 'string' ? res.data.message : 'Failed to import MCP servers.',
    messageZh: typeof res.data?.messageZh === 'string' ? res.data.messageZh : undefined,
  };
}

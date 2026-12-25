/**
 * Osmat Local MCP Management Frontend API & Client-Side Schema Validator (`localMcpApi.ts`).
 * - Talks to `/v1/mcp/local/{status,reconnect,config}` via `fetchProductJson` + `resolveHubApiUrl`
 * - Provides instant localized client-side JSON & `mcpServers` schema validation
 *
 * Author: Tanner
 */
import { fetchProductJson, jsonPost, resolveHubApiUrl } from './productApiClient';

export type LocalMcpScope = 'global' | 'workspace';

export interface LocalMcpToolSummary {
  name: string;
  description: string;
}

export interface LocalMcpServerStatus {
  name: string;
  scope: LocalMcpScope;
  source: 'env' | 'home' | 'project';
  transport: 'stdio' | 'http';
  status: 'connected' | 'failed' | 'disabled' | 'unapproved';
  toolCount: number;
  tools: LocalMcpToolSummary[];
  error: string | null;
  checkedAt: string;
}

export interface LocalMcpConfigError {
  scope: LocalMcpScope;
  path: string;
  message: string;
  messageZh: string;
}

export interface LocalMcpStatusResponse {
  ok: boolean;
  servers: LocalMcpServerStatus[];
  configPaths: {
    global: string;
    workspace: string | null;
  };
  configErrors: LocalMcpConfigError[];
  checkedAt: string;
  error?: string;
}

export interface LocalMcpConfigResponse {
  ok: boolean;
  scope: LocalMcpScope;
  path: string;
  exists: boolean;
  content: string;
  valid: boolean;
  error?: string;
  errorZh?: string;
  line?: number;
  column?: number;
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

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function extractLineColumn(rawText: string, errMessage: string): { line?: number; column?: number } {
  const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(errMessage);
  if (lineColMatch) {
    return { line: Number(lineColMatch[1]), column: Number(lineColMatch[2]) };
  }
  const posMatch = /position\s+(\d+)/i.exec(errMessage);
  if (posMatch) {
    const pos = Math.max(0, Math.min(rawText.length, Number(posMatch[1])));
    const prefix = rawText.slice(0, pos);
    const lines = prefix.split('\n');
    return { line: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 };
  }
  return {};
}

export function validateLocalMcpJsonClient(rawText: string, isEn: boolean): LocalMcpClientValidationResult {
  const cleaned = rawText.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) {
    return {
      ok: false,
      code: 'empty_json',
      message: isEn
        ? 'Config cannot be empty. Expected an object with "mcpServers".'
        : '配置不能为空，请输入包含 "mcpServers" 的 JSON 对象。',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const loc = extractLineColumn(cleaned, rawMsg);
    const locText = loc.line
      ? (isEn ? ` (line ${loc.line}, col ${loc.column ?? 1})` : `（第 ${loc.line} 行，第 ${loc.column ?? 1} 列）`)
      : '';
    return {
      ok: false,
      code: 'invalid_json',
      ...loc,
      message: isEn ? `Invalid JSON syntax${locText}: ${rawMsg}` : `JSON 语法错误${locText}：${rawMsg}`,
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      code: 'invalid_root',
      message: isEn
        ? 'Root value must be a JSON object with a "mcpServers" map.'
        : '根节点必须是包含 "mcpServers" 对象的 JSON 对象。',
    };
  }

  if (!Object.prototype.hasOwnProperty.call(parsed, 'mcpServers') || !isPlainRecord(parsed.mcpServers)) {
    return {
      ok: false,
      code: 'invalid_mcp_servers',
      message: isEn
        ? 'Top-level "mcpServers" property is required and must be a JSON object.'
        : '顶层必须包含 "mcpServers" 字段且其值必须为 JSON 对象。',
    };
  }

  const entries = Object.entries(parsed.mcpServers);
  for (const [rawName, val] of entries) {
    const name = rawName.trim();
    if (!name) {
      return {
        ok: false,
        code: 'empty_server_name',
        message: isEn
          ? 'Server names under "mcpServers" must be non-empty strings.'
          : '"mcpServers" 中的服务名称不能为空。',
      };
    }
    const basePath = `mcpServers.${name}`;
    if (!isPlainRecord(val)) {
      return {
        ok: false,
        code: 'invalid_server_entry',
        message: isEn ? `Server "${name}" must be a JSON object.` : `服务 "${name}" 的配置必须是 JSON 对象。`,
      };
    }
    if (val.disabled !== undefined && typeof val.disabled !== 'boolean') {
      return {
        ok: false,
        code: 'invalid_disabled',
        message: isEn ? `"${basePath}.disabled" must be a boolean.` : `"${basePath}.disabled" 必须是布尔值。`,
      };
    }
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return {
        ok: false,
        code: 'invalid_enabled',
        message: isEn ? `"${basePath}.enabled" must be a boolean.` : `"${basePath}.enabled" 必须是布尔值。`,
      };
    }
    if (val.timeoutMs !== undefined && (typeof val.timeoutMs !== 'number' || !Number.isFinite(val.timeoutMs) || val.timeoutMs <= 0)) {
      return {
        ok: false,
        code: 'invalid_timeout',
        message: isEn ? `"${basePath}.timeoutMs" must be a positive number.` : `"${basePath}.timeoutMs" 必须是正数。`,
      };
    }

    const hasCommand = val.command !== undefined;
    const hasUrl = val.url !== undefined;
    if (hasCommand && (typeof val.command !== 'string' || !val.command.trim())) {
      return {
        ok: false,
        code: 'invalid_command',
        message: isEn ? `"${basePath}.command" must be a non-empty string.` : `"${basePath}.command" 必须是非空字符串。`,
      };
    }
    if (hasUrl) {
      if (typeof val.url !== 'string' || !/^https?:\/\//i.test(val.url.trim())) {
        return {
          ok: false,
          code: 'invalid_url',
          message: isEn
            ? `"${basePath}.url" must be a valid http:// or https:// URL.`
            : `"${basePath}.url" 必须是有效的 http:// 或 https:// 地址。`,
        };
      }
      try {
        new URL(val.url.trim());
      } catch {
        return {
          ok: false,
          code: 'invalid_url',
          message: isEn ? `"${basePath}.url" is not a valid URL.` : `"${basePath}.url" 不是合法的 URL。`,
        };
      }
    }
    if (hasCommand && hasUrl) {
      return {
        ok: false,
        code: 'ambiguous_transport',
        message: isEn
          ? `Server "${name}" cannot specify both "command" and "url".`
          : `服务 "${name}" 不能同时配置 "command" 和 "url"。`,
      };
    }
    // A workspace may switch off a global server by name alone.
    if (!hasCommand && !hasUrl && val.disabled !== true && val.enabled !== false) {
      return {
        ok: false,
        code: 'missing_transport',
        message: isEn
          ? `Server "${name}" must specify either "command" (stdio) or "url" (HTTP).`
          : `服务 "${name}" 必须配置 "command"（stdio）或 "url"（HTTP）之一。`,
      };
    }
    if (val.args !== undefined && (!Array.isArray(val.args) || !val.args.every((item) => typeof item === 'string'))) {
      return {
        ok: false,
        code: 'invalid_args',
        message: isEn ? `"${basePath}.args" must be an array of strings.` : `"${basePath}.args" 必须是字符串数组。`,
      };
    }
    if (val.cwd !== undefined && typeof val.cwd !== 'string') {
      return {
        ok: false,
        code: 'invalid_cwd',
        message: isEn ? `"${basePath}.cwd" must be a string.` : `"${basePath}.cwd" 必须是字符串。`,
      };
    }
    if (val.env !== undefined && (!isPlainRecord(val.env) || !Object.values(val.env).every((v) => typeof v === 'string'))) {
      return {
        ok: false,
        code: 'invalid_env',
        message: isEn
          ? `"${basePath}.env" must be an object with string values.`
          : `"${basePath}.env" 必须是值为字符串的键值对对象。`,
      };
    }
    if (val.headers !== undefined && (!isPlainRecord(val.headers) || !Object.values(val.headers).every((v) => typeof v === 'string'))) {
      return {
        ok: false,
        code: 'invalid_headers',
        message: isEn
          ? `"${basePath}.headers" must be an object with string values.`
          : `"${basePath}.headers" 必须是值为字符串的请求头对象。`,
      };
    }
  }

  return { ok: true, serverCount: entries.length };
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

/**
 * Osmat Local MCP Management (`local-mcp-management.ts`):
 * - Schema & syntax validation for global (`~/.Osmat/mcp.json`) and workspace (`.Osmat/mcp.json`) configs
 * - Atomic UTF-8 LF config persistence without corrupting existing files on invalid edits
 * - Live status probing (`tools/list`) with scope attribution and per-server Reconnect (pool eviction + re-probe)
 *
 * Author: Tanner
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  invokeLocalMcpServer,
  loadLocalMcpServers,
  type LocalMcpConfigSource,
  type LocalMcpServerConfig,
  type LocalMcpToolDescriptor,
} from './mcp-client.js';
import { evictMcpServerFromPool } from './mcp-pool.js';
import {
  approveProjectMcpConfig,
  isProjectMcpApproved,
  isSameCanonicalPath,
  resolveSafeWorkspaceMcpConfigPath,
  revokeProjectMcpConfig,
} from './mcp-trust.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';

export type LocalMcpScope = 'global' | 'workspace';

export interface LocalMcpManagementOptions {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  probeTimeoutMs?: number;
}

export interface LocalMcpValidationError {
  ok: false;
  code: string;
  path?: string;
  line?: number;
  column?: number;
  message: string;
  messageZh: string;
}

export interface LocalMcpValidationSuccess {
  ok: true;
  serverCount: number;
  normalizedJson: string;
}

export type LocalMcpValidationResult = LocalMcpValidationSuccess | LocalMcpValidationError;

export interface LocalMcpConfigReadResult {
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

export interface LocalMcpConfigError {
  scope: LocalMcpScope;
  path: string;
  message: string;
  messageZh: string;
}

export interface LocalMcpServerStatus {
  name: string;
  scope: LocalMcpScope;
  source: LocalMcpConfigSource;
  transport: 'stdio' | 'http';
  status: 'connected' | 'failed' | 'disabled' | 'unapproved';
  toolCount: number;
  tools: Array<{ name: string; description: string }>;
  error: string | null;
  checkedAt: string;
}

export interface LocalMcpStatusSnapshot {
  servers: LocalMcpServerStatus[];
  configPaths: {
    global: string;
    workspace: string | null;
  };
  configErrors: LocalMcpConfigError[];
  checkedAt: string;
}

const DEFAULT_MCP_TEMPLATE = '{\n  "mcpServers": {}\n}\n';
const MAX_PROBE_TIMEOUT_MS = 12_000;
const MAX_TOOLS_RETURNED = 60;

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

export function validateLocalMcpJsonText(rawText: string): LocalMcpValidationResult {
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      code: 'invalid_content',
      message: 'Config content must be a JSON string.',
      messageZh: '配置内容必须为 JSON 字符串。',
    };
  }
  const cleaned = rawText.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) {
    return {
      ok: false,
      code: 'empty_json',
      message: 'Config cannot be empty. Expected an object with "mcpServers".',
      messageZh: '配置不能为空，请输入包含 "mcpServers" 的 JSON 对象。',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const loc = extractLineColumn(cleaned, rawMsg);
    const locEn = loc.line ? ` (line ${loc.line}, column ${loc.column ?? 1})` : '';
    const locZh = loc.line ? `（第 ${loc.line} 行，第 ${loc.column ?? 1} 列）` : '';
    return {
      ok: false,
      code: 'invalid_json',
      ...loc,
      message: `Invalid JSON syntax${locEn}: ${rawMsg}`,
      messageZh: `JSON 语法错误${locZh}：${rawMsg}`,
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      code: 'invalid_root',
      message: 'Root value must be a JSON object with a "mcpServers" map.',
      messageZh: '根节点必须是包含 "mcpServers" 对象的 JSON 对象。',
    };
  }

  if (!Object.prototype.hasOwnProperty.call(parsed, 'mcpServers') || !isPlainRecord(parsed.mcpServers)) {
    return {
      ok: false,
      code: 'invalid_mcp_servers',
      path: 'mcpServers',
      message: 'Top-level "mcpServers" property is required and must be a JSON object.',
      messageZh: '顶层必须包含 "mcpServers" 字段且其值必须为 JSON 对象。',
    };
  }

  const entries = Object.entries(parsed.mcpServers);
  for (const [rawName, val] of entries) {
    const name = rawName.trim();
    if (!name) {
      return {
        ok: false,
        code: 'empty_server_name',
        path: 'mcpServers',
        message: 'Server names under "mcpServers" must be non-empty strings.',
        messageZh: '"mcpServers" 中的服务名称不能为空。',
      };
    }
    const basePath = `mcpServers.${name}`;
    if (!isPlainRecord(val)) {
      return {
        ok: false,
        code: 'invalid_server_entry',
        path: basePath,
        message: `Server "${name}" must be a JSON object.`,
        messageZh: `服务 "${name}" 的配置必须是 JSON 对象。`,
      };
    }

    if (val.disabled !== undefined && typeof val.disabled !== 'boolean') {
      return {
        ok: false,
        code: 'invalid_disabled',
        path: `${basePath}.disabled`,
        message: `"${basePath}.disabled" must be a boolean.`,
        messageZh: `"${basePath}.disabled" 必须是布尔值。`,
      };
    }
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return {
        ok: false,
        code: 'invalid_enabled',
        path: `${basePath}.enabled`,
        message: `"${basePath}.enabled" must be a boolean.`,
        messageZh: `"${basePath}.enabled" 必须是布尔值。`,
      };
    }
    if (val.timeoutMs !== undefined && (typeof val.timeoutMs !== 'number' || !Number.isFinite(val.timeoutMs) || val.timeoutMs <= 0)) {
      return {
        ok: false,
        code: 'invalid_timeout',
        path: `${basePath}.timeoutMs`,
        message: `"${basePath}.timeoutMs" must be a positive number.`,
        messageZh: `"${basePath}.timeoutMs" 必须是正数。`,
      };
    }

    const hasCommand = val.command !== undefined;
    const hasUrl = val.url !== undefined;
    if (hasCommand && (typeof val.command !== 'string' || !val.command.trim())) {
      return {
        ok: false,
        code: 'invalid_command',
        path: `${basePath}.command`,
        message: `"${basePath}.command" must be a non-empty string.`,
        messageZh: `"${basePath}.command" 必须是非空字符串。`,
      };
    }
    if (hasUrl) {
      if (typeof val.url !== 'string' || !/^https?:\/\//i.test(val.url.trim())) {
        return {
          ok: false,
          code: 'invalid_url',
          path: `${basePath}.url`,
          message: `"${basePath}.url" must be a valid http:// or https:// URL.`,
          messageZh: `"${basePath}.url" 必须是有效的 http:// 或 https:// 地址。`,
        };
      }
      try {
        new URL(val.url.trim());
      } catch {
        return {
          ok: false,
          code: 'invalid_url',
          path: `${basePath}.url`,
          message: `"${basePath}.url" is not a valid URL.`,
          messageZh: `"${basePath}.url" 不是合法的 URL。`,
        };
      }
    }

    if (hasCommand && hasUrl) {
      return {
        ok: false,
        code: 'ambiguous_transport',
        path: basePath,
        message: `Server "${name}" cannot specify both "command" and "url".`,
        messageZh: `服务 "${name}" 不能同时配置 "command" 和 "url"。`,
      };
    }
    // A workspace may switch off a global server by name alone.
    if (!hasCommand && !hasUrl && val.disabled !== true && val.enabled !== false) {
      return {
        ok: false,
        code: 'missing_transport',
        path: basePath,
        message: `Server "${name}" must specify either "command" (stdio) or "url" (HTTP).`,
        messageZh: `服务 "${name}" 必须配置 "command"（stdio）或 "url"（HTTP）之一。`,
      };
    }

    if (val.args !== undefined) {
      if (!Array.isArray(val.args) || !val.args.every((item) => typeof item === 'string')) {
        return {
          ok: false,
          code: 'invalid_args',
          path: `${basePath}.args`,
          message: `"${basePath}.args" must be an array of strings.`,
          messageZh: `"${basePath}.args" 必须是字符串数组。`,
        };
      }
    }
    if (val.cwd !== undefined && typeof val.cwd !== 'string') {
      return {
        ok: false,
        code: 'invalid_cwd',
        path: `${basePath}.cwd`,
        message: `"${basePath}.cwd" must be a string.`,
        messageZh: `"${basePath}.cwd" 必须是字符串。`,
      };
    }
    if (val.env !== undefined) {
      if (!isPlainRecord(val.env) || !Object.values(val.env).every((v) => typeof v === 'string')) {
        return {
          ok: false,
          code: 'invalid_env',
          path: `${basePath}.env`,
          message: `"${basePath}.env" must be an object with string values.`,
          messageZh: `"${basePath}.env" 必须是值为字符串的键值对对象。`,
        };
      }
    }
    if (val.headers !== undefined) {
      if (!isPlainRecord(val.headers) || !Object.values(val.headers).every((v) => typeof v === 'string')) {
        return {
          ok: false,
          code: 'invalid_headers',
          path: `${basePath}.headers`,
          message: `"${basePath}.headers" must be an object with string values.`,
          messageZh: `"${basePath}.headers" 必须是值为字符串的请求头对象。`,
        };
      }
    }
  }

  const normalizedLf = cleaned.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return {
    ok: true,
    serverCount: entries.length,
    normalizedJson: normalizedLf.endsWith('\n') ? normalizedLf : `${normalizedLf}\n`,
  };
}

export function resolveGlobalMcpConfigPath(osmatHomeDir?: string | null): string {
  const envPath = (process.env.OSMAT_MCP_CONFIG ?? '').trim();
  if (envPath) return resolve(envPath);
  const home = osmatHomeDir?.trim() || resolveDefaultOsmatHomeDir();
  return join(resolve(home), 'mcp.json');
}

export function resolveWorkspaceMcpConfigPath(workspaceRoot?: string | null): string | null {
  const safe = resolveSafeWorkspaceMcpConfigPath(workspaceRoot);
  return safe.ok ? safe.configPath : null;
}

export function readLocalMcpConfigFile(
  scope: LocalMcpScope,
  options: LocalMcpManagementOptions = {},
):
  | LocalMcpConfigReadResult
  | { ok: false; error: string; message: string; messageZh?: string; path?: string; status?: number } {
  let targetPath: string;
  if (scope === 'global') {
    targetPath = resolveGlobalMcpConfigPath(options.osmatHomeDir);
  } else {
    const safe = resolveSafeWorkspaceMcpConfigPath(options.workspaceRoot);
    if (!safe.ok) {
      return {
        ok: false,
        error: safe.error,
        message: safe.message,
        messageZh: safe.messageZh,
        ...(safe.path ? { path: safe.path } : {}),
        status: safe.error === 'workspace_symlink_escape' ? 403 : 400,
      };
    }
    targetPath = safe.configPath;
  }

  if (!existsSync(targetPath)) {
    return {
      scope,
      path: targetPath,
      exists: false,
      content: DEFAULT_MCP_TEMPLATE,
      valid: true,
    };
  }

  const raw = readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, '');
  const validation = validateLocalMcpJsonText(raw);
  return {
    scope,
    path: targetPath,
    exists: true,
    content: raw,
    valid: validation.ok,
    ...(!validation.ok
      ? {
          error: validation.message,
          errorZh: validation.messageZh,
          line: validation.line,
          column: validation.column,
        }
      : {}),
  };
}

interface InactiveConfigEntry {
  name: string;
  scope: LocalMcpScope;
  source: LocalMcpConfigSource;
  transport: 'stdio' | 'http';
}

interface ParsedConfigInventory {
  enabled: LocalMcpServerConfig[];
  unapproved: InactiveConfigEntry[];
  disabled: InactiveConfigEntry[];
  configPaths: { global: string; workspace: string | null };
  configErrors: LocalMcpConfigError[];
}

function collectConfigErrorsAndDisabled(options: LocalMcpManagementOptions): ParsedConfigInventory {
  const globalPath = resolveGlobalMcpConfigPath(options.osmatHomeDir);
  const trimmedWs = options.workspaceRoot?.trim();
  const safeWs = trimmedWs ? resolveSafeWorkspaceMcpConfigPath(trimmedWs) : null;
  const workspacePath = safeWs?.ok ? safeWs.configPath : null;
  const configErrors: LocalMcpConfigError[] = [];
  if (safeWs && !safeWs.ok && safeWs.error === 'workspace_symlink_escape') {
    configErrors.push({
      scope: 'workspace',
      path: safeWs.path ?? join(resolve(trimmedWs!), '.Osmat', 'mcp.json'),
      message: safeWs.message,
      messageZh: safeWs.messageZh,
    });
  }
  const disabledMap = new Map<string, InactiveConfigEntry>();
  const unapprovedMap = new Map<string, InactiveConfigEntry>();
  const hasDistinctWorkspaceFile = Boolean(
    workspacePath && !isSameCanonicalPath(workspacePath, globalPath) && existsSync(workspacePath),
  );
  const workspaceApproved = hasDistinctWorkspaceFile
    ? isProjectMcpApproved(options.workspaceRoot, options.osmatHomeDir)
    : true;

  const inspectFile = (scope: LocalMcpScope, filePath: string | null, source: LocalMcpConfigSource) => {
    if (!filePath || !existsSync(filePath)) return;
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      configErrors.push({
        scope,
        path: filePath,
        message: `Failed to read ${scope} mcp.json: ${msg}`,
        messageZh: `无法读取${scope === 'global' ? '全局' : '工作区'} mcp.json：${msg}`,
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      configErrors.push({
        scope,
        path: filePath,
        message: `Invalid JSON in ${scope} mcp.json: ${msg}`,
        messageZh: `${scope === 'global' ? '全局' : '工作区'} mcp.json 存在 JSON 语法错误：${msg}`,
      });
      return;
    }
    if (!isPlainRecord(parsed)) {
      configErrors.push({
        scope,
        path: filePath,
        message: `${scope} mcp.json root must be a JSON object.`,
        messageZh: `${scope === 'global' ? '全局' : '工作区'} mcp.json 根节点必须是 JSON 对象。`,
      });
      return;
    }
    const serverMap = isPlainRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
    for (const [rawName, val] of Object.entries(serverMap)) {
      const name = rawName.trim();
      if (!name || !isPlainRecord(val)) continue;
      const isHttp = typeof val.url === 'string' && /^https?:\/\//i.test(val.url.trim());
      const hasCommand = typeof val.command === 'string' && Boolean(val.command.trim());
      const transport: 'stdio' | 'http' = isHttp ? 'http' : 'stdio';
      if (val.disabled === true || val.enabled === false) {
        if (source !== 'project' || !disabledMap.has(name)) {
          disabledMap.set(name, { name, scope, source, transport });
        }
      } else if (source === 'project' && !workspaceApproved) {
        if ((hasCommand || isHttp) && !disabledMap.has(name)) {
          unapprovedMap.set(name, { name, scope, source, transport });
        }
      } else if (source !== 'project' || !disabledMap.has(name)) {
        disabledMap.delete(name);
      }
    }
  };

  const globalSource: LocalMcpConfigSource = (process.env.OSMAT_MCP_CONFIG ?? '').trim() ? 'env' : 'home';
  inspectFile('global', globalPath, globalSource);
  if (hasDistinctWorkspaceFile) {
    inspectFile('workspace', workspacePath, 'project');
  }

  const enabled = loadLocalMcpServers({
    osmatHomeDir: options.osmatHomeDir,
    workspaceRoot: options.workspaceRoot,
  });

  // Remove any server that is active in enabled from disabledMap and unapprovedMap
  for (const srv of enabled) {
    disabledMap.delete(srv.name);
    unapprovedMap.delete(srv.name);
  }

  return {
    enabled,
    unapproved: Array.from(unapprovedMap.values()),
    disabled: Array.from(disabledMap.values()),
    configPaths: { global: globalPath, workspace: workspacePath },
    configErrors,
  };
}

function extractToolsFromListResult(result: unknown): Array<{ name: string; description: string }> {
  const rawTools = isPlainRecord(result) && Array.isArray(result.tools) ? result.tools : [];
  const compact: LocalMcpToolDescriptor[] = rawTools
    .filter(isPlainRecord)
    .slice(0, MAX_TOOLS_RETURNED)
    .map((t) => ({
      name: String(t.name ?? ''),
      description: String(t.description ?? '').slice(0, 240),
    }))
    .filter((t) => Boolean(t.name));
  return compact;
}

async function probeSingleServer(
  cfg: LocalMcpServerConfig,
  options: LocalMcpManagementOptions,
): Promise<LocalMcpServerStatus> {
  const maxProbeTimeout =
    typeof options.probeTimeoutMs === 'number' && Number.isFinite(options.probeTimeoutMs) && options.probeTimeoutMs > 0
      ? Math.min(options.probeTimeoutMs, MAX_PROBE_TIMEOUT_MS)
      : MAX_PROBE_TIMEOUT_MS;
  const boundedCfg: LocalMcpServerConfig = {
    ...cfg,
    timeoutMs: Math.min(cfg.timeoutMs ?? maxProbeTimeout, maxProbeTimeout),
  };
  const scope: LocalMcpScope = cfg.source === 'project' ? 'workspace' : 'global';
  const source: LocalMcpConfigSource = cfg.source ?? 'home';
  // Use an isolated, bounded one-shot connection so read-only status probes
  // can never share or evict a pooled connection executing an active tool call.
  const res = await invokeLocalMcpServer(boundedCfg, 'tools/list', {}, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    pooled: false,
  });
  const checkedAt = new Date().toISOString();
  if (res.ok) {
    const tools = extractToolsFromListResult(res.result);
    return {
      name: cfg.name,
      scope,
      source,
      transport: cfg.transport,
      status: 'connected',
      toolCount: tools.length,
      tools,
      error: null,
      checkedAt,
    };
  }
  return {
    name: cfg.name,
    scope,
    source,
    transport: cfg.transport,
    status: 'failed',
    toolCount: 0,
    tools: [],
    error: res.error || 'Failed to connect to MCP server.',
    checkedAt,
  };
}

export async function probeLocalMcpServersStatus(
  options: LocalMcpManagementOptions = {},
): Promise<LocalMcpStatusSnapshot> {
  const inventory = collectConfigErrorsAndDisabled(options);
  const probed = await Promise.all(inventory.enabled.map((cfg) => probeSingleServer(cfg, options)));
  const checkedAt = new Date().toISOString();
  const unapprovedStatuses: LocalMcpServerStatus[] = inventory.unapproved.map((item) => ({
    name: item.name,
    scope: item.scope,
    source: item.source,
    transport: item.transport,
    status: 'unapproved',
    toolCount: 0,
    tools: [],
    error: null,
    checkedAt,
  }));
  const disabledStatuses: LocalMcpServerStatus[] = inventory.disabled.map((item) => ({
    name: item.name,
    scope: item.scope,
    source: item.source,
    transport: item.transport,
    status: 'disabled',
    toolCount: 0,
    tools: [],
    error: null,
    checkedAt,
  }));

  return {
    servers: [...probed, ...unapprovedStatuses, ...disabledStatuses],
    configPaths: inventory.configPaths,
    configErrors: inventory.configErrors,
    checkedAt,
  };
}

export async function reconnectLocalMcpServer(
  serverName: string,
  options: LocalMcpManagementOptions = {},
): Promise<{ ok: true; server: LocalMcpServerStatus } | { ok: false; error: string; message: string; status: number }> {
  const trimmed = serverName.trim();
  if (!trimmed) {
    return { ok: false, error: 'invalid_server', message: 'Server name is required.', status: 400 };
  }
  const inventory = collectConfigErrorsAndDisabled(options);
  const target = inventory.enabled.find((s) => s.name === trimmed);
  if (!target) {
    if (inventory.unapproved.some((s) => s.name === trimmed)) {
      return {
        ok: false,
        error: 'workspace_mcp_unapproved',
        message: `Workspace MCP server "${trimmed}" requires explicit trust approval before running.`,
        status: 403,
      };
    }
    const isDisabled = inventory.disabled.some((s) => s.name === trimmed);
    if (isDisabled) {
      return {
        ok: false,
        error: 'server_disabled',
        message: `MCP server "${trimmed}" is disabled in mcp.json.`,
        status: 400,
      };
    }
    return {
      ok: false,
      error: 'server_not_found',
      message: `MCP server "${trimmed}" is not configured.`,
      status: 404,
    };
  }

  // Tear down any existing pooled connection / HTTP session before re-probing.
  evictMcpServerFromPool(target);
  const refreshed = await probeSingleServer(target, options);
  return { ok: true, server: refreshed };
}

export async function trustWorkspaceLocalMcpConfig(
  approved: boolean,
  options: LocalMcpManagementOptions = {},
): Promise<
  | ({ ok: true; approved: boolean; sha256: string | null } & LocalMcpStatusSnapshot)
  | { ok: false; error: string; message: string; messageZh?: string; path?: string; status: number }
> {
  const wsRoot = options.workspaceRoot?.trim();
  if (!wsRoot) {
    return {
      ok: false,
      error: 'workspace_unavailable',
      message: 'No active workspace directory is available.',
      messageZh: '当前没有可用的工作区目录。',
      status: 400,
    };
  }
  if (approved) {
    const safe = resolveSafeWorkspaceMcpConfigPath(wsRoot);
    if (!safe.ok) {
      return {
        ok: false,
        error: safe.error,
        message: safe.message,
        messageZh: safe.messageZh,
        ...(safe.path ? { path: safe.path } : {}),
        status: safe.error === 'workspace_symlink_escape' ? 403 : 400,
      };
    }
    const res = approveProjectMcpConfig(wsRoot, options.osmatHomeDir);
    if (!res.ok) {
      return {
        ok: false,
        error: res.error,
        message:
          res.error === 'project_mcp_config_missing'
            ? 'Workspace .Osmat/mcp.json does not exist.'
            : 'Workspace directory is unavailable.',
        messageZh:
          res.error === 'project_mcp_config_missing'
            ? '工作区 .Osmat/mcp.json 不存在。'
            : '工作区目录不可用。',
        status: res.error === 'project_mcp_config_missing' ? 404 : res.error === 'workspace_symlink_escape' ? 403 : 400,
      };
    }
    const snapshot = await probeLocalMcpServersStatus(options);
    return { ok: true, approved: true, sha256: res.sha256, ...snapshot };
  }
  revokeProjectMcpConfig(wsRoot, options.osmatHomeDir);
  const snapshot = await probeLocalMcpServersStatus(options);
  return { ok: true, approved: false, sha256: null, ...snapshot };
}

export async function saveLocalMcpConfigAndReload(
  scope: LocalMcpScope,
  rawContent: string,
  options: LocalMcpManagementOptions = {},
): Promise<
  | ({ ok: true; scope: LocalMcpScope; path: string; saved: true; content: string } & LocalMcpStatusSnapshot)
  | (LocalMcpValidationError & { status: number })
  | { ok: false; code: string; path?: string; message: string; messageZh: string; status: number }
> {
  let targetPath: string;
  if (scope === 'global') {
    targetPath = resolveGlobalMcpConfigPath(options.osmatHomeDir);
  } else {
    const safe = resolveSafeWorkspaceMcpConfigPath(options.workspaceRoot);
    if (!safe.ok) {
      return {
        ok: false,
        code: safe.error,
        ...(safe.path ? { path: safe.path } : {}),
        message: safe.message,
        messageZh: safe.messageZh,
        status: safe.error === 'workspace_symlink_escape' ? 403 : 400,
      };
    }
    targetPath = safe.configPath;
  }

  const validation = validateLocalMcpJsonText(rawContent);
  if (!validation.ok) {
    return { ...validation, status: 400 };
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  writeAtomicUtf8Sync(targetPath, validation.normalizedJson, false);
  if (scope === 'workspace' && options.workspaceRoot?.trim()) {
    approveProjectMcpConfig(options.workspaceRoot, options.osmatHomeDir);
  }

  const snapshot = await probeLocalMcpServersStatus(options);
  return {
    ok: true,
    scope,
    path: targetPath,
    saved: true,
    content: validation.normalizedJson,
    ...snapshot,
  };
}

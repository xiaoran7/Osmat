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
  isPlainRecord,
  validateLocalMcpJsonText,
  type LocalMcpConfigError,
  type LocalMcpConfigReadResult,
  type LocalMcpConfigSource,
  type LocalMcpScope,
  type LocalMcpServerStatus,
  type LocalMcpStatusSnapshot,
  type LocalMcpValidationError,
  type LocalMcpValidationResult,
  type LocalMcpValidationSuccess,
} from '@osmat/protocol';
import {
  invokeLocalMcpServer,
  loadLocalMcpServers,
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

export { validateLocalMcpJsonText };
export type {
  LocalMcpConfigError,
  LocalMcpConfigReadResult,
  LocalMcpConfigSource,
  LocalMcpScope,
  LocalMcpServerStatus,
  LocalMcpStatusSnapshot,
  LocalMcpValidationError,
  LocalMcpValidationResult,
  LocalMcpValidationSuccess,
};

export interface LocalMcpManagementOptions {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  allowProjectOverride?: boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  probeTimeoutMs?: number;
}

const DEFAULT_MCP_TEMPLATE = '{\n  "mcpServers": {}\n}\n';
const MAX_PROBE_TIMEOUT_MS = 12_000;
const MAX_TOOLS_RETURNED = 60;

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
  configuredNamesByScope: { global: string[]; workspace: string[] };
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
  const configuredGlobalNames = new Set<string>();
  const configuredWorkspaceNames = new Set<string>();
  const allowProjectOverride = options.allowProjectOverride === true;
  const sameAsGlobal = Boolean(workspacePath && isSameCanonicalPath(workspacePath, globalPath));
  const hasDistinctWorkspaceFile = Boolean(workspacePath && !sameAsGlobal && existsSync(workspacePath));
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
      if (scope === 'workspace') configuredWorkspaceNames.add(name);
      else configuredGlobalNames.add(name);
      const isHttp = typeof val.url === 'string' && /^https?:\/\//i.test(val.url.trim());
      const hasCommand = typeof val.command === 'string' && Boolean(val.command.trim());
      const transport: 'stdio' | 'http' = isHttp ? 'http' : 'stdio';
      if (val.disabled === true || val.enabled === false) {
        if (source !== 'project' || !disabledMap.has(name)) {
          disabledMap.set(name, { name, scope, source, transport });
        }
      } else if (source === 'project' && !workspaceApproved) {
        if ((hasCommand || isHttp) && (allowProjectOverride || !disabledMap.has(name))) {
          if (allowProjectOverride) disabledMap.delete(name);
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
    allowProjectOverride,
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
    configuredNamesByScope: {
      global: Array.from(configuredGlobalNames),
      workspace: sameAsGlobal ? Array.from(configuredGlobalNames) : Array.from(configuredWorkspaceNames),
    },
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
    configuredNamesByScope: inventory.configuredNamesByScope,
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

/**
 * Osmat Local MCP Config Discovery & Selective Import (`local-mcp-discovery.ts`):
 * - Read-only scanning of 10 allowlisted local MCP config files across 9 AI tools
 * - Cross-platform path resolution with injectable `{ homeDir, env, platform }`
 * - Normalization into Osmat's `mcpServers` schema, fingerprint deduplication, and secret key masking
 * - Server-side allowlisted import with Skip/Overwrite conflict handling and atomic save-and-reload
 *
 * Author: Tanner
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  probeLocalMcpServersStatus,
  readLocalMcpConfigFile,
  resolveGlobalMcpConfigPath,
  resolveWorkspaceMcpConfigPath,
  saveLocalMcpConfigAndReload,
  validateLocalMcpJsonText,
  type LocalMcpManagementOptions,
  type LocalMcpScope,
  type LocalMcpStatusSnapshot,
} from './local-mcp-management.js';

export type LocalMcpSourceId =
  | 'claude-desktop'
  | 'claude-code-user'
  | 'claude-code-mcp'
  | 'cursor'
  | 'windsurf'
  | 'vscode'
  | 'gemini-cli'
  | 'codex'
  | 'opencode'
  | 'qwen-code';

export type LocalMcpConflictAction = 'skip' | 'overwrite';

export interface LocalMcpDiscoveryOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
}

export interface LocalMcpSourceDescriptor {
  id: LocalMcpSourceId;
  label: string;
  path: string;
  format: 'json' | 'toml';
  fallbackJsonPath?: string;
}

export interface LocalMcpDiscoveredSourceSummary {
  sourceId: LocalMcpSourceId;
  sourceLabel: string;
  found: boolean;
  serverCount: number;
  skippedMalformed?: boolean;
}

export interface LocalMcpDiscoveredCandidate {
  sourceId: LocalMcpSourceId;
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

export interface LocalMcpDiscoveryResult {
  sources: LocalMcpDiscoveredSourceSummary[];
  candidates: LocalMcpDiscoveredCandidate[];
  checkedAt: string;
}

export interface LocalMcpImportSelection {
  sourceId: string;
  serverName: string;
  conflictAction?: LocalMcpConflictAction;
}

export type LocalMcpImportResult =
  | ({
      ok: true;
      scope: LocalMcpScope;
      path: string;
      saved: boolean;
      imported: string[];
      overwritten: string[];
      skipped: string[];
      content: string;
    } & LocalMcpStatusSnapshot)
  | {
      ok: false;
      code: string;
      message: string;
      messageZh: string;
      status: number;
    };

interface NormalizedServerEntry {
  name: string;
  transport: 'stdio' | 'http';
  entry: Record<string, unknown>;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  disabled: boolean;
  fingerprint: string;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function toStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (key && typeof v === 'string') out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildLocalMcpSourceDescriptors(
  options: Pick<LocalMcpDiscoveryOptions, 'homeDir' | 'env' | 'platform'> = {},
): LocalMcpSourceDescriptor[] {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const xdgConfigHome = (env.XDG_CONFIG_HOME ?? '').trim() || join(home, '.config');
  const appData = (env.APPDATA ?? '').trim() || join(home, 'AppData', 'Roaming');
  const codexHome = (env.CODEX_HOME ?? '').trim() || join(home, '.codex');

  const claudeDesktopPath =
    platform === 'win32'
      ? join(appData, 'Claude', 'claude_desktop_config.json')
      : platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : join(xdgConfigHome, 'Claude', 'claude_desktop_config.json');

  const vscodePath =
    platform === 'win32'
      ? join(appData, 'Code', 'User', 'mcp.json')
      : platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
        : join(xdgConfigHome, 'Code', 'User', 'mcp.json');

  return [
    { id: 'claude-desktop', label: 'Claude Desktop', path: claudeDesktopPath, format: 'json' },
    { id: 'claude-code-user', label: 'Claude Code (~/.claude.json)', path: join(home, '.claude.json'), format: 'json' },
    { id: 'claude-code-mcp', label: 'Claude Code (~/.claude/mcp.json)', path: join(home, '.claude', 'mcp.json'), format: 'json' },
    { id: 'cursor', label: 'Cursor', path: join(home, '.cursor', 'mcp.json'), format: 'json' },
    { id: 'windsurf', label: 'Windsurf', path: join(home, '.codeium', 'windsurf', 'mcp_config.json'), format: 'json' },
    { id: 'vscode', label: 'VS Code', path: vscodePath, format: 'json' },
    { id: 'gemini-cli', label: 'Gemini CLI', path: join(home, '.gemini', 'settings.json'), format: 'json' },
    { id: 'codex', label: 'Codex', path: join(codexHome, 'config.toml'), format: 'toml', fallbackJsonPath: join(codexHome, 'mcp.json') },
    { id: 'opencode', label: 'OpenCode', path: join(xdgConfigHome, 'opencode', 'opencode.json'), format: 'json' },
    { id: 'qwen-code', label: 'Qwen Code', path: join(home, '.qwen', 'settings.json'), format: 'json' },
  ];
}

function unquoteTomlScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function stripTomlInlineComment(raw: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inDouble && !inSingle && ch === '#') return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function parseTomlValue(rawValue: string): unknown {
  const val = stripTomlInlineComment(rawValue);
  if (!val) return undefined;
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return Number(val);
  const str = unquoteTomlScalar(val);
  if (str !== null) return str;
  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let buf = '';
    let inDouble = false;
    let inSingle = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (escaped) { buf += ch; escaped = false; continue; }
      if (inDouble && ch === '\\') { buf += ch; escaped = true; continue; }
      if (!inSingle && ch === '"') { inDouble = !inDouble; buf += ch; continue; }
      if (!inDouble && ch === "'") { inSingle = !inSingle; buf += ch; continue; }
      if (!inDouble && !inSingle && ch === ',') {
        const parsed = unquoteTomlScalar(buf);
        if (parsed !== null) items.push(parsed);
        buf = '';
        continue;
      }
      buf += ch;
    }
    if (buf.trim()) {
      const parsed = unquoteTomlScalar(buf);
      if (parsed !== null) items.push(parsed);
    }
    return items;
  }
  return undefined;
}

const MCP_SERVERS_ROOT_RE = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')$/;
const MCP_SERVERS_PREFIX_RE = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')(?:\s*\.|$)/;
const MCP_SERVERS_TOP_LEVEL_KEY_RE = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*(?:=|\.)/;

function parseCodexTomlMcpServers(rawText: string): {
  servers: Record<string, Record<string, unknown>>;
  hasMcpDeclaration: boolean;
  malformed: boolean;
} {
  const servers: Record<string, Record<string, unknown>> = {};
  let hasMcpDeclaration = false;
  let malformed = false;
  let currentServer: string | null = null;
  let currentSubtable: 'env' | 'http_headers' | 'headers' | null = null;
  let inRootMcpTable = false;
  let inOtherTable = false;

  for (const line of rawText.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const arrayHeaderMatch = /^\[\[\s*([^\]]+?)\s*\]\]\s*(?:#.*)?$/.exec(trimmed);
    const headerMatch = !arrayHeaderMatch ? /^\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(trimmed) : null;
    if (arrayHeaderMatch || headerMatch) {
      const pathRaw = (arrayHeaderMatch ?? headerMatch)![1]!.trim();
      currentServer = null;
      currentSubtable = null;
      inRootMcpTable = false;
      inOtherTable = false;
      if (headerMatch && MCP_SERVERS_ROOT_RE.test(pathRaw)) {
        hasMcpDeclaration = true;
        inRootMcpTable = true;
        continue;
      }
      const subMatch = headerMatch
        ? /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([^.\s]+))(?:\.(env|http_headers|headers))?$/.exec(pathRaw)
        : null;
      if (subMatch) {
        const name = (subMatch[1] ?? subMatch[2] ?? subMatch[3] ?? '').trim();
        const sub = (subMatch[4] as 'env' | 'http_headers' | 'headers' | undefined) ?? null;
        if (name) {
          hasMcpDeclaration = true;
          currentServer = name;
          currentSubtable = sub;
          servers[name] ??= {};
          if (sub) {
            const targetKey = sub === 'http_headers' ? 'headers' : sub;
            if (!isPlainRecord(servers[name]![targetKey])) servers[name]![targetKey] = {};
          }
          continue;
        }
      }
      if (MCP_SERVERS_PREFIX_RE.test(pathRaw)) {
        hasMcpDeclaration = true;
        malformed = true;
      } else {
        inOtherTable = true;
      }
      continue;
    }

    if (inRootMcpTable) {
      malformed = true;
      continue;
    }
    if (!inOtherTable && !currentServer && MCP_SERVERS_TOP_LEVEL_KEY_RE.test(trimmed)) {
      hasMcpDeclaration = true;
      const eqIdx = trimmed.indexOf('=');
      const lhs = eqIdx > 0 ? trimmed.slice(0, eqIdx).trim() : '';
      const rhs = eqIdx > 0 ? stripTomlInlineComment(trimmed.slice(eqIdx + 1)) : '';
      if (!MCP_SERVERS_ROOT_RE.test(lhs) || !/^\{\s*\}$/.test(rhs)) {
        malformed = true;
      }
      continue;
    }
    if (!currentServer) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const rawKey = trimmed.slice(0, eqIdx).trim();
    const key = unquoteTomlScalar(rawKey) ?? rawKey;
    const val = parseTomlValue(trimmed.slice(eqIdx + 1));
    if (val === undefined) continue;
    if (currentSubtable) {
      const targetKey = currentSubtable === 'http_headers' ? 'headers' : currentSubtable;
      const map = servers[currentServer]![targetKey] as Record<string, unknown>;
      if (typeof val === 'string') map[key] = val;
    } else {
      servers[currentServer]![key] = val;
    }
  }
  return { servers, hasMcpDeclaration, malformed };
}

function normalizeServerEntry(rawName: string, rawVal: unknown): NormalizedServerEntry | null {
  const name = rawName.trim();
  if (!name || !isPlainRecord(rawVal)) return null;

  const disabled = rawVal.disabled === true || rawVal.enabled === false;
  const rawTimeout =
    typeof rawVal.timeoutMs === 'number' && Number.isFinite(rawVal.timeoutMs) && rawVal.timeoutMs > 0
      ? Math.round(rawVal.timeoutMs)
      : typeof rawVal.timeout === 'number' && Number.isFinite(rawVal.timeout) && rawVal.timeout > 0
        ? Math.round(rawVal.timeout)
        : undefined;

  // Handle stdio (standard string command + args, or OpenCode array command: [cmd, ...args])
  let command = '';
  let args: string[] = [];
  if (typeof rawVal.command === 'string' && rawVal.command.trim()) {
    command = rawVal.command.trim();
    if (Array.isArray(rawVal.args)) {
      args = rawVal.args.filter((item): item is string => typeof item === 'string');
    }
  } else if (Array.isArray(rawVal.command) && rawVal.command.length > 0 && typeof rawVal.command[0] === 'string') {
    command = rawVal.command[0].trim();
    args = rawVal.command.slice(1).filter((item): item is string => typeof item === 'string');
  }

  const rawUrl =
    typeof rawVal.url === 'string'
      ? rawVal.url.trim()
      : typeof rawVal.serverUrl === 'string'
        ? rawVal.serverUrl.trim()
        : typeof rawVal.httpUrl === 'string'
          ? rawVal.httpUrl.trim()
          : '';

  if (command && rawUrl) {
    // Ambiguous transport — Osmat rejects entries specifying both command and url
    return null;
  }

  if (command) {
    const cwd = typeof rawVal.cwd === 'string' && rawVal.cwd.trim() ? rawVal.cwd.trim() : undefined;
    const env = toStringRecord(rawVal.env) ?? toStringRecord(rawVal.environment);
    const entry: Record<string, unknown> = { command };
    if (args.length > 0) entry.args = args;
    if (cwd) entry.cwd = cwd;
    if (env) entry.env = env;
    if (rawTimeout !== undefined) entry.timeoutMs = rawTimeout;
    if (disabled) entry.disabled = true;

    return {
      name,
      transport: 'stdio',
      entry,
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      envKeys: env ? Object.keys(env).sort() : [],
      headerKeys: [],
      disabled,
      fingerprint: `stdio:${command}\0${JSON.stringify(args)}\0${cwd ?? ''}`,
    };
  }

  if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
    try {
      new URL(rawUrl);
    } catch {
      return null;
    }
    const headers = toStringRecord(rawVal.headers) ?? toStringRecord(rawVal.http_headers);
    const entry: Record<string, unknown> = { url: rawUrl };
    if (headers) entry.headers = headers;
    if (rawTimeout !== undefined) entry.timeoutMs = rawTimeout;
    if (disabled) entry.disabled = true;

    return {
      name,
      transport: 'http',
      entry,
      url: rawUrl,
      envKeys: [],
      headerKeys: headers ? Object.keys(headers).sort() : [],
      disabled,
      fingerprint: `http:${rawUrl}`,
    };
  }

  return null;
}

function readSourceFile(
  filePath: string,
  format: 'json' | 'toml',
  sourceId: LocalMcpSourceId,
): { found: boolean; malformed: boolean; hasMcpDeclaration: boolean; entries: NormalizedServerEntry[] } {
  if (!existsSync(filePath)) {
    return { found: false, malformed: false, hasMcpDeclaration: false, entries: [] };
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return { found: true, malformed: true, hasMcpDeclaration: false, entries: [] };
  }

  let rawMap: Record<string, unknown> | null = null;
  let hasMcpDeclaration = false;
  if (format === 'toml') {
    const parsedToml = parseCodexTomlMcpServers(rawText);
    hasMcpDeclaration = parsedToml.hasMcpDeclaration;
    if (parsedToml.malformed) {
      return { found: true, malformed: true, hasMcpDeclaration, entries: [] };
    }
    rawMap = parsedToml.servers;
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { found: true, malformed: true, hasMcpDeclaration: false, entries: [] };
    }
    if (!isPlainRecord(parsed)) {
      return { found: true, malformed: true, hasMcpDeclaration: false, entries: [] };
    }
    if (isPlainRecord(parsed.mcpServers)) rawMap = parsed.mcpServers;
    else if (isPlainRecord(parsed.servers)) rawMap = parsed.servers;
    else if (sourceId === 'opencode' && isPlainRecord(parsed.mcp)) rawMap = parsed.mcp;
    else rawMap = {};
    hasMcpDeclaration = Object.keys(rawMap).length > 0;
  }

  const entries: NormalizedServerEntry[] = [];
  for (const [rawName, rawVal] of Object.entries(rawMap)) {
    const normalized = normalizeServerEntry(rawName, rawVal);
    if (normalized) entries.push(normalized);
  }
  return { found: true, malformed: false, hasMcpDeclaration, entries };
}

function readSourceServers(
  source: LocalMcpSourceDescriptor,
): { found: boolean; malformed: boolean; entries: NormalizedServerEntry[] } {
  const primary = readSourceFile(source.path, source.format, source.id);
  if (primary.malformed || primary.hasMcpDeclaration || !source.fallbackJsonPath) {
    return primary;
  }
  const fallback = readSourceFile(source.fallbackJsonPath, 'json', source.id);
  return fallback.found ? fallback : primary;
}

function readExistingServerNames(filePath: string | null): Set<string> {
  const names = new Set<string>();
  if (!filePath || !existsSync(filePath)) return names;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.mcpServers)) return names;
    for (const key of Object.keys(parsed.mcpServers)) {
      const trimmed = key.trim();
      if (trimmed) names.add(trimmed);
    }
  } catch {
    // Ignore invalid existing file during read-only conflict lookup
  }
  return names;
}

export function discoverLocalMcpConfigs(options: LocalMcpDiscoveryOptions = {}): LocalMcpDiscoveryResult {
  const descriptors = buildLocalMcpSourceDescriptors(options);
  const globalPath = resolveGlobalMcpConfigPath(options.osmatHomeDir);
  const workspacePath = resolveWorkspaceMcpConfigPath(options.workspaceRoot);
  const globalNames = readExistingServerNames(globalPath);
  const workspaceNames = !workspacePath
    ? new Set<string>()
    : resolve(workspacePath) === resolve(globalPath)
      ? globalNames
      : readExistingServerNames(workspacePath);

  const sources: LocalMcpDiscoveredSourceSummary[] = [];
  const candidates: LocalMcpDiscoveredCandidate[] = [];
  const seenFingerprints = new Set<string>();

  for (const desc of descriptors) {
    const scan = readSourceServers(desc);
    sources.push({
      sourceId: desc.id,
      sourceLabel: desc.label,
      found: scan.found,
      serverCount: scan.entries.length,
      ...(scan.malformed ? { skippedMalformed: true } : {}),
    });
    if (!scan.found || scan.malformed) continue;

    for (const item of scan.entries) {
      if (seenFingerprints.has(item.fingerprint)) continue;
      seenFingerprints.add(item.fingerprint);
      candidates.push({
        sourceId: desc.id,
        sourceLabel: desc.label,
        name: item.name,
        transport: item.transport,
        ...(item.command ? { command: item.command } : {}),
        ...(item.args ? { args: item.args } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {}),
        ...(item.url ? { url: item.url } : {}),
        envKeys: item.envKeys,
        headerKeys: item.headerKeys,
        disabled: item.disabled,
        conflict: {
          global: globalNames.has(item.name),
          workspace: workspaceNames.has(item.name),
        },
      });
    }
  }

  return {
    sources,
    candidates,
    checkedAt: new Date().toISOString(),
  };
}

export async function importDiscoveredLocalMcpServers(
  params: {
    scope: LocalMcpScope;
    selections: LocalMcpImportSelection[];
    defaultConflictAction?: LocalMcpConflictAction;
  },
  options: LocalMcpDiscoveryOptions & LocalMcpManagementOptions = {},
): Promise<LocalMcpImportResult> {
  if (!Array.isArray(params.selections) || params.selections.length === 0) {
    return {
      ok: false,
      code: 'empty_selections',
      message: 'Select at least one MCP server to import.',
      messageZh: '请至少选择一项要导入的 MCP 服务。',
      status: 400,
    };
  }

  const descriptors = buildLocalMcpSourceDescriptors(options);
  const descriptorMap = new Map<string, LocalMcpSourceDescriptor>(descriptors.map((d) => [d.id, d]));

  // Validate selections against allowlist before touching target file
  const sourceCache = new Map<string, ReturnType<typeof readSourceServers>>();
  const resolvedItems: Array<{
    name: string;
    entry: Record<string, unknown>;
    conflictAction: LocalMcpConflictAction;
  }> = [];
  const seenNames = new Set<string>();

  for (const sel of params.selections) {
    const sourceId = typeof sel?.sourceId === 'string' ? sel.sourceId.trim() : '';
    const serverName = typeof sel?.serverName === 'string' ? sel.serverName.trim() : '';
    const conflictAction: LocalMcpConflictAction =
      sel?.conflictAction === 'overwrite' || sel?.conflictAction === 'skip'
        ? sel.conflictAction
        : (params.defaultConflictAction ?? 'skip');

    const desc = descriptorMap.get(sourceId);
    if (!desc) {
      return {
        ok: false,
        code: 'unknown_source',
        message: `Unknown MCP config source "${sourceId}".`,
        messageZh: `不支持的 MCP 配置来源 "${sourceId}"。`,
        status: 400,
      };
    }
    if (!serverName) {
      return {
        ok: false,
        code: 'invalid_server_name',
        message: 'Server name to import must be a non-empty string.',
        messageZh: '要导入的服务名称不能为空。',
        status: 400,
      };
    }
    if (seenNames.has(serverName)) {
      return {
        ok: false,
        code: 'duplicate_selection',
        message: `Duplicate server name "${serverName}" in import selection.`,
        messageZh: `导入列表中存在重复的服务名称 "${serverName}"。`,
        status: 400,
      };
    }
    seenNames.add(serverName);

    let scanned = sourceCache.get(sourceId);
    if (!scanned) {
      scanned = readSourceServers(desc);
      sourceCache.set(sourceId, scanned);
    }
    if (!scanned.found || scanned.malformed) {
      return {
        ok: false,
        code: 'source_unreadable',
        message: `Could not read a valid MCP config from ${desc.label}.`,
        messageZh: `无法从 ${desc.label} 读取有效的 MCP 配置。`,
        status: 400,
      };
    }
    const foundEntry = scanned.entries.find((e) => e.name === serverName);
    if (!foundEntry) {
      return {
        ok: false,
        code: 'server_not_found',
        message: `Server "${serverName}" was not found or is invalid in ${desc.label}.`,
        messageZh: `在 ${desc.label} 中未找到有效服务 "${serverName}"。`,
        status: 400,
      };
    }
    resolvedItems.push({ name: foundEntry.name, entry: foundEntry.entry, conflictAction });
  }

  const targetRead = readLocalMcpConfigFile(params.scope, options);
  if ('ok' in targetRead) {
    return {
      ok: false,
      code: targetRead.error,
      message: targetRead.message,
      messageZh: targetRead.messageZh ?? '当前没有可用的工作区目录来保存工作区级 mcp.json。',
      status: targetRead.status ?? 400,
    };
  }
  if (!targetRead.valid) {
    return {
      ok: false,
      code: 'invalid_target_config',
      message: targetRead.error || 'Target mcp.json has invalid syntax or schema. Fix it before importing.',
      messageZh: targetRead.errorZh || '目标 mcp.json 存在语法或结构错误，请先修复后再导入。',
      status: 400,
    };
  }

  const parsedTarget = JSON.parse(targetRead.content.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  const existingServers = isPlainRecord(parsedTarget.mcpServers) ? { ...parsedTarget.mcpServers } : {};
  const imported: string[] = [];
  const overwritten: string[] = [];
  const skipped: string[] = [];

  for (const item of resolvedItems) {
    const exists = Object.keys(existingServers).some((k) => k.trim() === item.name);
    if (exists) {
      if (item.conflictAction === 'skip') {
        skipped.push(item.name);
        continue;
      }
      // Remove any whitespace-variant key before writing canonical name
      for (const k of Object.keys(existingServers)) {
        if (k.trim() === item.name) delete existingServers[k];
      }
      existingServers[item.name] = item.entry;
      overwritten.push(item.name);
    } else {
      existingServers[item.name] = item.entry;
      imported.push(item.name);
    }
  }

  if (imported.length === 0 && overwritten.length === 0) {
    const snapshot = await probeLocalMcpServersStatus(options);
    return {
      ok: true,
      scope: params.scope,
      path: targetRead.path,
      saved: false,
      imported,
      overwritten,
      skipped,
      content: targetRead.content,
      ...snapshot,
    };
  }

  const nextJson = `${JSON.stringify({ ...parsedTarget, mcpServers: existingServers }, null, 2)}\n`;
  const precheck = validateLocalMcpJsonText(nextJson);
  if (!precheck.ok) {
    return {
      ok: false,
      code: precheck.code,
      message: precheck.message,
      messageZh: precheck.messageZh,
      status: 400,
    };
  }

  const saved = await saveLocalMcpConfigAndReload(params.scope, precheck.normalizedJson, options);
  if (!saved.ok) {
    return {
      ok: false,
      code: saved.code,
      message: saved.message,
      messageZh: saved.messageZh,
      status: saved.status,
    };
  }

  return {
    ok: true,
    scope: saved.scope,
    path: saved.path,
    saved: true,
    imported,
    overwritten,
    skipped,
    content: saved.content,
    servers: saved.servers,
    configPaths: saved.configPaths,
    configErrors: saved.configErrors,
    checkedAt: saved.checkedAt,
  };
}

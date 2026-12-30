/**
 * Osmat Local MCP Config Loader (`mcp-config.ts`):
 * Layered `mcpServers` JSON loader (`OSMAT_MCP_CONFIG` / `<osmatHomeDir>/mcp.json` + `<workspaceRoot>/.Osmat/mcp.json`)
 * with workspace symlink guard, approval gate, and canonical pool scope reconciliation.
 *
 * Author: Tanner
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { LocalMcpConfigSource } from '@osmat/protocol';
import {
  buildMcpServerSignature,
  isPlainRecord,
  reconcileMcpPoolScope,
} from './mcp-pool.js';
import {
  canonicalizePath,
  canonicalizeWorkspaceMcpConfigPath,
  computeProjectMcpConfigHash,
  isProjectMcpApproved,
  resolveSafeWorkspaceMcpConfigPath,
} from './mcp-trust.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';

export type { LocalMcpConfigSource };

export interface LocalMcpLoadOptions {
  configPath?: string;
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  allowProjectOverride?: boolean;
  ownerId?: string;
}

export interface LocalMcpServerConfig {
  name: string;
  transport: 'stdio' | 'http';
  source?: LocalMcpConfigSource;
  disabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface LocalMcpToolDescriptor {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export const DEFAULT_MCP_TIMEOUT_MS = 25_000;
const MAX_MCP_TIMEOUT_MS = 60_000;

function toStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveLocalMcpConfigPath(input?: string | LocalMcpLoadOptions): string {
  const opts: LocalMcpLoadOptions = typeof input === 'string' ? { osmatHomeDir: input } : (input ?? {});
  const explicitPath = opts.configPath?.trim();
  if (explicitPath) return explicitPath;
  const envPath = (process.env.OSMAT_MCP_CONFIG ?? '').trim();
  if (envPath) return envPath;
  const wsRoot = opts.workspaceRoot?.trim();
  if (wsRoot) {
    const safeWs = resolveSafeWorkspaceMcpConfigPath(wsRoot);
    if (safeWs.ok && safeWs.exists) return safeWs.configPath;
  }
  const homeDir = opts.osmatHomeDir?.trim();
  if (homeDir) return join(homeDir, 'mcp.json');
  return join(resolveDefaultOsmatHomeDir(), 'mcp.json');
}

function readRawMcpServerEntries(filePath: string): Record<string, unknown> | null {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return null;
    return isPlainRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
  } catch {
    return null;
  }
}

function parseSingleMcpServer(
  name: string,
  val: Record<string, unknown>,
  source: LocalMcpConfigSource,
  workspaceRoot?: string,
): LocalMcpServerConfig | null {
  const command = typeof val.command === 'string' ? val.command.trim() : '';
  const url = typeof val.url === 'string' ? val.url.trim() : '';
  const timeoutMs =
    typeof val.timeoutMs === 'number' && Number.isFinite(val.timeoutMs)
      ? Math.max(2_000, Math.min(MAX_MCP_TIMEOUT_MS, Math.round(val.timeoutMs)))
      : DEFAULT_MCP_TIMEOUT_MS;
  if (command) {
    const args = Array.isArray(val.args) ? val.args.filter((a): a is string => typeof a === 'string') : [];
    const rawCwd = typeof val.cwd === 'string' ? val.cwd.trim() : '';
    const cwd =
      source === 'project' && workspaceRoot
        ? (rawCwd ? resolve(workspaceRoot, rawCwd) : resolve(workspaceRoot))
        : (rawCwd || undefined);
    return {
      name,
      transport: 'stdio',
      source,
      command,
      args,
      env: toStringRecord(val.env),
      cwd,
      timeoutMs,
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return {
      name,
      transport: 'http',
      source,
      url,
      headers: toStringRecord(val.headers),
      timeoutMs,
    };
  }
  return null;
}

function mergeMcpConfigLayer(
  merged: Map<string, LocalMcpServerConfig>,
  filePath: string,
  source: LocalMcpConfigSource,
  workspaceRoot?: string,
  allowProjectOverride = false,
  declaredGlobalNames?: Set<string>,
): void {
  const mapRaw = readRawMcpServerEntries(filePath);
  if (!mapRaw) return;
  for (const [rawName, val] of Object.entries(mapRaw)) {
    const name = rawName.trim();
    if (!name || !isPlainRecord(val)) continue;
    if (source === 'project' && !allowProjectOverride && (merged.has(name) || declaredGlobalNames?.has(name))) {
      continue;
    }
    if (val.disabled === true || val.enabled === false) {
      if (source !== 'project') declaredGlobalNames?.add(name);
      merged.delete(name);
      continue;
    }
    const parsed = parseSingleMcpServer(name, val, source, workspaceRoot);
    if (parsed) {
      if (source !== 'project') declaredGlobalNames?.add(name);
      merged.set(name, parsed);
    }
  }
}

export function loadLocalMcpServers(input?: string | LocalMcpLoadOptions): LocalMcpServerConfig[] {
  const opts: LocalMcpLoadOptions = typeof input === 'string' ? { configPath: input } : (input ?? {});
  const merged = new Map<string, LocalMcpServerConfig>();
  const declaredGlobalNames = new Set<string>();

  const explicitPath = opts.configPath?.trim();
  const envPath = (process.env.OSMAT_MCP_CONFIG ?? '').trim();
  const homeDir = opts.osmatHomeDir?.trim();
  const effectiveHomeDir = homeDir || resolveDefaultOsmatHomeDir();
  let baseFile = '';
  let baseSource: LocalMcpConfigSource = 'home';
  if (explicitPath) {
    baseFile = explicitPath;
    baseSource = 'env';
  } else if (envPath) {
    baseFile = envPath;
    baseSource = 'env';
  } else {
    baseFile = join(effectiveHomeDir, 'mcp.json');
    baseSource = 'home';
  }
  if (baseFile) mergeMcpConfigLayer(merged, baseFile, baseSource, undefined, false, declaredGlobalNames);
  const canonicalHomeDir = canonicalizePath(effectiveHomeDir);
  const canonicalBaseFile = baseFile ? canonicalizePath(baseFile) : '';
  const baseFileSignatures = Array.from(merged.values(), (s) => buildMcpServerSignature(s));

  const wsRoot = opts.workspaceRoot?.trim();
  const safeWs = wsRoot ? resolveSafeWorkspaceMcpConfigPath(wsRoot) : null;
  const projectFile = safeWs?.ok && safeWs.exists ? safeWs.configPath : '';
  const canonicalProjectFile = wsRoot ? canonicalizeWorkspaceMcpConfigPath(wsRoot) : '';
  const hasDistinctProjectFile = Boolean(projectFile && (!canonicalBaseFile || canonicalProjectFile !== canonicalBaseFile));
  if (hasDistinctProjectFile && isProjectMcpApproved(wsRoot, effectiveHomeDir)) {
    mergeMcpConfigLayer(merged, projectFile, 'project', wsRoot, opts.allowProjectOverride === true, declaredGlobalNames);
  }

  const servers = Array.from(merged.values());
  const baseSignatures: string[] = [];
  const projectSignatures: string[] = [];
  for (const s of servers) {
    const sig = buildMcpServerSignature(s);
    if (s.source === 'project') projectSignatures.push(sig);
    else baseSignatures.push(sig);
  }
  const ownerId = opts.ownerId?.trim() || undefined;
  const scopeKey = ownerId
    ? JSON.stringify([ownerId, canonicalHomeDir, canonicalBaseFile, canonicalProjectFile])
    : JSON.stringify([canonicalHomeDir, canonicalBaseFile, canonicalProjectFile]);
  const distinctCanonicalProjectFile =
    canonicalProjectFile && (!canonicalBaseFile || canonicalProjectFile !== canonicalBaseFile)
      ? canonicalProjectFile
      : '';
  const projectFileHash = distinctCanonicalProjectFile ? (computeProjectMcpConfigHash(wsRoot) ?? '') : '';
  reconcileMcpPoolScope(scopeKey, [...baseSignatures, ...projectSignatures], {
    ...(ownerId ? { ownerId } : {}),
    homeDir: canonicalHomeDir,
    baseFile: canonicalBaseFile,
    projectFile: distinctCanonicalProjectFile,
    projectFileHash,
    baseFileSignatures,
    baseSignatures,
    projectSignatures,
  });
  return servers;
}

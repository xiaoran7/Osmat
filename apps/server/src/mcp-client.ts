/**
 * Osmat Local MCP Client (`mcp-client.ts`):
 * Standard `mcpServers` JSON loader (`~/.Osmat/mcp.json` or `OSMAT_MCP_CONFIG`) supporting
 * both local `stdio` JSON-RPC 2.0 servers (`windowsHide: true`, bounded timeout & tree cleanup)
 * and remote Streamable HTTP MCP servers (`application/json` & `text/event-stream`).
 *
 * Author: Tanner
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WireToolSchema } from '@osmat/protocol';
import {
  acquireStdioConnection,
  armHttpSessionIdleTimer,
  buildMcpServerSignature,
  configureLocalMcpPool,
  deleteHttpSessionEntry,
  disposeLocalMcpPool,
  getHttpSessionPool,
  getLocalMcpPoolStats,
  setHttpSessionEntry,
  type CachedHttpSession,
  type McpInvokeResult,
} from './mcp-pool.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { createProxyAwareServerFetch } from './outbound-http.js';

export { configureLocalMcpPool, disposeLocalMcpPool, getLocalMcpPoolStats };

export interface LocalMcpServerConfig {
  name: string;
  transport: 'stdio' | 'http';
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

const DEFAULT_MCP_TIMEOUT_MS = 25_000;
const MAX_MCP_TIMEOUT_MS = 60_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function toStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveLocalMcpConfigPath(homeDirOverride?: string): string {
  const envPath = (process.env.OSMAT_MCP_CONFIG ?? '').trim();
  if (envPath) return envPath;
  return join(homeDirOverride?.trim() || resolveDefaultOsmatHomeDir(), 'mcp.json');
}

export function loadLocalMcpServers(configPathOverride?: string): LocalMcpServerConfig[] {
  const filePath = configPathOverride ?? resolveLocalMcpConfigPath();
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return [];
    const mapRaw = isPlainRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
    const servers: LocalMcpServerConfig[] = [];
    for (const [rawName, val] of Object.entries(mapRaw)) {
      const name = rawName.trim();
      if (!name || !isPlainRecord(val) || val.disabled === true || val.enabled === false) continue;
      const command = typeof val.command === 'string' ? val.command.trim() : '';
      const url = typeof val.url === 'string' ? val.url.trim() : '';
      const timeoutMs =
        typeof val.timeoutMs === 'number' && Number.isFinite(val.timeoutMs)
          ? Math.max(2_000, Math.min(MAX_MCP_TIMEOUT_MS, Math.round(val.timeoutMs)))
          : DEFAULT_MCP_TIMEOUT_MS;
      if (command) {
        const args = Array.isArray(val.args) ? val.args.filter((a): a is string => typeof a === 'string') : [];
        servers.push({
          name,
          transport: 'stdio',
          command,
          args,
          env: toStringRecord(val.env),
          cwd: typeof val.cwd === 'string' && val.cwd.trim() ? val.cwd.trim() : undefined,
          timeoutMs,
        });
      } else if (/^https?:\/\//i.test(url)) {
        servers.push({
          name,
          transport: 'http',
          url,
          headers: toStringRecord(val.headers),
          timeoutMs,
        });
      }
    }
    return servers;
  } catch {
    return [];
  }
}

function extractMcpTextContent(result: unknown): string {
  if (!isPlainRecord(result)) return JSON.stringify(result ?? null);
  const content = result.content;
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (!isPlainRecord(item)) return String(item ?? '');
        if (typeof item.text === 'string') return item.text;
        return JSON.stringify(item);
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n');
  }
  return JSON.stringify(result);
}

function parseSseJsonRpcMessages(rawSse: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const block of rawSse.split(/\r?\n\r?\n/)) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (isPlainRecord(parsed)) out.push(parsed);
    } catch { /* ignore non-JSON SSE frames */ }
  }
  return out;
}

async function invokeStdioMcp(
  cfg: LocalMcpServerConfig,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<McpInvokeResult> {
  if (!cfg.command) return { ok: false, error: 'Missing stdio MCP command.' };
  if (signal?.aborted) return { ok: false, error: 'MCP stdio request aborted.' };
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const conn = acquireStdioConnection(cfg);
  return conn.call(method, params, timeoutMs, signal);
}

async function invokeHttpMcp(
  cfg: LocalMcpServerConfig,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<McpInvokeResult> {
  if (!cfg.url) return { ok: false, error: 'Missing HTTP MCP url.' };
  const fn = createProxyAwareServerFetch(fetchImpl);
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(cfg.headers ?? {}),
  };

  const postRpc = async (
    payload: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ ok: boolean; status?: number; msg?: Record<string, unknown>; sessionId?: string; error?: string }> => {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const mergedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
    const headers = sessionId ? { ...baseHeaders, 'mcp-session-id': sessionId } : baseHeaders;
    const res = await fn(cfg.url!, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: mergedSig,
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, status: res.status, error: `HTTP ${res.status}: Redirect blocked for MCP server "${cfg.name}".` };
    }
    const nextSessionId = res.headers.get('mcp-session-id') || sessionId;
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}: ${text.trim().slice(0, 300) || res.statusText}` };
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    if (ct.includes('text/event-stream')) {
      const msgs = parseSseJsonRpcMessages(text);
      const target = msgs.find((m) => m.id === payload.id) ?? msgs[msgs.length - 1];
      return target
        ? { ok: true, status: res.status, msg: target, sessionId: nextSessionId }
        : { ok: false, status: res.status, error: 'Empty SSE MCP response.' };
    }
    if (!text.trim()) return { ok: true, status: res.status, sessionId: nextSessionId };
    const parsed = JSON.parse(text);
    return isPlainRecord(parsed)
      ? { ok: true, status: res.status, msg: parsed, sessionId: nextSessionId }
      : { ok: false, status: res.status, error: 'Malformed JSON-RPC response from HTTP MCP server.' };
  };

  const pool = getHttpSessionPool(fetchImpl);
  const key = buildMcpServerSignature(cfg);

  const initializeSession = (): Promise<{ ok: boolean; session?: CachedHttpSession; error?: string }> => {
    const existing = pool.inFlightInit.get(key);
    if (existing) return existing;
    const task = (async () => {
      const init = await postRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'osmat', version: '2.6.8' } },
      });
      if (!init.ok) return { ok: false, error: init.error };
      if (init.msg && isPlainRecord(init.msg.error)) {
        return { ok: false, error: String(init.msg.error.message ?? JSON.stringify(init.msg.error)) };
      }
      const session = setHttpSessionEntry(pool.sessions, key, init.sessionId);
      return { ok: true, session };
    })().finally(() => {
      if (pool.inFlightInit.get(key) === task) pool.inFlightInit.delete(key);
    });
    pool.inFlightInit.set(key, task);
    return task;
  };

  const finalizeCall = (call: { ok: boolean; msg?: Record<string, unknown>; error?: string }): McpInvokeResult => {
    if (!call.ok) return { ok: false, error: call.error };
    if (call.msg && isPlainRecord(call.msg.error)) {
      return { ok: false, error: String(call.msg.error.message ?? JSON.stringify(call.msg.error)) };
    }
    const result = call.msg?.result;
    const isToolErr = isPlainRecord(result) && result.isError === true;
    return { ok: !isToolErr, result, ...(isToolErr ? { error: extractMcpTextContent(result) } : {}) };
  };

  try {
    let session = pool.sessions.get(key);
    let usedWarmSession = false;
    if (session) {
      usedWarmSession = true;
      // Refresh LRU position and idle TTL.
      pool.sessions.delete(key);
      pool.sessions.set(key, session);
      armHttpSessionIdleTimer(pool.sessions, key, session);
    } else {
      const initRes = await initializeSession();
      if (!initRes.ok || !initRes.session) return { ok: false, error: initRes.error };
      session = initRes.session;
    }

    let call = await postRpc({ jsonrpc: '2.0', id: session.nextId++, method, params }, session.sessionId);
    if (!call.ok && (call.status === 400 || call.status === 404)) {
      deleteHttpSessionEntry(pool.sessions, key);
      if (usedWarmSession) {
        const reinit = await initializeSession();
        if (!reinit.ok || !reinit.session) return { ok: false, error: reinit.error };
        session = reinit.session;
        call = await postRpc({ jsonrpc: '2.0', id: session.nextId++, method, params }, session.sessionId);
        if (!call.ok && (call.status === 400 || call.status === 404)) {
          deleteHttpSessionEntry(pool.sessions, key);
        }
      }
    }
    if (call.ok && call.sessionId && pool.sessions.get(key) === session) {
      session.sessionId = call.sessionId;
      armHttpSessionIdleTimer(pool.sessions, key, session);
    }
    return finalizeCall(call);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function invokeLocalMcpServer(
  cfg: LocalMcpServerConfig,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  return cfg.transport === 'stdio'
    ? invokeStdioMcp(cfg, method, params, options?.signal)
    : invokeHttpMcp(cfg, method, params, options?.fetchImpl, options?.signal);
}

export function buildLocalMcpToolsRuntime(options?: {
  configPath?: string;
  servers?: LocalMcpServerConfig[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): {
  tools: WireToolSchema[];
  execute: (call: { name: string; input: Record<string, unknown> }) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;
} | null {
  const servers = options?.servers ?? loadLocalMcpServers(options?.configPath);
  if (servers.length === 0) return null;
  const byName = new Map(servers.map((s) => [s.name, s]));
  const names = servers.map((s) => s.name);

  const tools: WireToolSchema[] = [
    {
      name: 'local_mcp',
      description: `Invoke a configured local or Streamable HTTP MCP server (${names.join(', ')}). Use action="list_tools" to inspect tools, or action="call_tool" with tool and arguments.`,
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', enum: names, description: 'Configured MCP server name from ~/.Osmat/mcp.json.' },
          action: { type: 'string', enum: ['list_tools', 'call_tool'], description: 'list_tools or call_tool (default call_tool).' },
          tool: { type: 'string', description: 'MCP tool name when action=call_tool.' },
          arguments: { type: 'object', description: 'JSON object arguments for the MCP tool.' },
        },
        required: ['server'],
      },
    },
  ];

  const execute = async (call: { name: string; input: Record<string, unknown> }) => {
    if (call.name !== 'local_mcp') return null;
    const serverName = typeof call.input.server === 'string' ? call.input.server.trim() : '';
    const cfg = byName.get(serverName);
    if (!cfg) {
      return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: `Unknown MCP server "${serverName}". Available: ${names.join(', ')}` }) };
    }
    const action = typeof call.input.action === 'string' ? call.input.action.trim() : 'call_tool';
    if (action === 'list_tools') {
      const res = await invokeLocalMcpServer(cfg, 'tools/list', {}, { fetchImpl: options?.fetchImpl, signal: options?.signal });
      const rawTools = isPlainRecord(res.result) && Array.isArray(res.result.tools) ? res.result.tools : [];
      const compact: LocalMcpToolDescriptor[] = rawTools
        .filter(isPlainRecord)
        .slice(0, 60)
        .map((t) => ({
          name: String(t.name ?? ''),
          description: String(t.description ?? '').slice(0, 240),
          ...(isPlainRecord(t.inputSchema) ? { inputSchema: t.inputSchema } : {}),
        }));
      return {
        ok: res.ok,
        isError: !res.ok,
        content: JSON.stringify(res.ok ? { ok: true, server: cfg.name, transport: cfg.transport, tools: compact } : { ok: false, server: cfg.name, error: res.error }).slice(0, 16_000),
      };
    }
    const toolName = typeof call.input.tool === 'string' ? call.input.tool.trim() : '';
    if (!toolName) {
      return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: 'tool name is required for action=call_tool' }) };
    }
    const args = isPlainRecord(call.input.arguments) ? call.input.arguments : {};
    const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: toolName, arguments: args }, { fetchImpl: options?.fetchImpl, signal: options?.signal });
    return {
      ok: res.ok,
      isError: !res.ok,
      content: (res.ok ? extractMcpTextContent(res.result) : JSON.stringify({ ok: false, server: cfg.name, tool: toolName, error: res.error })).slice(0, 16_000),
    };
  };

  return { tools, execute };
}

/**
 * Osmat Local MCP Client (`mcp-client.ts`):
 * Layered `mcpServers` JSON loader (`OSMAT_MCP_CONFIG` / `<osmatHomeDir>/mcp.json` + `<workspaceRoot>/.Osmat/mcp.json`)
 * supporting persistent pooled or one-shot `stdio` JSON-RPC 2.0 servers (`windowsHide: true`, bounded timeout & tree cleanup)
 * and Streamable HTTP MCP servers (`application/json` & `text/event-stream`) with `notifications/initialized`,
 * cached `mcp-session-id` reuse, single-flight initialization, and bounded `DELETE` session teardown.
 *
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { WireToolSchema } from '@osmat/protocol';
import {
  acquireStdioConnection,
  armHttpSessionIdleTimer,
  buildMcpServerSignature,
  configureLocalMcpPool,
  deleteHttpSessionEntry,
  disposeLocalMcpPool,
  extractMcpTextContent,
  formatMcpRpcError,
  getHttpSessionPool,
  getHttpSignatureVersion,
  getLocalMcpPoolStats,
  isPlainRecord,
  normalizeMcpCallResponse,
  reconcileMcpPoolScope,
  setHttpSessionEntry,
  terminateMcpChildTree,
  type CachedHttpSession,
  type McpInvokeResult,
} from './mcp-pool.js';
import { isProjectMcpApproved, isSameCanonicalPath } from './mcp-trust.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { createProxyAwareServerFetch } from './outbound-http.js';

export { configureLocalMcpPool, disposeLocalMcpPool, getLocalMcpPoolStats };

export type LocalMcpConfigSource = 'env' | 'home' | 'project';

export interface LocalMcpLoadOptions {
  configPath?: string;
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  allowProjectOverride?: boolean;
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

const DEFAULT_MCP_TIMEOUT_MS = 25_000;
const MAX_MCP_TIMEOUT_MS = 60_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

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
    const projectPath = join(wsRoot, '.Osmat', 'mcp.json');
    if (existsSync(projectPath)) return projectPath;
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
): void {
  const mapRaw = readRawMcpServerEntries(filePath);
  if (!mapRaw) return;
  for (const [rawName, val] of Object.entries(mapRaw)) {
    const name = rawName.trim();
    if (!name || !isPlainRecord(val)) continue;
    if (source === 'project' && !allowProjectOverride && merged.has(name)) {
      continue;
    }
    if (val.disabled === true || val.enabled === false) {
      merged.delete(name);
      continue;
    }
    const parsed = parseSingleMcpServer(name, val, source, workspaceRoot);
    if (parsed) merged.set(name, parsed);
  }
}

export function loadLocalMcpServers(input?: string | LocalMcpLoadOptions): LocalMcpServerConfig[] {
  const opts: LocalMcpLoadOptions = typeof input === 'string' ? { configPath: input } : (input ?? {});
  const merged = new Map<string, LocalMcpServerConfig>();

  const explicitPath = opts.configPath?.trim();
  const envPath = (process.env.OSMAT_MCP_CONFIG ?? '').trim();
  const homeDir = opts.osmatHomeDir?.trim();
  let baseFile = '';
  let baseSource: LocalMcpConfigSource = 'home';
  if (explicitPath) {
    baseFile = explicitPath;
    baseSource = 'env';
  } else if (envPath) {
    baseFile = envPath;
    baseSource = 'env';
  } else if (homeDir) {
    baseFile = join(homeDir, 'mcp.json');
    baseSource = 'home';
  } else {
    baseFile = join(resolveDefaultOsmatHomeDir(), 'mcp.json');
    baseSource = 'home';
  }
  if (baseFile) mergeMcpConfigLayer(merged, baseFile, baseSource);
  const resolvedBaseFile = baseFile ? resolve(baseFile) : '';
  const baseFileSignatures = Array.from(merged.values(), (s) => buildMcpServerSignature(s));

  const wsRoot = opts.workspaceRoot?.trim();
  const projectFile = wsRoot ? join(wsRoot, '.Osmat', 'mcp.json') : '';
  const hasDistinctProjectFile = Boolean(projectFile && (!baseFile || !isSameCanonicalPath(projectFile, resolvedBaseFile)));
  if (hasDistinctProjectFile && isProjectMcpApproved(wsRoot, homeDir)) {
    mergeMcpConfigLayer(merged, projectFile, 'project', wsRoot, opts.allowProjectOverride === true);
  }

  const servers = Array.from(merged.values());
  const baseSignatures: string[] = [];
  const projectSignatures: string[] = [];
  for (const s of servers) {
    const sig = buildMcpServerSignature(s);
    if (s.source === 'project') projectSignatures.push(sig);
    else baseSignatures.push(sig);
  }
  const scopeKey = JSON.stringify([resolvedBaseFile, projectFile ? resolve(projectFile) : '']);
  reconcileMcpPoolScope(scopeKey, [...baseSignatures, ...projectSignatures], {
    baseFile: resolvedBaseFile,
    baseFileSignatures,
    baseSignatures,
    projectSignatures,
  });
  return servers;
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

async function invokeOneShotStdioMcp(
  cfg: LocalMcpServerConfig,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<McpInvokeResult> {
  if (!cfg.command) return { ok: false, error: 'Missing stdio MCP command.' };
  if (signal?.aborted) return { ok: false, error: 'MCP stdio request aborted.' };
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  return new Promise((resolveDone) => {
    let settled = false;
    const child = spawn(cfg.command!, cfg.args ?? [], {
      cwd: cfg.cwd,
      env: cfg.env ? { ...process.env, ...cfg.env } : process.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrTail = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      terminateMcpChildTree(child);
    };
    const finish = (res: McpInvokeResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveDone(res);
    };
    const onAbort = () => finish({ ok: false, error: 'MCP stdio request aborted.' });
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      finish({ ok: false, error: `MCP stdio server "${cfg.name}" timed out after ${timeoutMs}ms.` });
    }, timeoutMs);
    timer.unref?.();

    const sendFrame = (obj: Record<string, unknown>): boolean => {
      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        finish({ ok: false, error: `Failed to write to MCP stdio server "${cfg.name}".` });
        return false;
      }
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
        return true;
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
        return false;
      }
    };
    const requestRpc = (id: number, rpcMethod: string, rpcParams: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((res) => {
        pending.set(id, res);
        if (!sendFrame({ jsonrpc: '2.0', id, method: rpcMethod, params: rpcParams })) {
          pending.delete(id);
        }
      });

    const dispatchStdoutLine = (line: string) => {
      if (!line.startsWith('{')) return;
      try {
        const msg = JSON.parse(line);
        if (isPlainRecord(msg) && typeof msg.id === 'number') {
          const handler = pending.get(msg.id);
          if (handler) {
            pending.delete(msg.id);
            handler(msg);
          }
        }
      } catch { /* ignore log lines on stdout */ }
    };
    const consumeStdout = (text: string, flushRemainder: boolean) => {
      if (text) stdoutBuf += text;
      let nl = stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        dispatchStdoutLine(line);
        nl = stdoutBuf.indexOf('\n');
      }
      if (flushRemainder && stdoutBuf.length > 0) {
        const line = stdoutBuf.trim();
        stdoutBuf = '';
        dispatchStdoutLine(line);
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => consumeStdout(stdoutDecoder.write(chunk), false));
    child.stdout?.on('end', () => consumeStdout(stdoutDecoder.end(), true));
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      if (text) stderrTail = `${stderrTail}${text}`.slice(-2000);
    });
    child.stderr?.on('end', () => {
      const tail = stderrDecoder.end();
      if (tail) stderrTail = `${stderrTail}${tail}`.slice(-2000);
    });
    child.stdin?.on('error', (err) => {
      finish({ ok: false, error: `MCP stdio stdin error for "${cfg.name}": ${err.message}` });
    });
    child.stdout?.on('error', (err) => {
      finish({ ok: false, error: `MCP stdio stdout error for "${cfg.name}": ${err.message}` });
    });
    child.once('error', (err) => finish({ ok: false, error: `Failed to spawn MCP server "${cfg.name}": ${err.message}` }));
    child.once('close', (code) => {
      if (!settled) {
        finish({ ok: false, error: `MCP stdio server "${cfg.name}" exited early (code=${code ?? -1})${stderrTail ? `: ${stderrTail.trim().slice(0, 300)}` : ''}` });
      }
    });

    void (async () => {
      try {
        const initRes = await requestRpc(1, 'initialize', {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'osmat', version: '2.6.8' },
        });
        if (isPlainRecord(initRes.error)) {
          finish({ ok: false, error: formatMcpRpcError(initRes.error, 'MCP initialize failed') });
          return;
        }
        if (!sendFrame({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })) return;
        const callRes = await requestRpc(2, method, params);
        finish(normalizeMcpCallResponse(callRes));
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
}

async function invokeStdioMcp(
  cfg: LocalMcpServerConfig,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  signal?: AbortSignal,
  pooled = true,
): Promise<McpInvokeResult> {
  if (!cfg.command) return { ok: false, error: 'Missing stdio MCP command.' };
  if (signal?.aborted) return { ok: false, error: 'MCP stdio request aborted.' };
  if (!pooled) return invokeOneShotStdioMcp(cfg, method, params, signal);
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const conn = acquireStdioConnection(cfg);
  return conn.call(method, params, timeoutMs, signal);
}

function mergeHttpHeaders(...layers: Array<Record<string, string> | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      const normalized = key.trim().toLowerCase();
      if (normalized) merged[normalized] = value;
    }
  }
  return merged;
}

async function sendBoundedHttpSessionDelete(
  fn: typeof fetch,
  url: string,
  baseHeaders: Record<string, string> | undefined,
  sessionId: string,
  timeoutMs: number,
): Promise<void> {
  const teardownTimeoutMs = Math.min(timeoutMs, 3_000);
  const teardownHeaders = mergeHttpHeaders(baseHeaders, { 'mcp-session-id': sessionId });
  try {
    const delRes = await fn(url, {
      method: 'DELETE',
      headers: teardownHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(teardownTimeoutMs),
    });
    await delRes.body?.cancel().catch(() => undefined);
  } catch {
    /* best-effort bounded session teardown */
  }
}

function awaitWithCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('MCP HTTP request aborted.'));
  return new Promise<T>((resolveOut, rejectOut) => {
    const onAbort = () => rejectOut(new Error('MCP HTTP request aborted.'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolveOut(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        rejectOut(err);
      },
    );
  });
}

async function invokeHttpMcp(
  cfg: LocalMcpServerConfig,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown>,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
  pooled = true,
): Promise<McpInvokeResult> {
  if (!cfg.url) return { ok: false, error: 'Missing HTTP MCP url.' };
  if (signal?.aborted) return { ok: false, error: 'MCP HTTP request aborted.' };
  const fn = createProxyAwareServerFetch(fetchImpl);
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const baseHeaders = mergeHttpHeaders(
    {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    cfg.headers,
  );

  const postRpc = async (
    payload: Record<string, unknown>,
    sessionId?: string,
    callSignal?: AbortSignal,
  ): Promise<{ ok: boolean; status?: number; msg?: Record<string, unknown>; sessionId?: string; error?: string }> => {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const mergedSig = callSignal ? AbortSignal.any([callSignal, timeoutSig]) : timeoutSig;
    const headers = sessionId ? mergeHttpHeaders(baseHeaders, { 'mcp-session-id': sessionId }) : baseHeaders;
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
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: `HTTP ${res.status}: ${errText.trim().slice(0, 300) || res.statusText}` };
    }
    const text = await res.text();
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    const isNotification = payload.id === undefined;
    if (ct.includes('text/event-stream')) {
      if (isNotification) return { ok: true, status: res.status, sessionId: nextSessionId };
      const msgs = parseSseJsonRpcMessages(text);
      const target = msgs.find((m) => m.id === payload.id);
      if (target) return { ok: true, status: res.status, msg: target, sessionId: nextSessionId };
      return {
        ok: false,
        status: res.status,
        error: msgs.length > 0 ? 'Missing matching JSON-RPC response ID in SSE MCP stream.' : 'Empty SSE MCP response.',
      };
    }
    if (!text.trim()) {
      return isNotification
        ? { ok: true, status: res.status, sessionId: nextSessionId }
        : { ok: false, status: res.status, error: 'Empty HTTP MCP response.' };
    }
    const parsed = JSON.parse(text);
    return isPlainRecord(parsed)
      ? { ok: true, status: res.status, msg: parsed, sessionId: nextSessionId }
      : { ok: false, status: res.status, error: 'Malformed JSON-RPC response from HTTP MCP server.' };
  };

  const finalizeCall = (call: { ok: boolean; msg?: Record<string, unknown>; error?: string }): McpInvokeResult => {
    if (!call.ok) return { ok: false, error: call.error };
    if (!call.msg) {
      return { ok: false, error: 'Missing JSON-RPC response payload from HTTP MCP server.' };
    }
    if (!isPlainRecord(call.msg.error) && !Object.prototype.hasOwnProperty.call(call.msg, 'result')) {
      return { ok: false, error: 'Malformed JSON-RPC response from HTTP MCP server: missing result.' };
    }
    return normalizeMcpCallResponse(call.msg);
  };

  if (!pooled) {
    let activeSessionId: string | undefined;
    try {
      const init = await postRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'osmat', version: '2.6.8' } },
      }, undefined, signal);
      if (init.sessionId) activeSessionId = init.sessionId;
      if (!init.ok) return { ok: false, error: init.error };
      if (init.msg && isPlainRecord(init.msg.error)) {
        return { ok: false, error: formatMcpRpcError(init.msg.error) };
      }
      const initialized = await postRpc(
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        activeSessionId,
        signal,
      );
      if (initialized.sessionId) activeSessionId = initialized.sessionId;
      if (!initialized.ok) return { ok: false, error: initialized.error };
      const call = await postRpc({ jsonrpc: '2.0', id: 2, method, params }, activeSessionId, signal);
      if (call.sessionId) activeSessionId = call.sessionId;
      return finalizeCall(call);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (activeSessionId) {
        await sendBoundedHttpSessionDelete(fn, cfg.url!, cfg.headers, activeSessionId, timeoutMs);
      }
    }
  }

  const pool = getHttpSessionPool(fetchImpl);
  const key = buildMcpServerSignature(cfg);
  const startEpoch = pool.epoch;
  const startSigVersion = getHttpSignatureVersion(pool, key);
  const isCallInvalidated = (): boolean =>
    pool.epoch !== startEpoch || getHttpSignatureVersion(pool, key) !== startSigVersion;
  const teardown = (sid: string) => {
    void sendBoundedHttpSessionDelete(fn, cfg.url!, cfg.headers, sid, timeoutMs);
  };

  // Single-flight HTTP initialization decoupled from any individual caller's AbortSignal.
  const initializeSession = (): Promise<{ ok: boolean; session?: CachedHttpSession; error?: string }> => {
    if (isCallInvalidated()) {
      return Promise.resolve({ ok: false, error: `MCP HTTP session invalidated for "${cfg.name}".` });
    }
    const existing = pool.inFlightInit.get(key);
    if (existing) return existing;
    const initEpoch = pool.epoch;
    const initSigVersion = getHttpSignatureVersion(pool, key);
    let task!: Promise<{ ok: boolean; session?: CachedHttpSession; error?: string }>;
    task = (async () => {
      let activeSessionId: string | undefined;
      try {
        const init = await postRpc({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'osmat', version: '2.6.8' } },
        });
        if (init.sessionId) activeSessionId = init.sessionId;
        if (!init.ok) return { ok: false, error: init.error };
        if (init.msg && isPlainRecord(init.msg.error)) {
          if (activeSessionId) teardown(activeSessionId);
          return { ok: false, error: formatMcpRpcError(init.msg.error) };
        }
        const initialized = await postRpc(
          { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
          activeSessionId,
        );
        if (initialized.sessionId) activeSessionId = initialized.sessionId;
        if (!initialized.ok) {
          if (activeSessionId) teardown(activeSessionId);
          return { ok: false, error: initialized.error };
        }
        if (
          pool.epoch !== initEpoch ||
          getHttpSignatureVersion(pool, key) !== initSigVersion ||
          pool.inFlightInit.get(key) !== task
        ) {
          if (activeSessionId) teardown(activeSessionId);
          return { ok: false, error: `MCP HTTP session invalidated during initialization for "${cfg.name}".` };
        }
        const session = setHttpSessionEntry(pool.sessions, key, activeSessionId, teardown);
        return { ok: true, session };
      } catch (err) {
        if (activeSessionId) teardown(activeSessionId);
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    })().finally(() => {
      if (pool.inFlightInit.get(key) === task) pool.inFlightInit.delete(key);
    });
    pool.inFlightInit.set(key, task);
    return task;
  };

  try {
    let session = pool.sessions.get(key);
    let usedWarmSession = false;
    if (session) {
      usedWarmSession = true;
      pool.sessions.delete(key);
      pool.sessions.set(key, session);
      armHttpSessionIdleTimer(pool.sessions, key, session);
    } else {
      const initRes = await awaitWithCallerAbort(initializeSession(), signal);
      if (!initRes.ok || !initRes.session) return { ok: false, error: initRes.error };
      session = initRes.session;
    }

    const sentSessionId = session.sessionId;
    let call = await postRpc({ jsonrpc: '2.0', id: session.nextId++, method, params }, sentSessionId, signal);
    // Streamable HTTP spec: HTTP 404 when a session ID was sent means the session expired.
    // Never retry non-idempotent tools/call on HTTP 400 (bad request / validation / double-write risk).
    if (!call.ok && call.status === 404 && sentSessionId) {
      if (pool.sessions.get(key) === session) {
        deleteHttpSessionEntry(pool.sessions, key, false);
      }
      if (usedWarmSession && !isCallInvalidated()) {
        const replacement = pool.sessions.get(key);
        if (replacement && replacement !== session) {
          session = replacement;
          pool.sessions.delete(key);
          pool.sessions.set(key, session);
          armHttpSessionIdleTimer(pool.sessions, key, session);
        } else {
          const reinit = await awaitWithCallerAbort(initializeSession(), signal);
          if (!reinit.ok || !reinit.session) return { ok: false, error: reinit.error };
          if (isCallInvalidated()) {
            return { ok: false, error: `MCP HTTP session invalidated for "${cfg.name}".` };
          }
          session = reinit.session;
        }
        call = await postRpc({ jsonrpc: '2.0', id: session.nextId++, method, params }, session.sessionId, signal);
        if (!call.ok && call.status === 404 && session.sessionId && pool.sessions.get(key) === session) {
          deleteHttpSessionEntry(pool.sessions, key, false);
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
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal; pooled?: boolean },
): Promise<McpInvokeResult> {
  const pooled = options?.pooled !== false;
  return cfg.transport === 'stdio'
    ? invokeStdioMcp(cfg, method, params, options?.signal, pooled)
    : invokeHttpMcp(cfg, method, params, options?.fetchImpl, options?.signal, pooled);
}

export function buildLocalMcpToolsRuntime(options?: {
  configPath?: string;
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  servers?: LocalMcpServerConfig[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  pooled?: boolean;
}): {
  runtimeId: string;
  tools: WireToolSchema[];
  execute: (call: { name: string; input: Record<string, unknown> }) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;
} | null {
  const servers = options?.servers ?? loadLocalMcpServers({
    configPath: options?.configPath,
    osmatHomeDir: options?.osmatHomeDir,
    workspaceRoot: options?.workspaceRoot,
  });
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
          server: { type: 'string', enum: names, description: 'Configured MCP server name.' },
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
      const res = await invokeLocalMcpServer(cfg, 'tools/list', {}, {
        fetchImpl: options?.fetchImpl,
        signal: options?.signal,
        pooled: options?.pooled,
      });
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
        content: JSON.stringify(
          res.ok
            ? { ok: true, server: cfg.name, ...(cfg.source ? { source: cfg.source } : {}), transport: cfg.transport, tools: compact }
            : { ok: false, server: cfg.name, ...(cfg.source ? { source: cfg.source } : {}), error: res.error },
        ).slice(0, 16_000),
      };
    }
    const toolName = typeof call.input.tool === 'string' ? call.input.tool.trim() : '';
    if (!toolName) {
      return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: 'tool name is required for action=call_tool' }) };
    }
    const args = isPlainRecord(call.input.arguments) ? call.input.arguments : {};
    const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: toolName, arguments: args }, {
      fetchImpl: options?.fetchImpl,
      signal: options?.signal,
      pooled: options?.pooled,
    });
    return {
      ok: res.ok,
      isError: !res.ok,
      content: (res.ok ? extractMcpTextContent(res.result) : JSON.stringify({ ok: false, server: cfg.name, tool: toolName, error: res.error })).slice(0, 16_000),
    };
  };

  return { runtimeId: 'local_mcp', tools, execute };
}

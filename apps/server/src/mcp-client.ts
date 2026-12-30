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
import { StringDecoder } from 'node:string_decoder';
import type { WireToolSchema } from '@osmat/protocol';
import {
  DEFAULT_MCP_TIMEOUT_MS,
  loadLocalMcpServers,
  resolveLocalMcpConfigPath,
  type LocalMcpConfigSource,
  type LocalMcpLoadOptions,
  type LocalMcpServerConfig,
  type LocalMcpToolDescriptor,
} from './mcp-config.js';
import {
  acquireStdioConnection,
  armHttpSessionIdleTimer,
  attachStdioJsonRpcReader,
  buildMcpServerSignature,
  configureLocalMcpPool,
  deleteHttpSessionEntry,
  disposeLocalMcpPool,
  extractMcpTextContent,
  getHttpSessionPool,
  getHttpSignatureVersion,
  getLocalMcpPoolStats,
  isPlainRecord,
  normalizeMcpCallResponse,
  parseSseJsonRpcMessages,
  registerMcpPoolOwnerSignatures,
  releaseMcpPoolOwner,
  releaseMcpPoolOwnerSignature,
  setHttpSessionEntry,
  terminateMcpChildTree,
  validateMcpInitializeResponse,
  type CachedHttpSession,
  type McpInvokeResult,
} from './mcp-pool.js';
import { readSseJsonRpcResponse } from './mcp-sse.js';
import { isProjectMcpApproved } from './mcp-trust.js';
import { createProxyAwareServerFetch } from './outbound-http.js';

export {
  configureLocalMcpPool,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  loadLocalMcpServers,
  releaseMcpPoolOwner,
  resolveLocalMcpConfigPath,
};

export type { LocalMcpConfigSource, LocalMcpLoadOptions, LocalMcpServerConfig, LocalMcpToolDescriptor };

const MCP_PROTOCOL_VERSION = '2025-03-26';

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

    let stderrTail = '';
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

    attachStdioJsonRpcReader(child.stdout, (msg) => {
      const handler = pending.get(msg.id);
      if (handler) {
        pending.delete(msg.id);
        handler(msg);
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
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
        const initError = validateMcpInitializeResponse(initRes);
        if (initError) {
          finish({ ok: false, error: initError });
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
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    const isNotification = payload.id === undefined;
    if (ct.includes('text/event-stream')) {
      if (isNotification) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: true, status: res.status, sessionId: nextSessionId };
      }
      const sse = await readSseJsonRpcResponse(res, typeof payload.id === 'number' ? payload.id : undefined);
      return sse.ok
        ? { ok: true, status: res.status, msg: sse.msg, sessionId: nextSessionId }
        : { ok: false, status: res.status, error: sse.error };
    }
    const text = await res.text();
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
      const initError = validateMcpInitializeResponse(init.msg);
      if (initError) return { ok: false, error: initError };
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
        const initError = validateMcpInitializeResponse(init.msg);
        if (initError) {
          if (activeSessionId) teardown(activeSessionId);
          return { ok: false, error: initError };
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
  ownerId?: string;
}): {
  runtimeId: string;
  tools: WireToolSchema[];
  execute: (call: { name: string; input: Record<string, unknown> }) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;
} | null {
  const ownerId = options?.ownerId?.trim() || undefined;
  const loadOptions: LocalMcpLoadOptions = {
    configPath: options?.configPath,
    osmatHomeDir: options?.osmatHomeDir,
    workspaceRoot: options?.workspaceRoot,
    ownerId,
  };
  const hasExplicitServers = options?.servers !== undefined;
  const servers = options?.servers ?? loadLocalMcpServers(loadOptions);
  if (servers.length === 0) return null;
  if (ownerId && options?.servers && options?.pooled !== false) {
    registerMcpPoolOwnerSignatures(ownerId, servers.map((s) => buildMcpServerSignature(s)));
  }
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
    const initialCfg = byName.get(serverName);
    if (!initialCfg) {
      return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: `Unknown MCP server "${serverName}". Available: ${names.join(', ')}` }) };
    }
    if (initialCfg.source === 'project' && !isProjectMcpApproved(options?.workspaceRoot, options?.osmatHomeDir)) {
      if (!hasExplicitServers) {
        loadLocalMcpServers(loadOptions);
      } else if (ownerId) {
        releaseMcpPoolOwnerSignature(ownerId, buildMcpServerSignature(initialCfg));
      }
      return {
        ok: false,
        isError: true,
        content: JSON.stringify({
          ok: false,
          server: initialCfg.name,
          source: initialCfg.source,
          code: 'workspace_mcp_unapproved',
          error: `Workspace MCP server "${initialCfg.name}" is blocked because workspace MCP trust was revoked or .Osmat/mcp.json changed. Re-approve workspace MCP trust to resume.`,
        }),
      };
    }
    let cfg = initialCfg;
    if (!hasExplicitServers) {
      const liveCfg = loadLocalMcpServers(loadOptions).find((s) => s.name === initialCfg.name);
      if (!liveCfg) {
        return {
          ok: false,
          isError: true,
          content: JSON.stringify({
            ok: false,
            server: initialCfg.name,
            ...(initialCfg.source ? { source: initialCfg.source } : {}),
            code: 'mcp_server_disabled',
            error: `MCP server "${initialCfg.name}" is disabled or removed in live configuration.`,
          }),
        };
      }
      cfg = liveCfg;
      byName.set(liveCfg.name, liveCfg);
    }
    const action = typeof call.input.action === 'string' ? call.input.action.trim() : 'call_tool';
    if (ownerId && options?.pooled !== false) {
      registerMcpPoolOwnerSignatures(ownerId, [buildMcpServerSignature(cfg)]);
    }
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

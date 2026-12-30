/**
 * Osmat ACP Plugin Auto-Registration & Loopback Runtime Descriptor (`osmat-acp-plugin-bridge.ts`).
 * Registers Osmat Desktop as a first-class ACP v1.0 Agent plugin inside `osmat-runner`'s
 * PluginStore (`~/.agenthub/plugins/installed/osmat/`), enabling dual-role execution:
 *   - Osmat acts as a Runner host (`osmat-runner`) managing Codex / Claude / Antigravity / Osmat
 *   - Osmat acts as a launchable & discoverable Agent inside `osmat-runner` (local + cloud-synced)
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildAcpBridgeHubErrorSnippet,
  buildAcpBridgeSessionFetchSnippet,
  buildAcpBridgeStreamHelpersSnippet,
} from './acp-bridge-stream-helpers.js';
import { buildAcpBridgeRedactionSnippet } from './acp-memory-redaction.js';
import {
  buildAcpBridgeExternalCancelSnippet,
  buildAcpBridgeHistoryFilterSnippet,
  buildAcpBridgeHubDiscoverySnippet,
  buildAcpBridgePromptSnippet,
} from './acp-session-helpers.js';
import { buildAcpBridgeLiveBufferSnippet } from './osmat-acp-bridge-live-buffer.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';

export interface OsmatAcpPluginInstallOptions {
  version: string;
  dataDir?: string | null;
  pluginRoot?: string;
}

export interface OsmatAcpPluginInstallResult {
  installed: boolean;
  updated: boolean;
  pluginDir: string;
  stateFile: string;
  reason?: string;
}

export interface LocalHubRuntimeInfo {
  url: string;
  pid: number;
  version: string;
  token?: string;
  updatedAt: string;
}

export function resolveAgentHubPluginsRoot(overrideDir?: string): string {
  if (overrideDir?.trim()) return resolve(overrideDir.trim());
  const fromEnv = process.env.AGENTHUB_PLUGINS_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(homedir(), '.agenthub', 'plugins');
}

export function writeLocalHubRuntimeFile(
  dataDir: string | null | undefined,
  info: Omit<LocalHubRuntimeInfo, 'updatedAt'>,
): string | null {
  if (!dataDir?.trim()) return null;
  const target = join(resolve(dataDir.trim()), 'local-hub-runtime.json');
  try {
    mkdirSync(resolve(dataDir.trim()), { recursive: true, mode: 0o700 });
    const payload: LocalHubRuntimeInfo = {
      url: info.url.replace(/\/+$/, ''),
      pid: info.pid,
      version: info.version,
      ...(info.token?.trim() ? { token: info.token.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeAtomicUtf8Sync(target, `${JSON.stringify(payload, null, 2)}\n`, true);
    return target;
  } catch {
    return null;
  }
}

export function removeLocalHubRuntimeFile(dataDir: string | null | undefined, expectedPid = process.pid): void {
  if (!dataDir?.trim()) return;
  const target = join(resolve(dataDir.trim()), 'local-hub-runtime.json');
  try {
    if (!existsSync(target)) return;
    const raw = JSON.parse(readFileSync(target, 'utf8')) as { pid?: number };
    if (typeof raw?.pid === 'number' && raw.pid !== expectedPid) return;
    rmSync(target, { force: true });
  } catch {
    /* ignore cleanup error */
  }
}

export function buildOsmatPluginManifest(version: string): Record<string, unknown> {
  return {
    schema_version: 1,
    id: 'osmat',
    name: 'Osmat',
    display_name: 'Osmat',
    version,
    category: 'agent',
    description: 'Osmat Adaptive Harness desktop agent bridged through local osmat-hub.',
    author: 'Tanner',
    session_prefix: 'osmat_',
    session_prefixes: ['osmat_', 'sess_'],
    aliases: ['osmat-agent', 'osmat_agent'],
    capabilities: {
      discover: true,
      launch: true,
      resume: true,
      models: true,
      history: true,
      approvals: false,
    },
    runtime: {
      protocol: 'acp',
      command: 'node',
      args: ['index.mjs'],
      binary_hints: [],
      env: {},
    },
  };
}

/**
 * Pure Node.js built-in ESM ACP v1.0 bridge executed by `osmat-runner`.
 * Zero external dependencies; authenticates to loopback `osmat-hub` via env or `0600` runtime file.
 */
export function buildOsmatAcpBridgeScript(version: string, defaultDataDir: string): string {
  const safeDataDir = JSON.stringify(defaultDataDir);
  const safeVersion = JSON.stringify(version);
  return `// Osmat Built-in ACP v1.0 Bridge for osmat-runner (Author: Tanner)
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = ${safeVersion};
const DEFAULT_DATA_DIR = ${safeDataDir};
const activeRuns = new Map();
const cancelGenerations = new Map();
const sessionChains = new Map();
const MAX_CANCEL_GENERATIONS = 256;
let stdinClosed = false;
process.stdout.on('error', () => {});

function bumpCancelGeneration(sid) {
  if (!sid) return 0;
  const next = (cancelGenerations.get(sid) || 0) + 1;
  cancelGenerations.delete(sid);
  cancelGenerations.set(sid, next);
  while (cancelGenerations.size > MAX_CANCEL_GENERATIONS) {
    const oldest = cancelGenerations.keys().next().value;
    if (oldest === undefined) break;
    cancelGenerations.delete(oldest);
  }
  return next;
}

${buildAcpBridgeHubDiscoverySnippet()}

${buildAcpBridgeHubErrorSnippet()}

${buildAcpBridgeExternalCancelSnippet()}

async function hubFetch(path, init = {}, timeoutMs = 4000) {
  const { url, token } = readHubEndpoint();
  if (!url) throw new Error('osmat_hub_offline');
  const headers = { Accept: 'application/json', ...(init.headers || {}) };
  if (token) headers['X-Osmat-Token'] = token;
  const ctrl = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await fetch(url + path, { ...init, headers, signal: init.signal || ctrl.signal });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sendRes = (id, result) => { if (id !== undefined) send({ jsonrpc: '2.0', id, result }); };
const sendErr = (id, code, message) => { if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code, message } }); };
const stripPrefix = (sid) => {
  const s = typeof sid === 'string' ? sid.trim() : String(sid || '').trim();
  return s.startsWith('osmat_') ? s.slice(6) : s;
};
const addPrefix = (sid) => {
  const s = typeof sid === 'string' ? sid.trim() : String(sid || '').trim();
  return s.startsWith('osmat_') ? s : 'osmat_' + s;
};

${buildAcpBridgeRedactionSnippet()}

${buildAcpBridgeHistoryFilterSnippet()}

${buildAcpBridgeLiveBufferSnippet()}

const liveBuffer = createAcpBridgeLiveBuffer();

${buildAcpBridgeSessionFetchSnippet()}

${buildAcpBridgeStreamHelpersSnippet()}

async function abortOwnedRun(runId, rec) {
  const cleanRunId = typeof runId === 'string' ? runId.trim() : '';
  if (!cleanRunId) return false;
  if (rec?.abortedRunIds?.has(cleanRunId)) return true;
  const pending = rec?.abortInFlight?.get(cleanRunId);
  if (pending) return pending;
  const task = (async () => {
    try {
      const r = await hubFetch('/v1/runs/' + encodeURIComponent(cleanRunId) + '/abort', { method: 'POST' }, 2000);
      if (r.ok) {
        rec?.abortedRunIds?.add(cleanRunId);
        return true;
      }
    } catch { /* ignore */ }
    return false;
  })();
  rec?.abortInFlight?.set(cleanRunId, task);
  try {
    return await task;
  } finally {
    if (rec?.abortInFlight?.get(cleanRunId) === task) {
      rec.abortInFlight.delete(cleanRunId);
    }
  }
}

async function abortOwnedStreamOnError(runState, resolvedRunId, responseBody) {
  runState.denialFailed = true;
  const targetRunId = (typeof resolvedRunId === 'string' && resolvedRunId.trim())
    ? resolvedRunId.trim()
    : (runState.runId || runState.requestedRunId);
  try {
    await abortOwnedRun(targetRunId, runState);
  } catch { /* ignore */ }
  try { await responseBody?.cancel?.(); } catch { /* ignore */ }
  runState.ac.abort();
}

async function cancelActiveRun(sid, rec, immediate = false) {
  rec.cancelled = true;
  if (rec.runId) {
    if (rec.headerAbortTimer) { clearTimeout(rec.headerAbortTimer); rec.headerAbortTimer = null; }
    try {
      await abortOwnedRun(rec.runId, rec);
    } finally {
      rec.ac.abort();
    }
    return;
  }
  if (immediate) {
    if (rec.headerAbortTimer) { clearTimeout(rec.headerAbortTimer); rec.headerAbortTimer = null; }
    try {
      await abortOwnedRun(rec.requestedRunId, rec);
    } finally {
      rec.ac.abort();
    }
    return;
  }
  await abortOwnedRun(rec.requestedRunId, rec);
  if (!rec.runId && activeRuns.get(sid) === rec && !rec.headerAbortTimer) {
    rec.headerAbortTimer = setTimeout(() => {
      rec.headerAbortTimer = null;
      if (!rec.runId && activeRuns.get(sid) === rec) {
        void abortOwnedRun(rec.requestedRunId, rec).finally(() => {
          rec.ac.abort();
        });
      }
    }, 1500);
    rec.headerAbortTimer.unref?.();
  }
}

async function registerSessionWorkspace(cwd) {
  const r = await hubFetch('/v1/workspaces/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: cwd }),
  }, 3000);
  const data = await r.json().catch(() => null);
  if (!r.ok || !data?.ok) {
    return { ok: false, message: formatHubError(data, r.status, 'Failed to register workspace') };
  }
  const resolvedPath = typeof data?.workspace?.path === 'string' && data.workspace.path.trim()
    ? data.workspace.path.trim()
    : cwd;
  return { ok: true, path: resolvedPath };
}

${buildAcpBridgePromptSnippet()}

async function handleRequest(req) {
  const id = req.id;
  const method = req.method;
  const params = req.params && typeof req.params === 'object' ? req.params : {};
  const modelId = typeof params._meta?.model === 'string' ? params._meta.model.trim() : '';

  if (method === 'initialized' || method === 'notifications/initialized') return;
  if (method === 'initialize') {
    sendRes(id, { protocolVersion: '1.0', serverInfo: { name: 'osmat', title: 'Osmat', version: VERSION }, capabilities: { loadSession: true } });
    return;
  }
  if (method === 'agenthub/probe') {
    try {
      const r = await hubFetch('/v1/health', { method: 'GET' }, 1800);
      const data = r.ok ? await r.json().catch(() => null) : null;
      sendRes(id, { available: Boolean(r.ok && data?.ok), binary_path: process.execPath, version: String(data?.version || VERSION), error: r.ok ? null : 'osmat_hub_unreachable' });
    } catch {
      sendRes(id, { available: false, binary_path: process.execPath, version: VERSION, error: 'osmat_hub_offline' });
    }
    return;
  }
  if (method === 'agenthub/models') {
    try {
      const r = await hubFetch('/v1/osmat-runner/models', { method: 'GET' }, 3000);
      const data = r.ok ? await r.json().catch(() => ({})) : {};
      sendRes(id, { models: Array.isArray(data?.models) ? data.models : [] });
    } catch {
      sendRes(id, { models: [] });
    }
    return;
  }
  if (method === 'agenthub/discover') {
    try {
      const r = await hubFetch('/v1/osmat-runner/local-sessions', { method: 'GET' }, 3000);
      const data = r.ok ? await r.json().catch(() => ({})) : {};
      const sessions = (Array.isArray(data?.sessions) ? data.sessions : []).map((s) => ({
        sessionId: addPrefix(s.providerSessionId),
        session_id: addPrefix(s.providerSessionId),
        title: s.title || 'Osmat 对话',
        cwd: s.workspacePath || '.',
        model: s.model,
        execution_state: s.executionState || 'idle',
        last_activity_at_ms: s.lastActivityAtMs || Date.now(),
        resumable: true,
        desktop_active: Boolean(s.desktopActive),
      }));
      sendRes(id, { sessions });
    } catch {
      sendRes(id, { sessions: [] });
    }
    return;
  }
  if (method === 'agenthub/history') {
    const sid = stripPrefix(params.sessionId || params.session_id || '');
    if (!sid) { sendErr(id, -32602, 'sessionId is required'); return; }
    const fetched = await fetchHubActiveSession(sid, 3500);
    if (!fetched.ok) { sendErr(id, fetched.code, fetched.message); return; }
    const entries = Array.isArray(fetched.session.entries) ? fetched.session.entries : [];
    const items = liveBuffer.mergeHistory(sid, projectEntriesToAcpHistory(entries));
    sendRes(id, { sessionId: addPrefix(sid), items });
    return;
  }
  if (method === 'session/new') {
    const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : undefined;
    let workspacePath = cwd;
    if (cwd) {
      const reg = await registerSessionWorkspace(cwd);
      if (!reg.ok) { sendErr(id, -32602, reg.message); return; }
      workspacePath = reg.path;
    }
    const r = await hubFetch('/v1/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Osmat 对话', ...(workspacePath ? { workspacePath } : {}), ...(modelId ? { modelId } : {}), agentId: 'osmat' }),
    }, 5000);
    if (!r.ok) { sendErr(id, -32000, await readHubErrorMessage(r, 'Failed to create Osmat session')); return; }
    const data = await r.json().catch(() => null);
    const sid = data?.session?.sessionId;
    if (!sid) { sendErr(id, -32000, formatHubError(data, r.status, 'Failed to create Osmat session')); return; }
    sendRes(id, { sessionId: addPrefix(sid), cwd: workspacePath || '', model: data?.session?.modelId || modelId || '' });
    return;
  }
  if (method === 'session/load') {
    const sid = stripPrefix(params.sessionId || params.session_id || '');
    if (!sid) { sendErr(id, -32602, 'sessionId is required'); return; }
    const fetched = await fetchHubActiveSession(sid, 4000, 'Failed to load Osmat session');
    if (!fetched.ok) { sendErr(id, fetched.code, fetched.message); return; }
    const s = fetched.session;
    const entries = Array.isArray(s.entries) ? s.entries : [];
    const items = liveBuffer.mergeHistory(sid, projectEntriesToAcpHistory(entries));
    const modelVal = typeof s.modelId === 'string' ? s.modelId : '';
    sendRes(id, {
      sessionId: addPrefix(sid),
      cwd: typeof s.workspacePath === 'string' ? s.workspacePath : '',
      title: typeof s.title === 'string' ? s.title : '',
      model: modelVal,
      modelId: modelVal,
      cancelled: Boolean(s.cancelled),
      items,
    });
    return;
  }
  if (method === 'session/cancel') {
    const sid = stripPrefix(params.sessionId || params.session_id || '');
    bumpCancelGeneration(sid);
    const rec = activeRuns.get(sid);
    if (rec) {
      await cancelActiveRun(sid, rec);
    } else if (sid) {
      const ext = await cancelExternalHubRuns(sid);
      if (!ext.ok) {
        sendErr(id, -32000, ext.message);
        return;
      }
    }
    sendRes(id, { cancelled: true, stopReason: 'cancelled', sessionId: addPrefix(sid) });
    return;
  }
  if (method === 'session/prompt') {
    const rawWireSid = typeof params.sessionId === 'string' && params.sessionId.trim()
      ? params.sessionId.trim()
      : (typeof params.session_id === 'string' && params.session_id.trim() ? params.session_id.trim() : '');
    const sid = stripPrefix(rawWireSid);
    const wireSid = rawWireSid || addPrefix(sid);
    const { text: prompt, images, rawImageCount } = extractPromptPayload(params);
    const effort = typeof params._meta?.effort === 'string' ? params._meta.effort.trim() : '';
    const sourceTurnId = typeof params._meta?.['osmat/turnId'] === 'string' ? params._meta['osmat/turnId'] : '';
    if (rawImageCount > (images?.length ?? 0)) {
      sendErr(id, -32602, 'Invalid params: image attachments must be PNG/JPEG/WebP/GIF within size limits.');
      return;
    }
    if (!sid || (!prompt && !images?.length)) { sendErr(id, -32602, 'sessionId and prompt are required'); return; }
    const expectedCancelGen = typeof req._cancelGen === 'number' ? req._cancelGen : (cancelGenerations.get(sid) || 0);
    if (stdinClosed || (cancelGenerations.get(sid) || 0) !== expectedCancelGen) {
      sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) });
      return;
    }
    const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : undefined;
    let workspacePath = cwd;
    if (cwd) {
      const reg = await registerSessionWorkspace(cwd);
      if (!reg.ok) { sendErr(id, -32602, reg.message); return; }
      workspacePath = reg.path;
    }
    if (stdinClosed || (cancelGenerations.get(sid) || 0) !== expectedCancelGen) {
      sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) });
      return;
    }
    const ac = new AbortController();
    const requestedRunId = 'run_acp_' + randomUUID().replace(/-/g, '').slice(0, 12);
    const runState = { ac, requestedRunId, runId: '', cancelled: false, denialFailed: false, abortedRunIds: new Set(), abortInFlight: new Map(), headerAbortTimer: null };
    activeRuns.set(sid, runState);
    const pushUpdate = (sessionUpdate, extra) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: wireSid, update: { sessionUpdate, ...extra } } });
    const toolTracker = createBridgeToolStreamTracker(pushUpdate);
    const closeOpenTools = (reason) => toolTracker.closeOpenTools(reason);
    try {
      const r = await hubFetch('/v1/runs/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          runId: requestedRunId,
          sessionId: sid,
          prompt,
          ...(images?.length ? { images } : {}),
          contextPolicy: params.contextPolicy,
          collabMode: params.collabMode,
          writeScope: params.writeScope,
          ...(params.slotId !== undefined ? { slotId: params.slotId } : {}),
          ...(params.permissionPolicy !== undefined ? { permissionPolicy: params.permissionPolicy } : {}),
          ...(params.harnessMode !== undefined ? { harnessMode: params.harnessMode } : {}),
          ...(params.maxTurns !== undefined ? { maxTurns: params.maxTurns } : {}),
          ...(params.tieredTools !== undefined ? { tieredTools: params.tieredTools } : {}),
          agentId: 'osmat',
          ...(sourceTurnId ? { suggestNextPrompt: true } : {}),
          ...(modelId ? { modelId } : {}),
          ...(effort ? { effort } : {}),
          ...(workspacePath ? { workspacePath } : {}),
        }),
        signal: ac.signal,
      }, 0);
      runState.runId = (r.headers.get('x-osmat-run-id') || '').trim();
      if (runState.headerAbortTimer) { clearTimeout(runState.headerAbortTimer); runState.headerAbortTimer = null; }
      if (stdinClosed || runState.cancelled || ac.signal.aborted || (cancelGenerations.get(sid) || 0) !== expectedCancelGen) {
        if (runState.runId) {
          await abortOwnedRun(runState.runId, runState);
        }
        try { await r.body?.cancel(); } catch {}
        ac.abort();
        sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) });
        return;
      }
      if (!r.ok) { sendErr(id, -32000, await readHubErrorMessage(r, 'Osmat stream failed')); return; }
      if (!r.body) { sendErr(id, -32000, 'Osmat stream failed (HTTP ' + r.status + ')'); return; }
      const decoder = new TextDecoder();
      let buf = '';
      let evName = '';
      let abortedExternally = false;
      let runDone = false;
      const processSseLine = async (rawLine) => {
        const line = rawLine.trimEnd();
        if (!line) { evName = ''; return; }
        if (line.startsWith('event:')) { evName = line.slice(6).trim(); return; }
        if (!line.startsWith('data:')) return;
        let payload = null;
        try { payload = JSON.parse(line.slice(5).trim()); } catch { return; }
        const evType = evName || String(payload?.type || '');
        if (evType === 'turn_start') {
          liveBuffer.startTurn(sid, runState, payload?.assistantEntryId);
        } else if (evType === 'text_delta' || evType === 'delta') {
          const text = typeof payload?.delta === 'string' ? payload.delta : typeof payload?.text === 'string' ? payload.text : '';
          if (text) {
            liveBuffer.appendText(sid, runState, text);
            pushUpdate('agent_message_chunk', { content: { type: 'text', text } });
          }
        } else if (evType === 'thinking_delta' || evType === 'thinking') {
          const text = typeof payload?.delta === 'string' ? payload.delta : typeof payload?.text === 'string' ? payload.text : '';
          if (text) {
            liveBuffer.appendThinking(sid, runState, text);
            pushUpdate('agent_thought_chunk', { content: { type: 'text', text } });
          }
        } else if (evType === 'tool_start') {
          toolTracker.onToolStart(payload);
        } else if (evType === 'tool_output_delta') {
          toolTracker.onToolOutputDelta(payload);
        } else if (evType === 'tool_end') {
          toolTracker.onToolEnd(payload);
        } else if (evType === 'usage_update') {
          const usagePayload = buildBridgeUsageUpdatePayload(payload);
          if (usagePayload) pushUpdate('usage_update', usagePayload);
        } else if (evType === 'approval_needed') {
          const approvalId = typeof payload?.approvalId === 'string' ? payload.approvalId.trim() : '';
          if (approvalId && !runState.cancelled && !ac.signal.aborted) {
            const toolName = typeof payload?.toolName === 'string' && payload.toolName.trim() ? payload.toolName.trim() : 'tool';
            const code = typeof payload?.code === 'string' && payload.code.trim() ? payload.code.trim() : 'APPROVAL_REQUIRED';
            const resolvedRunId = runState.runId || (typeof payload?.runId === 'string' ? payload.runId.trim() : '');
            try {
              const denyRes = await hubFetch('/v1/approvals/' + encodeURIComponent(approvalId), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  approved: false,
                  sessionId: sid,
                  ...(resolvedRunId ? { runId: resolvedRunId } : {}),
                  reason: 'ACP plugin bridge does not support interactive approvals (capabilities.approvals=false); denied ' + toolName + ' (' + code + ').',
                }),
              }, 4000);
              if (!denyRes.ok && denyRes.status !== 404 && denyRes.status !== 409) {
                throw new Error('Failed to deny approval ' + approvalId + ' (HTTP ' + denyRes.status + ')');
              }
            } catch (denyErr) {
              if (!runState.cancelled && !ac.signal.aborted) {
                await abortOwnedStreamOnError(runState, resolvedRunId, r.body);
                throw denyErr;
              }
            }
          }
        } else if (evType === 'run_done') {
          liveBuffer.clear(sid, runState);
          const usagePayload = buildBridgeUsageUpdatePayload(payload);
          if (usagePayload) pushUpdate('usage_update', usagePayload);
          runDone = true;
        } else if (evType === 'run_error') {
          liveBuffer.clear(sid, runState);
          if (payload?.aborted === true) {
            abortedExternally = true;
            runState.cancelled = true;
            return;
          }
          const errMsg = (typeof payload?.message === 'string' && payload.message.trim())
            ? payload.message.trim()
            : (typeof payload?.error === 'string' && payload.error.trim())
              ? payload.error.trim()
              : 'Osmat run failed';
          throw new Error(errMsg);
        }
      };
      for await (const chunk of r.body) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          await processSseLine(rawLine);
          if (abortedExternally) break;
        }
        if (abortedExternally) {
          try { await r.body.cancel(); } catch {}
          break;
        }
      }
      if (!abortedExternally) {
        buf += decoder.decode();
        if (buf.trim()) {
          for (const rawLine of buf.split('\\n')) {
            await processSseLine(rawLine);
            if (abortedExternally) break;
          }
        }
      }
      if (!runState.denialFailed && (ac.signal.aborted || runState.cancelled || abortedExternally)) {
        closeOpenTools('Tool cancelled');
        sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) });
      } else if (!runDone) {
        await abortOwnedRun(runState.runId || runState.requestedRunId, runState);
        closeOpenTools('Tool interrupted: stream ended before run_done');
        sendErr(id, -32000, 'Osmat stream ended before run_done');
      } else {
        closeOpenTools('Tool closed on turn exit');
        sendRes(id, { stopReason: 'end_turn', sessionId: addPrefix(sid) });
        if (sourceTurnId && runState.runId) {
          const path = '/v1/runs/' + encodeURIComponent(runState.runId) + '/prompt-suggestion?sessionId=' + encodeURIComponent(sid);
          void hubFetch(path, {}, 6500).then(async reply => {
            if (!reply.ok) return;
            const { suggestion } = await reply.json();
            if (stdinClosed || (cancelGenerations.get(sid) || 0) !== expectedCancelGen || !suggestion?.text) return;
            send({ jsonrpc: '2.0', method: '_osmat/session/prompt-suggestion', params: { sessionId: wireSid, turnId: sourceTurnId, text: suggestion.text } });
          }).catch(() => {});
        }
      }
    } catch (err) {
      if (!runState.denialFailed && (ac.signal.aborted || runState.cancelled)) {
        closeOpenTools('Tool cancelled');
        sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        closeOpenTools('Tool failed');
        sendErr(id, -32000, msg);
      }
    } finally {
      liveBuffer.clear(sid, runState);
      if (runState.headerAbortTimer) { clearTimeout(runState.headerAbortTimer); runState.headerAbortTimer = null; }
      if (activeRuns.get(sid) === runState) activeRuns.delete(sid);
    }
    return;
  }
  sendErr(id, -32601, 'Method not found: ' + method);
}

let shuttingDown = false;
let exitScheduled = false;
function abortAllActiveRuns(exitCode) {
  stdinClosed = true;
  const immediate = typeof exitCode === 'number';
  if (shuttingDown && !immediate) return Promise.resolve();
  shuttingDown = true;
  const sidsToCancel = new Set([...activeRuns.keys(), ...sessionChains.keys()]);
  for (const sid of sidsToCancel) {
    if (sid && sid !== '__global__') bumpCancelGeneration(sid);
  }
  const tasks = [];
  for (const [sid, rec] of activeRuns.entries()) {
    tasks.push(cancelActiveRun(sid, rec, immediate).catch(() => {}));
  }
  const done = Promise.allSettled(tasks);
  if (immediate && !exitScheduled) {
    exitScheduled = true;
    const timer = setTimeout(() => process.exit(exitCode), 1600);
    timer.unref?.();
    void done.finally(() => {
      clearTimeout(timer);
      process.exit(exitCode);
    });
  }
  return done;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed = null;
  try { parsed = JSON.parse(trimmed); } catch { sendErr(null, -32700, 'Parse error'); return; }
  const isPlainObj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  const validId = isPlainObj && (parsed.id == null || typeof parsed.id === 'string' || typeof parsed.id === 'number');
  if (!validId || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
    sendErr(validId ? parsed.id ?? null : null, -32600, 'Invalid Request');
    return;
  }
  if (parsed.method === 'session/cancel') { void handleRequest(parsed).catch(() => {}); return; }
  if (parsed.method === 'session/prompt') {
    const sid = stripPrefix(parsed.params?.sessionId || parsed.params?.session_id || '');
    parsed._cancelGen = cancelGenerations.get(sid) || 0;
    const queueKey = sid || '__global__';
    const prev = sessionChains.get(queueKey) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => handleRequest(parsed))
      .catch((err) => sendErr(parsed.id, -32603, err instanceof Error ? err.message : String(err)));
    sessionChains.set(queueKey, next);
    void next.finally(() => {
      if (sessionChains.get(queueKey) === next) sessionChains.delete(queueKey);
    });
    return;
  }
  void handleRequest(parsed).catch((err) => sendErr(parsed.id, -32603, err instanceof Error ? err.message : String(err)));
});
rl.on('close', () => { void abortAllActiveRuns(); });
process.on('SIGINT', () => { void abortAllActiveRuns(130); });
process.on('SIGTERM', () => { void abortAllActiveRuns(143); });
`;
}

export function ensureOsmatAcpPluginInstalled(
  options: OsmatAcpPluginInstallOptions,
): OsmatAcpPluginInstallResult {
  const pluginsRoot = resolveAgentHubPluginsRoot(options.pluginRoot);
  const pluginDir = join(pluginsRoot, 'installed', 'osmat');
  const stateFile = join(pluginsRoot, 'state.json');
  const manifestPath = join(pluginDir, 'manifest.json');
  const entryPath = join(pluginDir, 'index.mjs');
  const defaultDataDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : resolveDefaultOsmatHomeDir();

  const manifest = buildOsmatPluginManifest(options.version);
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const bridgeScript = buildOsmatAcpBridgeScript(options.version, defaultDataDir);
  const expectedDigest = createHash('sha256').update(manifestJson).update(bridgeScript).digest('hex');

  try {
    mkdirSync(pluginDir, { recursive: true });
    let prevState: { schema_version?: number; registry_url?: string | null; installed?: Record<string, Record<string, unknown>> } = {
      schema_version: 1,
      registry_url: null,
      installed: {},
    };
    if (existsSync(stateFile)) {
      try {
        const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as typeof prevState;
        if (parsed && typeof parsed === 'object') {
          prevState = {
            schema_version: typeof parsed.schema_version === 'number' ? parsed.schema_version : 1,
            registry_url: parsed.registry_url ?? null,
            installed: parsed.installed && typeof parsed.installed === 'object' ? { ...parsed.installed } : {},
          };
        }
      } catch {
        /* start from fresh state file if corrupted */
      }
    }

    const existingRec = prevState.installed?.osmat;
    const prevManifestText = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : '';
    const prevScriptText = existsSync(entryPath) ? readFileSync(entryPath, 'utf8') : '';
    const currentDigest = createHash('sha256').update(prevManifestText).update(prevScriptText).digest('hex');

    if (
      existingRec &&
      existingRec.version === options.version &&
      existingRec.install_dir === pluginDir &&
      currentDigest === expectedDigest
    ) {
      return { installed: true, updated: false, pluginDir, stateFile };
    }

    writeAtomicUtf8Sync(manifestPath, manifestJson, false);
    writeAtomicUtf8Sync(entryPath, bridgeScript, false);

    // Respect explicit user disable (`enabled: false`) while keeping newly registered plugin enabled.
    const preserveEnabled = typeof existingRec?.enabled === 'boolean' ? existingRec.enabled : true;
    prevState.installed = {
      ...(prevState.installed ?? {}),
      osmat: {
        id: 'osmat',
        version: options.version,
        enabled: preserveEnabled,
        install_dir: pluginDir,
        installed_at:
          typeof existingRec?.installed_at === 'string' && existingRec.installed_at
            ? existingRec.installed_at
            : new Date().toISOString(),
        source_url: 'builtin://osmat',
        runtime_status: 'ready',
        error: null,
        manifest,
      },
    };
    writeAtomicUtf8Sync(stateFile, `${JSON.stringify(prevState, null, 2)}\n`, false);
    return { installed: true, updated: true, pluginDir, stateFile };
  } catch (err) {
    return {
      installed: false,
      updated: false,
      pluginDir,
      stateFile,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

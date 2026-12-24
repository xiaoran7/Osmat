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
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = ${safeVersion};
const DEFAULT_DATA_DIR = ${safeDataDir};
const activeRuns = new Map();
const cancelGenerations = new Map();
const MAX_CANCEL_GENERATIONS = 256;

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

function sameOrigin(a, b) {
  if (!a || !b) return false;
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return false;
  }
}

function readHubEndpoint() {
  const envUrl = (process.env.OSMAT_LOCAL_HUB_URL || '').trim().replace(/\\/+$/, '');
  const envToken = (process.env.OSMAT_LOCAL_HUB_TOKEN || '').trim();
  if (envUrl && envToken) return { url: envUrl, token: envToken };
  const osmatDataDir = (process.env.OSMAT_DATA_DIR || '').trim();
  const osmatHome = (process.env.OSMAT_HOME || '').trim();
  const hasExplicitHome = Boolean(osmatDataDir || osmatHome);
  const candidates = (hasExplicitHome
    ? [
        osmatDataDir ? join(osmatDataDir, 'local-hub-runtime.json') : '',
        osmatHome ? join(osmatHome, 'local-hub-runtime.json') : '',
      ]
    : [
        DEFAULT_DATA_DIR ? join(DEFAULT_DATA_DIR, 'local-hub-runtime.json') : '',
        join(homedir(), '.Osmat', 'local-hub-runtime.json'),
      ]
  ).filter(Boolean);
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const url = typeof parsed?.url === 'string' && parsed.url.trim() ? parsed.url.trim().replace(/\\/+$/, '') : '';
      const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
      if (!url) continue;
      if (envUrl) {
        if (sameOrigin(envUrl, url)) return { url: envUrl, token: envToken || token };
        continue;
      }
      return { url, token: envToken || token };
    } catch { /* ignore */ }
  }
  if (envUrl) return { url: envUrl, token: envToken };
  if (hasExplicitHome) return { url: '', token: '' };
  return { url: 'http://127.0.0.1:4390', token: envToken };
}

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
const sendRes = (id, result) => send({ jsonrpc: '2.0', id, result });
const sendErr = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const stripPrefix = (sid) => (typeof sid === 'string' && sid.startsWith('osmat_') ? sid.slice(6) : String(sid || ''));
const addPrefix = (sid) => (typeof sid === 'string' && sid.startsWith('osmat_') ? sid : 'osmat_' + String(sid || ''));

const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
const TRUNCATED_MEMORY_MARKER_RE = /(?:\\\\*"target\\\\*"\\s*:\\s*\\\\*"(?:MEMORY|USER)\\.md\\\\*"|\\\\*"(?:memoryMd|userMd|memories|memoryName|memoryBody)\\\\*"\\s*:)/;
const TRUNCATED_TARGET_RE = /\\\\*"target\\\\*"\\s*:\\s*\\\\*"(MEMORY\\.md|USER\\.md)\\\\*"/;
const ALREADY_REDACTED_RAW_RE = /^\\s*\\{\\s*"redacted"\\s*:\\s*true\\b/;
const MAX_REDACTION_SCAN_DEPTH = 4;
const DEFAULT_MEMORY_VIEW = 'GET /v1/memory';

function sanitizeShortLabel(raw, fallback, maxLen) {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.replace(/[\\r\\n\\t]+/g, ' ').replace(/\\s+/g, ' ').trim();
  return clean ? clean.slice(0, maxLen) : fallback;
}

function tryParseJsonValue(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function isRedactedEnvelope(obj) {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && obj.redacted === true && typeof obj.name === 'string' && typeof obj.view === 'string');
}

function hasDirectMemoryMarker(obj) {
  return Boolean(
    obj.target === 'MEMORY.md' || obj.target === 'USER.md' ||
    typeof obj.memoryMd === 'string' || typeof obj.userMd === 'string' ||
    Array.isArray(obj.memories) || typeof obj.memoryName === 'string' || typeof obj.memoryBody === 'string',
  );
}

function hasTruncatedMemoryMarker(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || ALREADY_REDACTED_RAW_RE.test(trimmed)) return false;
  return TRUNCATED_MEMORY_MARKER_RE.test(trimmed);
}

function extractTruncatedTarget(raw) {
  if (typeof raw !== 'string') return undefined;
  return TRUNCATED_TARGET_RE.exec(raw)?.[1];
}

function buildResidualMemoryMarkerRecord(raw) {
  if (!hasTruncatedMemoryMarker(raw)) return null;
  const target = extractTruncatedTarget(raw);
  return target ? { target } : { memoryBody: '' };
}

function hasScannableChild(items) {
  return items.some((item) => (item !== null && typeof item === 'object') || typeof item === 'string');
}

function scanMemoryBearingRecord(val, depth = 0, state = { depthExceeded: false }) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    const nested = tryParseJsonValue(val);
    if (nested !== null) {
      if (depth >= MAX_REDACTION_SCAN_DEPTH) {
        state.depthExceeded = true;
        return null;
      }
      return scanMemoryBearingRecord(nested, depth + 1, state);
    }
    return buildResidualMemoryMarkerRecord(val);
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return null;
    if (depth >= MAX_REDACTION_SCAN_DEPTH) {
      if (hasScannableChild(val)) state.depthExceeded = true;
      return null;
    }
    for (const item of val) {
      const hit = scanMemoryBearingRecord(item, depth + 1, state);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof val !== 'object' || isRedactedEnvelope(val)) return null;
  if (hasDirectMemoryMarker(val)) return val;
  const children = Object.values(val);
  if (children.length === 0) return null;
  if (depth >= MAX_REDACTION_SCAN_DEPTH) {
    if (hasScannableChild(children)) state.depthExceeded = true;
    return null;
  }
  for (const child of children) {
    const hit = scanMemoryBearingRecord(child, depth + 1, state);
    if (hit) return hit;
  }
  return null;
}

function formatToolContentForAcp(toolName, rawText) {
  const text = typeof rawText === 'string' ? rawText : '';
  const parsedVal = tryParseJsonValue(text);
  const topObj = parsedVal && typeof parsedVal === 'object' && !Array.isArray(parsedVal) ? parsedVal : null;
  if (isRedactedEnvelope(topObj)) return text;
  const cleanName = typeof toolName === 'string' ? toolName.trim() : '';
  const isMemTool = Boolean(cleanName && MEMORY_MANAGE_TOOL_RE.test(cleanName));
  const scanState = { depthExceeded: false };
  const memRec = parsedVal !== null
    ? (scanMemoryBearingRecord(parsedVal, 0, scanState) || (scanState.depthExceeded ? buildResidualMemoryMarkerRecord(text) : null))
    : buildResidualMemoryMarkerRecord(text);
  if (!isMemTool && !memRec) return text;
  const src = memRec || topObj;
  const defaultName = cleanName && !isMemTool ? sanitizeShortLabel(cleanName, 'MEMORY.md', 80) : 'MEMORY.md';
  const name = sanitizeShortLabel(src?.target ?? src?.memoryName ?? src?.name ?? src?.title ?? extractTruncatedTarget(text), defaultName, 80);
  let summary = 'Private memory output redacted by default';
  if (typeof src?.summary === 'string' && src.summary.trim()) {
    summary = sanitizeShortLabel(src.summary, 'Private memory redacted', 120);
  } else if (Array.isArray(src?.memories)) {
    summary = 'Private memory (' + src.memories.length + ' items, body redacted)';
  } else {
    const action = typeof src?.action === 'string' ? src.action.trim() : '';
    const count = typeof src?.count === 'number' && Number.isFinite(src.count)
      ? src.count
      : Array.isArray(src?.entries) ? src.entries.length : undefined;
    const statusLabel = src?.ok === false ? 'failed' : 'ok';
    if (action && count !== undefined) summary = 'Private memory ' + action + ' (' + statusLabel + ', ' + count + ' entries, body redacted)';
    else if (action) summary = 'Private memory ' + action + ' (' + statusLabel + ', body redacted)';
    else if (count !== undefined) summary = 'Private memory (' + count + ' entries, body redacted)';
  }
  const view = typeof src?.view === 'string' && src.view.trim()
    ? sanitizeShortLabel(src.view, DEFAULT_MEMORY_VIEW, 160)
    : DEFAULT_MEMORY_VIEW;
  return JSON.stringify({ redacted: true, name, summary, view });
}

async function registerSessionWorkspace(cwd) {
  const r = await hubFetch('/v1/workspaces/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: cwd }),
  }, 3000);
  const data = await r.json().catch(() => null);
  if (!r.ok || !data?.ok) {
    const msg = typeof data?.message === 'string' && data.message.trim()
      ? data.message.trim()
      : typeof data?.error === 'string' && data.error.trim()
        ? data.error.trim()
        : 'Failed to register workspace (HTTP ' + r.status + ')';
    return { ok: false, message: msg };
  }
  const resolvedPath = typeof data?.workspace?.path === 'string' && data.workspace.path.trim()
    ? data.workspace.path.trim()
    : cwd;
  return { ok: true, path: resolvedPath };
}

function extractPromptText(params) {
  if (typeof params?.prompt === 'string') return params.prompt.trim();
  if (Array.isArray(params?.prompt)) {
    return params.prompt.map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : ''))).filter(Boolean).join('\\n').trim();
  }
  return typeof params?.text === 'string' ? params.text.trim() : '';
}

async function handleRequest(req) {
  const id = req.id ?? null;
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
    if (!sid) { sendRes(id, { sessionId: '', items: [] }); return; }
    try {
      const r = await hubFetch('/v1/sessions/' + encodeURIComponent(sid) + '?branch=active', { method: 'GET' }, 3500);
      const data = r.ok ? await r.json().catch(() => null) : null;
      const entries = Array.isArray(data?.session?.entries) ? data.session.entries : [];
      const items = [];
      for (const entry of entries) {
        if (!entry) continue;
        const role = entry.kind === 'message' ? entry.role : entry.kind;
        if ((role === 'user' || role === 'assistant') && entry.content && entry.toolStatus !== 'failed') {
          items.push({ role, kind: 'message', title: '', text: entry.content, status: 'completed' });
        } else if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
          items.push({
            role: 'tool',
            kind: entry.kind,
            title: entry.toolName || 'tool',
            text: formatToolContentForAcp(entry.toolName, entry.content || ''),
            status: entry.toolStatus || 'completed',
          });
        }
      }
      sendRes(id, { sessionId: addPrefix(sid), items });
    } catch {
      sendRes(id, { sessionId: addPrefix(sid), items: [] });
    }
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
    const data = r.ok ? await r.json().catch(() => null) : null;
    const sid = data?.session?.sessionId;
    if (!sid) { sendErr(id, -32000, 'Failed to create Osmat session'); return; }
    sendRes(id, { sessionId: addPrefix(sid), cwd: workspacePath || '', model: data?.session?.modelId || modelId || '' });
    return;
  }
  if (method === 'session/load') {
    const sid = stripPrefix(params.sessionId || params.session_id || '');
    const r = await hubFetch('/v1/sessions/' + encodeURIComponent(sid), { method: 'GET' }, 4000);
    if (!r.ok) { sendErr(id, -32004, 'Session not found: ' + sid); return; }
    const data = await r.json().catch(() => null);
    sendRes(id, { sessionId: addPrefix(sid), cwd: data?.session?.workspacePath || '', model: data?.session?.modelId || '' });
    return;
  }
  if (method === 'session/cancel') {
    const sid = stripPrefix(params.sessionId || params.session_id || '');
    bumpCancelGeneration(sid);
    const rec = activeRuns.get(sid);
    if (rec) {
      rec.cancelled = true;
      if (rec.runId) {
        if (!rec.abortSent) {
          rec.abortSent = true;
          await hubFetch('/v1/runs/' + encodeURIComponent(rec.runId) + '/abort', { method: 'POST' }, 2000).catch(() => {});
        }
        rec.ac.abort();
      } else if (!rec.headerAbortTimer) {
        rec.headerAbortTimer = setTimeout(() => {
          if (!rec.runId) rec.ac.abort();
        }, 1500);
        rec.headerAbortTimer.unref?.();
      }
    }
    if (req.id !== undefined) sendRes(id, { cancelled: true, stopReason: 'cancelled', sessionId: addPrefix(sid) });
    return;
  }
  if (method === 'session/prompt') {
    const sid = stripPrefix(params.sessionId || params.session_id || '');
    const prompt = extractPromptText(params);
    const effort = typeof params._meta?.effort === 'string' ? params._meta.effort.trim() : '';
    if (!sid || !prompt) { sendErr(id, -32602, 'sessionId and prompt are required'); return; }
    const expectedCancelGen = typeof req._cancelGen === 'number' ? req._cancelGen : (cancelGenerations.get(sid) || 0);
    if ((cancelGenerations.get(sid) || 0) !== expectedCancelGen) {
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
    if ((cancelGenerations.get(sid) || 0) !== expectedCancelGen) {
      sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) });
      return;
    }
    const ac = new AbortController();
    const runState = { ac, runId: '', cancelled: false, abortSent: false, headerAbortTimer: null };
    activeRuns.set(sid, runState);
    const toolNamesByCallId = new Map();
    const pushUpdate = (sessionUpdate, extra) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: addPrefix(sid), update: { sessionUpdate, ...extra } } });
    try {
      const r = await hubFetch('/v1/runs/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          sessionId: sid,
          prompt,
          contextPolicy: params.contextPolicy,
          collabMode: params.collabMode,
          writeScope: params.writeScope,
          agentId: 'osmat',
          ...(modelId ? { modelId } : {}),
          ...(effort ? { effort } : {}),
          ...(workspacePath ? { workspacePath } : {}),
        }),
        signal: ac.signal,
      }, 0);
      runState.runId = (r.headers.get('x-osmat-run-id') || '').trim();
      if (runState.headerAbortTimer) { clearTimeout(runState.headerAbortTimer); runState.headerAbortTimer = null; }
      if (runState.cancelled || ac.signal.aborted || (cancelGenerations.get(sid) || 0) !== expectedCancelGen) {
        if (runState.runId && !runState.abortSent) {
          runState.abortSent = true;
          await hubFetch('/v1/runs/' + encodeURIComponent(runState.runId) + '/abort', { method: 'POST' }, 2000).catch(() => {});
        }
        try { await r.body?.cancel(); } catch {}
        ac.abort();
        sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) });
        return;
      }
      if (!r.ok || !r.body) { sendErr(id, -32000, 'Osmat stream failed (HTTP ' + r.status + ')'); return; }
      const decoder = new TextDecoder();
      let buf = '';
      let evName = '';
      let abortedExternally = false;
      for await (const chunk of r.body) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (!line) { evName = ''; continue; }
          if (line.startsWith('event:')) { evName = line.slice(6).trim(); continue; }
          if (!line.startsWith('data:')) continue;
          let payload = null;
          try { payload = JSON.parse(line.slice(5).trim()); } catch { continue; }
          const evType = evName || String(payload?.type || '');
          if (evType === 'text_delta' || evType === 'delta') {
            const text = typeof payload?.delta === 'string' ? payload.delta : typeof payload?.text === 'string' ? payload.text : '';
            if (text) pushUpdate('agent_message_chunk', { content: { type: 'text', text } });
          } else if (evType === 'thinking_delta' || evType === 'thinking') {
            const text = typeof payload?.delta === 'string' ? payload.delta : typeof payload?.text === 'string' ? payload.text : '';
            if (text) pushUpdate('agent_thought_chunk', { content: { type: 'text', text } });
          } else if (evType === 'tool_start' || evType === 'tool_end') {
            const toolCallId = payload.toolCallId || payload.callId || payload.id || 'tool';
            if (evType === 'tool_start') {
              if (typeof payload.toolName === 'string' && payload.toolName.trim()) {
                toolNamesByCallId.set(toolCallId, payload.toolName.trim());
              }
              pushUpdate('tool_call', { toolCallId, title: payload.toolName || 'tool', status: 'in_progress' });
            } else {
              const resolvedToolName = (typeof payload.toolName === 'string' && payload.toolName.trim())
                ? payload.toolName.trim()
                : (toolNamesByCallId.get(toolCallId) || '');
              toolNamesByCallId.delete(toolCallId);
              const rawText = String(payload.outputPreview || payload.preview || payload.output || '');
              const text = formatToolContentForAcp(resolvedToolName, rawText);
              pushUpdate('tool_call_update', {
                toolCallId, status: payload.isError || payload.ok === false ? 'failed' : 'completed',
                content: [{ type: 'content', content: { type: 'text', text } }],
              });
            }
          } else if (evType === 'run_error') {
            if (payload?.aborted === true) {
              abortedExternally = true;
              runState.cancelled = true;
              break;
            }
            if (typeof payload?.message === 'string') {
              throw new Error(payload.message);
            }
          }
        }
        if (abortedExternally) {
          try { await r.body.cancel(); } catch {}
          break;
        }
      }
      sendRes(id, { stopReason: (ac.signal.aborted || runState.cancelled || abortedExternally) ? 'cancelled' : 'end_turn', sessionId: addPrefix(sid) });
    } catch (err) {
      if (ac.signal.aborted || runState.cancelled) { sendRes(id, { stopReason: 'cancelled', sessionId: addPrefix(sid) }); }
      else { sendErr(id, -32000, err instanceof Error ? err.message : String(err)); }
    } finally {
      if (runState.headerAbortTimer) { clearTimeout(runState.headerAbortTimer); runState.headerAbortTimer = null; }
      if (activeRuns.get(sid) === runState) activeRuns.delete(sid);
    }
    return;
  }
  sendErr(id, -32601, 'Method not found: ' + method);
}

let shuttingDown = false;
function abortAllActiveRuns(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  const tasks = [];
  for (const [sid, rec] of activeRuns.entries()) {
    bumpCancelGeneration(sid);
    rec.cancelled = true;
    if (rec.headerAbortTimer) {
      clearTimeout(rec.headerAbortTimer);
      rec.headerAbortTimer = null;
    }
    if (rec.runId && !rec.abortSent) {
      rec.abortSent = true;
      tasks.push(hubFetch('/v1/runs/' + encodeURIComponent(rec.runId) + '/abort', { method: 'POST' }, 1500).catch(() => {}));
    }
    rec.ac.abort();
  }
  const done = Promise.allSettled(tasks);
  if (typeof exitCode === 'number') {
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
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed = null;
  try { parsed = JSON.parse(trimmed); } catch { sendErr(null, -32700, 'Parse error'); return; }
  if (parsed?.method === 'session/cancel') { void handleRequest(parsed).catch(() => {}); return; }
  if (parsed?.method === 'session/prompt') {
    const sid = stripPrefix(parsed?.params?.sessionId || parsed?.params?.session_id || '');
    parsed._cancelGen = cancelGenerations.get(sid) || 0;
  }
  chain = chain.then(() => handleRequest(parsed)).catch((err) => sendErr(parsed?.id ?? null, -32603, err instanceof Error ? err.message : String(err)));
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

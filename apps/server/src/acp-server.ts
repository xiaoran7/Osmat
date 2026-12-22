import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type {
  HarnessMode,
  OsmatDiyProfile,
  ResolvedHarnessMode,
  SessionTreeEntry,
  WireStreamFn,
} from '@osmat/protocol';
import { parseContextPolicy } from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop, DeclarativeMemoryStore, SessionPromptCache, SkillsRegistry } from '@osmat/harness';
import {
  DEFAULT_DIY_PROFILE,
  classifyMagpieModel,
  cloneDiyProfile,
  getBuiltinModelCatalog,
} from '@osmat/plugins';
import { formatToolContentForAcp, isMemoryToolName, redactMemoryToolInput } from './acp-memory-redaction.js';
import { buildBgProcessToolsRuntime } from './bg-process-manager.js';
import { bootstrapScopedAgentContext, type ScopedAgentContext } from './context-bootstrap.js';
import { DesktopNativeBridge } from './desktop-bridge.js';
import { composeExtraToolRuntimes } from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime } from './mcp-client.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { createMultiProtocolWireStreamer, createServerHostToolHandlers } from './production-executors.js';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import { SERVER_VERSION } from './routes-v2.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

export interface OsmatAcpServerOptions {
  apiBaseUrl?: string;
  apiKey?: string;
  osmatHomeDir?: string;
  streamTurn?: WireStreamFn;
}

export type AcpUpdateKind =
  | 'agent_thought_chunk'
  | 'tool_call'
  | 'tool_call_update'
  | 'agent_message_chunk'
  | 'usage_update';

export interface AcpHistoryItem {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  kind: 'user_message' | AcpUpdateKind;
  content: string;
  timestamp: string;
  toolName?: string;
  toolCallId?: string;
  status?: string;
  harnessMode?: ResolvedHarnessMode;
  modelId?: string;
}

export interface AcpSessionState {
  sessionId: string;
  cwd: string;
  title: string;
  modelId: string;
  harnessMode: HarnessMode;
  cancelled: boolean;
  createdAt: string;
  updatedAt: string;
  history: AcpHistoryItem[];
  entries: SessionTreeEntry[];
  memoryStore: DeclarativeMemoryStore;
  skillsRegistry: SkillsRegistry;
  context: ScopedAgentContext;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function asObject(val: unknown): Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function extractPromptText(params: Record<string, unknown>): string {
  if (typeof params.prompt === 'string') return params.prompt.trim();
  if (Array.isArray(params.prompt)) {
    return params.prompt
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return (item as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return typeof params.text === 'string' ? params.text.trim() : '';
}

function formatRpcResult(id: string | number | null, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function formatRpcError(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

function readStringParam(params: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function hasSameUrlOrigin(candidateUrl: string | undefined, storedUrl: string | undefined): boolean {
  const a = candidateUrl?.trim();
  const b = storedUrl?.trim();
  if (!a || !b) return false;
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return false;
  }
}

const MAX_ACP_SESSIONS = 256;

export function isCancelRpcLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('session/cancel')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { method?: unknown };
    return parsed !== null && typeof parsed === 'object' && parsed.method === 'session/cancel';
  } catch {
    return false;
  }
}

/**
 * Newline-delimited JSON-RPC 2.0 server implementing AgentHub ACP v1.0
 * (`initialize`, `agenthub/*`, `session/*`, streaming `session/update` notifications).
 */
export class OsmatAcpServer {
  private readonly promptCache = new SessionPromptCache();
  private readonly sessions = new Map<string, AcpSessionState>();
  private readonly activeAborts = new Map<string, AbortController>();
  private readonly sessionLocks = new Map<string, Promise<unknown>>();
  private readonly workspaces = new Map<string, NodeWorkspaceOperations>();
  private readonly sessionCwds = new Map<string, string>();
  private readonly osmatHomeDirOverride?: string;
  private readonly desktopBridge = new DesktopNativeBridge();
  private readonly diyProfile: OsmatDiyProfile;
  private readonly apiBaseUrl: string;
  private readonly apiKey: string;
  private readonly streamTurn: WireStreamFn;
  private readonly hasCustomStreamer: boolean;

  constructor(diyProfile: OsmatDiyProfile = DEFAULT_DIY_PROFILE, options: OsmatAcpServerOptions = {}) {
    this.diyProfile = cloneDiyProfile(diyProfile);
    this.apiBaseUrl = (
      options.apiBaseUrl ||
      this.diyProfile.liveApiEndpoint ||
      process.env.MAGPIE_BASE_URL ||
      process.env.OSMAT_MAGPIE_URL ||
      ''
    ).trim();
    this.apiKey = (options.apiKey || this.diyProfile.liveApiKey || process.env.MAGPIE_API_KEY || '').trim();
    this.hasCustomStreamer = typeof options.streamTurn === 'function';
    this.streamTurn = options.streamTurn ?? createMultiProtocolWireStreamer();
    this.osmatHomeDirOverride = options.osmatHomeDir?.trim() ? resolve(options.osmatHomeDir.trim()) : undefined;
  }

  private resolveOsmatHomeDir(): string {
    return this.osmatHomeDirOverride ?? resolveDefaultOsmatHomeDir();
  }

  private resolveWorkspace(cwd: string, protectedDataDir: string): NodeWorkspaceOperations {
    const trimmed = cwd.trim();
    if (trimmed && (!existsSync(trimmed) || !statSync(trimmed).isDirectory())) {
      throw new Error(`ACP workspace directory does not exist: "${trimmed}"`);
    }
    const candidate = trimmed ? resolve(trimmed) : process.cwd();
    const key = `${process.platform === 'win32' ? candidate.toLowerCase() : candidate}::${protectedDataDir}`;
    let ws = this.workspaces.get(key);
    if (!ws) {
      ws = new NodeWorkspaceOperations(candidate, { dataDir: protectedDataDir });
      if (this.workspaces.size >= 32) {
        const oldest = this.workspaces.keys().next().value;
        if (oldest !== undefined) this.workspaces.delete(oldest);
      }
      this.workspaces.set(key, ws);
    }
    return ws;
  }

  private async withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(fn);
    this.sessionLocks.set(sessionId, next);
    try {
      return await next;
    } finally {
      if (this.sessionLocks.get(sessionId) === next) this.sessionLocks.delete(sessionId);
    }
  }

  getSession(sessionId: string): AcpSessionState | undefined {
    return this.sessions.get(sessionId);
  }

  async handleRpcLine(line: string, onEmit?: (jsonLine: string) => void): Promise<string[]> {
    const trimmed = line.trim();
    if (!trimmed) return [];

    const out: string[] = [];
    const emit = (serialized: string): void => {
      out.push(serialized);
      onEmit?.(serialized);
    };

    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      emit(formatRpcError(null, -32700, 'Parse error: malformed JSON-RPC line.'));
      return out;
    }

    if (!parsed || typeof parsed !== 'object' || typeof parsed.method !== 'string') {
      emit(formatRpcError(parsed?.id ?? null, -32600, 'Invalid Request: method string is required.'));
      return out;
    }

    const hasId = parsed.id !== undefined;
    const reqId = parsed.id ?? null;
    const method = parsed.method;
    const params = asObject(parsed.params);

    if (method === 'initialized' || method === 'notifications/initialized') return out;

    if (method === 'initialize') {
      emit(
        formatRpcResult(reqId, {
          protocolVersion: '1.0',
          serverInfo: { name: 'osmat', title: 'Osmat Adaptive Harness', version: SERVER_VERSION },
          capabilities: { loadSession: true },
        }),
      );
      return out;
    }

    if (method === 'agenthub/probe') {
      emit(formatRpcResult(reqId, { available: true, binary_path: process.execPath, version: SERVER_VERSION, error: null }));
      return out;
    }

    if (method === 'agenthub/models') {
      const models = getBuiltinModelCatalog(this.diyProfile.tierOverrides).map((m) => ({
        id: m.id,
        name: m.id,
        display_name: m.displayName,
        context_window: m.contextWindow,
      }));
      emit(formatRpcResult(reqId, { models }));
      return out;
    }

    if (method === 'agenthub/discover') {
      const sessions = [...this.sessions.values()]
        .filter((s) => s.sessionId.startsWith('osmat_'))
        .map((s) => ({
          sessionId: s.sessionId,
          session_id: s.sessionId,
          title: s.title,
          cwd: s.cwd,
          modelId: s.modelId,
          cancelled: s.cancelled,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          historyCount: s.history.length,
        }));
      emit(formatRpcResult(reqId, { sessions }));
      return out;
    }

    if (method === 'agenthub/history') {
      const sid = readStringParam(params, 'sessionId', 'session_id');
      const session = this.sessions.get(sid);
      if (!session) {
        emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
        return out;
      }
      emit(formatRpcResult(reqId, { sessionId: session.sessionId, items: session.history, history: session.history }));
      return out;
    }

    if (method === 'session/new') {
      const explicitCwd = readStringParam(params, 'cwd');
      if (explicitCwd && (!existsSync(explicitCwd) || !statSync(explicitCwd).isDirectory())) {
        emit(formatRpcError(reqId, -32602, `Invalid params: cwd directory does not exist (${explicitCwd}).`));
        return out;
      }
      const catalog = getBuiltinModelCatalog(this.diyProfile.tierOverrides);
      const defaultModel = catalog[0]?.id ?? 'anthropic/claude-opus-4-6';
      const requestedModel = readStringParam(params, 'modelId', 'model') || defaultModel;
      const now = new Date().toISOString();
      const sessionId = `osmat_${randomUUID()}`;
      const sessionCwd = explicitCwd ? resolve(explicitCwd) : process.cwd();
      const scopedContext = bootstrapScopedAgentContext({
        osmatHomeDir: this.resolveOsmatHomeDir(),
        workspaceDir: sessionCwd,
      });
      const session: AcpSessionState = {
        sessionId,
        cwd: sessionCwd,
        title: readStringParam(params, 'title') || 'Osmat ACP Session',
        modelId: requestedModel,
        harnessMode: typeof params.harnessMode === 'string' ? (params.harnessMode as HarnessMode) : 'auto',
        cancelled: false,
        createdAt: now,
        updatedAt: now,
        history: [],
        entries: [],
        memoryStore: scopedContext.memoryStore,
        skillsRegistry: scopedContext.skillsRegistry,
        context: scopedContext,
      };
      if (this.sessions.size >= MAX_ACP_SESSIONS) {
        let evictId: string | undefined;
        for (const existingKey of this.sessions.keys()) {
          if (!this.activeAborts.has(existingKey)) {
            evictId = existingKey;
            break;
          }
        }
        if (evictId === undefined) evictId = this.sessions.keys().next().value;
        if (evictId !== undefined) {
          this.activeAborts.get(evictId)?.abort();
          this.activeAborts.delete(evictId);
          this.sessionCwds.delete(evictId);
          this.sessions.delete(evictId);
          this.promptCache.invalidate(evictId);
        }
      }
      this.sessions.set(sessionId, session);
      emit(formatRpcResult(reqId, { sessionId, cwd: session.cwd, modelId: session.modelId, createdAt: now }));
      return out;
    }

    if (method === 'session/load') {
      const sid = readStringParam(params, 'sessionId', 'session_id');
      const session = this.sessions.get(sid);
      if (!session) {
        emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
        return out;
      }
      emit(
        formatRpcResult(reqId, {
          sessionId: session.sessionId,
          cwd: session.cwd,
          title: session.title,
          modelId: session.modelId,
          cancelled: session.cancelled,
          items: session.history,
        }),
      );
      return out;
    }

    if (method === 'session/cancel') {
      const sid = readStringParam(params, 'sessionId', 'session_id');
      const session = this.sessions.get(sid);
      if (!session) {
        if (hasId) emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
        return out;
      }
      session.cancelled = true;
      this.activeAborts.get(sid)?.abort();
      session.updatedAt = new Date().toISOString();
      if (hasId) {
        emit(formatRpcResult(reqId, { sessionId: session.sessionId, cancelled: true, stopReason: 'cancelled' }));
      }
      return out;
    }

    if (method === 'session/prompt') {
      const sid = readStringParam(params, 'sessionId', 'session_id');
      return await this.withSessionLock(sid || '__global__', () =>
        this.handlePromptRequest(reqId, params, emit, out),
      );
    }

    if (hasId) emit(formatRpcError(reqId, -32601, `Method not found: ${method}`));
    return out;
  }

  private async handlePromptRequest(
    reqId: string | number | null,
    params: Record<string, unknown>,
    emit: (serialized: string) => void,
    out: string[],
  ): Promise<string[]> {
    const sid = readStringParam(params, 'sessionId', 'session_id');
    const session = this.sessions.get(sid);
    if (!session) {
      emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
      return out;
    }
    const promptText = extractPromptText(params);
    if (!promptText) {
      emit(formatRpcError(reqId, -32602, 'Invalid params: non-empty prompt is required.'));
      return out;
    }

    const requestedBaseUrl = readStringParam(params, 'apiBaseUrl', 'baseUrl');
    const effectiveBaseUrl = requestedBaseUrl || this.apiBaseUrl;
    if (!effectiveBaseUrl && !this.hasCustomStreamer) {
      emit(
        formatRpcError(
          reqId,
          -32005,
          'acp_upstream_unconfigured: Set MAGPIE_BASE_URL / OSMAT_MAGPIE_URL or pass apiBaseUrl to run live ACP turns.',
        ),
      );
      return out;
    }
    const explicitApiKey = readStringParam(params, 'apiKey');
    const allowStoredKey = !requestedBaseUrl || hasSameUrlOrigin(effectiveBaseUrl, this.apiBaseUrl);
    const effectiveApiKey = explicitApiKey || (allowStoredKey ? this.apiKey : '');

    session.cancelled = false;
    if (session.title === 'Osmat ACP Session') session.title = promptText.slice(0, 72);
    const requestedModelId = readStringParam(params, 'modelId', 'model') || session.modelId;
    session.modelId = requestedModelId;

    const catalog = getBuiltinModelCatalog(this.diyProfile.tierOverrides);
    const model =
      catalog.find((m) => m.id === requestedModelId) ??
      classifyMagpieModel({ id: requestedModelId }, this.diyProfile.tierOverrides[requestedModelId]);
    const modeOverride =
      typeof params.harnessMode === 'string' ? (params.harnessMode as HarnessMode) : session.harnessMode;
    const profile = analyzeTaskPrompt(promptText, 'desktop');
    const decision = routeTaskAndModel(model, profile, this.diyProfile, modeOverride);

    const pushUpdate = (sessionUpdate: AcpUpdateKind, detail: Record<string, unknown>): void => {
      emit(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: session.sessionId,
            sessionUpdate,
            update: { sessionUpdate, ...detail },
            ...detail,
          },
        }),
      );
    };

    const nowIso = (): string => new Date().toISOString();
    session.history.push({
      id: `usr_${randomUUID().slice(0, 8)}`,
      role: 'user',
      kind: 'user_message',
      content: promptText,
      timestamp: nowIso(),
      harnessMode: decision.resolvedMode,
      modelId: model.id,
    });

    let workspace: NodeWorkspaceOperations;
    try {
      workspace = this.resolveWorkspace(session.cwd, session.context.osmatHomeDir);
    } catch (wsErr) {
      emit(formatRpcError(reqId, -32602, wsErr instanceof Error ? wsErr.message : 'Invalid session cwd.'));
      return out;
    }
    const maxTurns = typeof params.maxTurns === 'number' && Number.isFinite(params.maxTurns)
      ? Math.max(1, Math.min(32, Math.floor(params.maxTurns)))
      : 16;

    this.activeAborts.get(session.sessionId)?.abort();
    const abort = new AbortController();
    this.activeAborts.set(session.sessionId, abort);
    try {
      session.context.refreshDiskSkills();
      const refreshed = session.context.refreshWorkspaceContext();
      const hostHandlers = createServerHostToolHandlers({
        workspace,
        desktopBridge: this.desktopBridge,
        sessionId: session.sessionId,
        sessionCwds: this.sessionCwds,
        signal: abort.signal,
        onMemoryMutated: () => { session.context.persistMemoryFiles(); },
        onSkillMutated: () => { session.context.persistSkills(); },
      });

      const priorCount = session.entries.length;
      const acpExtras = composeExtraToolRuntimes([
        buildLocalMcpToolsRuntime({ configPaths: refreshed.mcpConfigPaths, signal: abort.signal }),
        buildBgProcessToolsRuntime({ workspaceRoot: workspace.rootDir }),
      ]);
      const loopRes = await runAdaptiveAgentLoop({
        prompt: promptText,
        sessionId: session.sessionId,
        model,
        decision,
        availableModels: getBuiltinModelCatalog(this.diyProfile.tierOverrides),
        diy: this.diyProfile,
        streamTurn: this.streamTurn,
        tieredTools: true,
        contextPolicy: parseContextPolicy(params.contextPolicy),
        promptCache: this.promptCache,
        memoryStore: session.memoryStore,
        skillsRegistry: session.skillsRegistry,
        ...(refreshed.agentsMdContent ? { agentsMdContent: refreshed.agentsMdContent } : {}),
        workspace,
        hostHandlers,
        extraTools: acpExtras.extraTools,
        extraToolExecutor: acpExtras.extraToolExecutor,
        // Non-interactive ACP safety fence: always block catastrophic commands and strict-mode approvals cleanly.
        awaitToolApproval: async (approvalReq) => {
          if (approvalReq.risk === 'critical' || approvalReq.code === 'STRICT_MODE_APPROVAL') {
            return {
              approved: false,
              reason: `ACP non-interactive safety policy blocked "${approvalReq.toolName}" (${approvalReq.code}).`,
            };
          }
          return { approved: true };
        },
        codemodeRunner: (code, cmOpts) =>
          executeQuickJsWasiCodemode(code, {
            ...cmOpts,
            workspace,
            productionOnly: true,
            memoryStore: session.memoryStore,
            hostHandlers,
            signal: cmOpts?.signal ?? abort.signal,
            sessionId: session.sessionId,
          }),
        endpointBase: effectiveBaseUrl,
        apiKey: effectiveApiKey,
        maxTurns,
        priorEntries: session.entries,
        signal: abort.signal,
        onLoopEvent: (ev) => {
          if (ev.type === 'thinking_delta' && ev.delta) {
            pushUpdate('agent_thought_chunk', { content: { type: 'text', text: ev.delta } });
          } else if (ev.type === 'text_delta' && ev.delta) {
            pushUpdate('agent_message_chunk', { content: { type: 'text', text: ev.delta } });
          } else if (ev.type === 'tool_start') {
            pushUpdate('tool_call', {
              toolCallId: ev.toolCallId,
              title: ev.toolName,
              toolName: ev.toolName,
              kind: 'execute',
              status: 'in_progress',
              rawInput: redactMemoryToolInput(ev.toolName, ev.input),
            });
          } else if (ev.type === 'tool_output_delta' && ev.delta) {
            if (!isMemoryToolName(ev.toolName)) {
              pushUpdate('tool_call_update', {
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                status: 'in_progress',
                content: [{ type: 'content', content: { type: 'text', text: ev.delta } }],
              });
            }
          } else if (ev.type === 'tool_end') {
            pushUpdate('tool_call_update', {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              status: ev.isError ? 'failed' : 'completed',
              rawOutput: formatToolContentForAcp(ev.toolName, ev.outputPreview),
            });
          }
        },
      });

      if (loopRes.entries.length > priorCount) {
        session.entries = loopRes.entries;
      }
      if (session.cancelled || abort.signal.aborted) {
        emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: session.sessionId }));
        return out;
      }
      if (!loopRes.ok) {
        emit(formatRpcError(reqId, -32010, loopRes.errorMessage || 'Live model turn failed.'));
        return out;
      }

      const newEntries = loopRes.entries.slice(priorCount);
      for (const entry of newEntries) {
        if (entry.kind === 'assistant') {
          if (entry.thinking) {
            session.history.push({
              id: `${entry.id}_th`,
              role: 'assistant',
              kind: 'agent_thought_chunk',
              content: entry.thinking,
              timestamp: entry.timestamp,
              harnessMode: decision.resolvedMode,
              modelId: entry.modelId || loopRes.resolvedModel || model.id,
            });
          }
          if (entry.content) {
            session.history.push({
              id: entry.id,
              role: 'assistant',
              kind: 'agent_message_chunk',
              content: entry.content,
              timestamp: entry.timestamp,
              harnessMode: decision.resolvedMode,
              modelId: entry.modelId || loopRes.resolvedModel || model.id,
            });
          }
        } else if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
          session.history.push({
            id: entry.id,
            role: 'tool',
            kind: entry.kind === 'tool_call' ? 'tool_call' : 'tool_call_update',
            content: formatToolContentForAcp(entry.toolName, entry.content ?? ''),
            timestamp: entry.timestamp,
            toolName: entry.toolName,
            toolCallId: entry.toolCallId,
            status: entry.toolStatus,
            harnessMode: decision.resolvedMode,
            modelId: entry.modelId || loopRes.resolvedModel || model.id,
          });
        }
      }

      const inputTokens = loopRes.totalUsage.inputTokens;
      const outputTokens = loopRes.totalUsage.outputTokens;
      const cacheReadTokens = loopRes.totalUsage.cacheReadTokens;
      const cacheWriteTokens = loopRes.totalUsage.cacheWriteTokens;
      const usedTokens = inputTokens + outputTokens +
        (loopRes.protocolUsed === 'anthropic-messages' ? cacheReadTokens + cacheWriteTokens : 0);
      pushUpdate('usage_update', {
        used: usedTokens,
        size: model.contextWindow,
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          totalTokens: usedTokens,
          contextWindow: model.contextWindow,
        },
      });

      session.updatedAt = nowIso();
      if (loopRes.pausedForApproval) {
        pushUpdate('agent_message_chunk', {
          content: {
            type: 'text',
            text: `[APPROVAL_REQUIRED:${loopRes.pausedForApproval.code}] ${loopRes.pausedForApproval.reason}`,
          },
        });
      }
      emit(
        formatRpcResult(reqId, {
          stopReason: loopRes.pausedForApproval ? 'approval_required' : 'end_turn',
          sessionId: session.sessionId,
          resolvedMode: decision.resolvedMode,
          modelId: loopRes.resolvedModel || model.id,
          turnsExecuted: loopRes.turnsExecuted,
          ...(loopRes.pausedForApproval ? { pausedForApproval: loopRes.pausedForApproval } : {}),
        }),
      );
      return out;
    } finally {
      if (this.activeAborts.get(session.sessionId) === abort) {
        this.activeAborts.delete(session.sessionId);
      }
    }
  }
}

const isAcpMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isAcpMain) {
  const acp = new OsmatAcpServer();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    // Fast-path bypass: `session/cancel` must abort an active streaming prompt immediately instead of waiting behind it in `chain`!
    if (isCancelRpcLine(line)) {
      void acp.handleRpcLine(line, (outLine) => {
        process.stdout.write(`${outLine}\n`);
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'ACP internal error';
        process.stdout.write(`${formatRpcError(null, -32603, msg)}\n`);
      });
      return;
    }
    chain = chain
      .then(async () => {
        await acp.handleRpcLine(line, (outLine) => {
          process.stdout.write(`${outLine}\n`);
        });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'ACP internal error';
        process.stdout.write(`${formatRpcError(null, -32603, msg)}\n`);
      });
  });
}

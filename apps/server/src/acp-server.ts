import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  HarnessMode,
  OsmatDiyProfile,
  ResolvedHarnessMode,
  SessionTreeEntry,
  SkillsRegistryPort,
  WireStreamFn,
} from '@osmat/protocol';
import { isReasoningEffort, parseContextPolicy } from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop, DeclarativeMemoryStore, SessionPromptCache } from '@osmat/harness';
import {
  DEFAULT_DIY_PROFILE,
  classifyMagpieModel,
  cloneDiyProfile,
  getBuiltinModelCatalog,
} from '@osmat/plugins';
import { createAcpToolOutputStreamRedactor, redactMemoryToolInput } from './acp-memory-redaction.js';
import {
  DEFAULT_ACP_IMAGE_PROMPT,
  appendLoopEntriesToAcpHistory,
  asObject,
  attachAcpStdioServer,
  extractPromptPayload,
  isCancelRpcLine,
  normalizeAcpSessionId,
  readAcpMetaString,
  readStringParam,
  redactAcpHistoryItems,
  resolveAcpSession,
  resolveWireSessionId,
} from './acp-session-helpers.js';
import { buildBgProcessToolsRuntime, stopAllBackgroundProcesses } from './bg-process-manager.js';
import { bootstrapScopedAgentContext, type ScopedAgentContext } from './context-bootstrap.js';
import { DesktopNativeBridge } from './desktop-bridge.js';
import { composeExtraToolRuntimes } from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime, disposeLocalMcpPool } from './mcp-client.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { createMultiProtocolWireStreamer, createServerHostToolHandlers } from './production-executors.js';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import { CollabRuntime, parseDispatchMode, parseWriteScopeInput } from './routes-collab.js';
import { SERVER_VERSION } from './routes-v2.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

export interface OsmatAcpServerOptions {
  apiBaseUrl?: string;
  apiKey?: string;
  streamTurn?: WireStreamFn;
  dataDir?: string;
}

export type AcpUpdateKind =
  | 'agent_thought_chunk'
  | 'tool_call'
  | 'tool_call_update'
  | 'agent_message_chunk'
  | 'usage_update';

export type AcpHistoryKind = 'thinking' | 'message' | 'tool';

export interface AcpHistoryItem {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  kind: AcpHistoryKind | 'user_message' | AcpUpdateKind;
  text?: string;
  content: string;
  timestamp: string;
  label?: string;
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
  skillsRegistry: SkillsRegistryPort;
  context: ScopedAgentContext;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function formatRpcResult(id: string | number | null, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function formatRpcError(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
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

export { isCancelRpcLine };

/**
 * Newline-delimited JSON-RPC 2.0 server implementing AgentHub ACP v1.0
 * (`initialize`, `agenthub/*`, `session/*`, streaming `session/update` notifications).
 */
export class OsmatAcpServer {
  private readonly promptCache = new SessionPromptCache();
  private readonly sessions = new Map<string, AcpSessionState>();
  private readonly activeAborts = new Map<string, AbortController>();
  private readonly cancelGenerations = new Map<string, number>();
  private readonly sessionLocks = new Map<string, Promise<unknown>>();
  private disposePromise: Promise<void> | null = null;
  private readonly workspaces = new Map<string, NodeWorkspaceOperations>();
  private readonly sessionCwds = new Map<string, string>();
  private readonly protectedDataDir: string;
  private readonly dataDir?: string;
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
    this.dataDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : undefined;
    this.protectedDataDir = this.dataDir ?? resolveDefaultOsmatHomeDir();
  }

  private resolveWorkspace(cwd: string, protectedDataDir = this.protectedDataDir): NodeWorkspaceOperations {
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
    return resolveAcpSession(this.sessions, sessionId)?.session;
  }

  abortAllActiveRuns(): number {
    const targetIds = new Set<string>([...this.activeAborts.keys(), ...this.sessionLocks.keys()]);
    let abortedCount = 0;
    const now = new Date().toISOString();
    for (const sessionId of targetIds) {
      this.cancelGenerations.set(sessionId, (this.cancelGenerations.get(sessionId) ?? 0) + 1);
      const session = this.sessions.get(sessionId);
      if (session) {
        session.cancelled = true;
        session.updatedAt = now;
      }
      const controller = this.activeAborts.get(sessionId);
      if (controller) {
        if (!controller.signal.aborted) controller.abort();
        abortedCount += 1;
      }
    }
    return abortedCount;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.abortAllActiveRuns();
    const activeLocks = [...this.sessionLocks.values()];
    this.disposePromise = Promise.allSettled([
      stopAllBackgroundProcesses(),
      disposeLocalMcpPool(),
      ...activeLocks,
    ]).then(() => undefined);
    return this.disposePromise;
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

    try {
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
        const session = resolveAcpSession(this.sessions, sid)?.session;
        if (!session) {
          emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
          return out;
        }
        const items = redactAcpHistoryItems(session.history);
        emit(formatRpcResult(reqId, { sessionId: session.sessionId, items, history: items }));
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
        const requestedModel = readStringParam(params, 'modelId', 'model') || readAcpMetaString(params, 'model') || defaultModel;
        const now = new Date().toISOString();
        const sessionId = `osmat_${randomUUID()}`;
        const sessionCwd = explicitCwd ? resolve(explicitCwd) : process.cwd();
        const scopedContext = bootstrapScopedAgentContext({
          osmatHomeDir: this.dataDir ?? resolveDefaultOsmatHomeDir(),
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
            this.cancelGenerations.delete(evictId);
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
        const session = resolveAcpSession(this.sessions, sid)?.session;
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
            items: redactAcpHistoryItems(session.history),
          }),
        );
        return out;
      }

      if (method === 'session/cancel') {
        const sid = readStringParam(params, 'sessionId', 'session_id');
        const resolved = resolveAcpSession(this.sessions, sid);
        if (!resolved) {
          if (hasId) emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
          return out;
        }
        const { session } = resolved;
        this.cancelGenerations.set(session.sessionId, (this.cancelGenerations.get(session.sessionId) ?? 0) + 1);
        session.cancelled = true;
        this.activeAborts.get(session.sessionId)?.abort();
        session.updatedAt = new Date().toISOString();
        if (hasId) {
          emit(formatRpcResult(reqId, { sessionId: session.sessionId, cancelled: true, stopReason: 'cancelled' }));
        }
        return out;
      }

      if (method === 'session/prompt') {
        const sid = readStringParam(params, 'sessionId', 'session_id');
        const lockKey = normalizeAcpSessionId(sid) || '__global__';
        const cancelGen = this.cancelGenerations.get(lockKey) ?? 0;
        return await this.withSessionLock(lockKey, () =>
          this.handlePromptRequest(reqId, params, emit, out, cancelGen),
        );
    }

      if (hasId) emit(formatRpcError(reqId, -32601, `Method not found: ${method}`));
      return out;
    } catch (err) {
      if (hasId) {
        emit(formatRpcError(reqId, -32603, err instanceof Error ? err.message : String(err)));
      }
      return out;
    }
  }

  private async handlePromptRequest(
    reqId: string | number | null,
    params: Record<string, unknown>,
    emit: (serialized: string) => void,
    out: string[],
    expectedCancelGen: number,
  ): Promise<string[]> {
    const sid = readStringParam(params, 'sessionId', 'session_id');
    const session = resolveAcpSession(this.sessions, sid)?.session;
    if (!session) {
      emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
      return out;
    }
    if ((this.cancelGenerations.get(session.sessionId) ?? 0) !== expectedCancelGen) {
      emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: session.sessionId }));
      return out;
    }
    const { text: rawPromptText, images: promptImages } = extractPromptPayload(params);
    if (!rawPromptText && !promptImages?.length) {
      emit(formatRpcError(reqId, -32602, 'Invalid params: non-empty prompt is required.'));
      return out;
    }
    const promptText = rawPromptText || DEFAULT_ACP_IMAGE_PROMPT;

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
    const nextTitle = session.title === 'Osmat ACP Session' ? promptText.slice(0, 72) : session.title;
    const requestedModelId =
      readStringParam(params, 'modelId', 'model') || readAcpMetaString(params, 'model') || session.modelId;
    const requestedEffort = readStringParam(params, 'effort') || readAcpMetaString(params, 'effort');
    session.modelId = requestedModelId;

    const catalog = getBuiltinModelCatalog(this.diyProfile.tierOverrides);
    const model =
      catalog.find((m) => m.id === requestedModelId) ??
      classifyMagpieModel({ id: requestedModelId }, this.diyProfile.tierOverrides[requestedModelId]);
    const modeOverride =
      typeof params.harnessMode === 'string' ? (params.harnessMode as HarnessMode) : session.harnessMode;
    const profile = analyzeTaskPrompt(promptText, 'desktop');
    const decision = routeTaskAndModel(model, profile, this.diyProfile, modeOverride);
    if (isReasoningEffort(requestedEffort) && model.supportedEfforts.includes(requestedEffort)) {
      decision.recommendedEffort = requestedEffort;
    }

    const updateSessionId = resolveWireSessionId(sid, session.sessionId);
    const pushUpdate = (sessionUpdate: AcpUpdateKind, detail: Record<string, unknown>): void => {
      emit(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: updateSessionId,
            sessionUpdate,
            update: { sessionUpdate, ...detail },
            ...detail,
          },
        }),
      );
    };

    const nowIso = (): string => new Date().toISOString();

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

    const collab = new CollabRuntime({ workspace, dataDir: this.dataDir });
    this.activeAborts.get(session.sessionId)?.abort();
    const abort = new AbortController();
    this.activeAborts.set(session.sessionId, abort);
    if ((this.cancelGenerations.get(session.sessionId) ?? 0) !== expectedCancelGen) {
      abort.abort();
      if (this.activeAborts.get(session.sessionId) === abort) this.activeAborts.delete(session.sessionId);
      collab.close();
      emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: session.sessionId }));
      return out;
    }
    let currentTurn = 0;
    let pendingTurnText = '';
    let pendingTurnThinking = '';
    let release: (() => void) | undefined;
    const streamRedactor = createAcpToolOutputStreamRedactor();
    const isCancelled = (): boolean =>
      session.cancelled ||
      abort.signal.aborted ||
      (this.cancelGenerations.get(session.sessionId) ?? 0) !== expectedCancelGen;
    try {
      const requestedSlotId = typeof params.slotId === 'string' && params.slotId.trim() ? params.slotId.trim() : undefined;
      const requestedCollabMode = parseDispatchMode(params.collabMode);
      const target = collab.resolveRunWorkspaceTarget({
        workspaceRoot: workspace.rootDir,
        slotId: requestedSlotId,
        collabMode: requestedCollabMode,
      });
      if (!target.ok) {
        emit(formatRpcError(reqId, -32602, target.error));
        return out;
      }
      const runWorkspace = target.effectiveRoot === workspace.rootDir
        ? workspace
        : this.resolveWorkspace(target.effectiveRoot, session.context.osmatHomeDir);
      const prep = collab.prepareRunWorkspace({
        runId: randomUUID(),
        sessionId: session.sessionId,
        workspaceRoot: runWorkspace.rootDir,
        baseWorkspace: runWorkspace,
        agentLabel: 'osmat-acp',
        taskTitle: nextTitle,
        collabMode: requestedCollabMode,
        writeScope: parseWriteScopeInput(params.writeScope),
        slotId: requestedSlotId,
      });
      if (!prep.ok) {
        emit(formatRpcError(reqId, -32602, prep.error || 'Workspace collaboration lease rejected.'));
        return out;
      }
      release = prep.release;
      session.title = nextTitle;
      session.history.push({
        id: `usr_${randomUUID().slice(0, 8)}`,
        role: 'user',
        kind: 'message',
        text: promptText,
        content: promptText,
        status: 'completed',
        timestamp: nowIso(),
        harnessMode: decision.resolvedMode,
        modelId: model.id,
      });
      session.memoryStore = session.context.reloadMemoryFromDisk();
      session.context.refreshDiskSkills(prep.workspace.rootDir);
      const refreshed = session.context.refreshWorkspaceContext(prep.workspace.rootDir);
      const hostHandlers = createServerHostToolHandlers({
        shellError: prep.shellError,
        workspace: prep.workspace,
        desktopBridge: this.desktopBridge,
        sessionId: session.sessionId,
        sessionCwds: this.sessionCwds,
        signal: abort.signal,
        onMemoryMutated: (_state, target) => { session.context.persistMemoryFiles(target); },
        onSkillMutated: () => { session.context.persistSkills(); },
      });

      const priorCount = session.entries.length;
      const acpExtras = composeExtraToolRuntimes([
        buildLocalMcpToolsRuntime({
          osmatHomeDir: session.context.osmatHomeDir,
          workspaceRoot: prep.effectiveRoot,
          signal: abort.signal,
        }),
        buildBgProcessToolsRuntime({
          workspaceRoot: prep.effectiveRoot, shellError: prep.shellError, readonly: prep.mode === 'readonly',
        }),
      ]);
      const loopRes = await runAdaptiveAgentLoop({
        prompt: promptText,
        ...(promptImages ? { images: promptImages } : {}),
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
        workspace: prep.workspace,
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
            workspace: prep.workspace,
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
          if (ev.type === 'turn_start') {
            currentTurn = ev.turn;
            pendingTurnText = '';
            pendingTurnThinking = '';
          } else if (ev.type === 'thinking_delta' && ev.delta) {
            pendingTurnThinking += ev.delta;
            pushUpdate('agent_thought_chunk', { content: { type: 'text', text: ev.delta } });
          } else if (ev.type === 'text_delta' && ev.delta) {
            pendingTurnText += ev.delta;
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
            const text = streamRedactor.processDelta(ev.toolCallId, ev.toolName, ev.delta);
            if (text !== null) {
              pushUpdate('tool_call_update', {
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                status: 'in_progress',
                content: [{ type: 'content', content: { type: 'text', text } }],
              });
            }
          } else if (ev.type === 'tool_end') {
            pushUpdate('tool_call_update', {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              status: ev.isError ? 'failed' : 'completed',
              rawOutput: streamRedactor.formatToolEnd(ev.toolCallId, ev.toolName, ev.outputPreview),
            });
          }
        },
      });

      const wasCancelled = isCancelled();
      if (loopRes.entries.length > priorCount) {
        session.entries = loopRes.entries;
      }
      const newEntries = session.entries.slice(priorCount);
      if (wasCancelled && (pendingTurnText || pendingTurnThinking)) {
        const recordedAssistantCount = newEntries.filter((e) => e.kind === 'assistant').length;
        if (recordedAssistantCount < Math.max(1, currentTurn)) {
          const partialEntry: SessionTreeEntry = {
            id: `${session.sessionId}-aborted-${randomUUID().slice(0, 8)}`,
            parentId: session.entries.at(-1)?.id ?? null,
            timestamp: nowIso(),
            harnessMode: decision.resolvedMode,
            modelId: loopRes.resolvedModel || model.id,
            kind: 'assistant',
            title: 'Cancelled Partial Assistant Reply',
            content: pendingTurnText,
            ...(pendingTurnThinking ? { thinking: pendingTurnThinking } : {}),
          };
          session.entries = [...session.entries, partialEntry];
          newEntries.push(partialEntry);
        }
      }
      appendLoopEntriesToAcpHistory({
        history: session.history,
        entries: newEntries,
        resolvedMode: decision.resolvedMode,
        fallbackModelId: loopRes.resolvedModel || model.id,
      });
      session.updatedAt = nowIso();
      if (!wasCancelled && !loopRes.ok) {
        emit(formatRpcError(reqId, -32010, loopRes.errorMessage || 'Live model turn failed.'));
        return out;
      }

      const inputTokens = loopRes.totalUsage.inputTokens;
      const outputTokens = loopRes.totalUsage.outputTokens;
      const cacheReadTokens = loopRes.totalUsage.cacheReadTokens;
      const cacheWriteTokens = loopRes.totalUsage.cacheWriteTokens;
      const totalInputTokens =
        loopRes.totalUsage.totalInputTokens ??
        loopRes.totalUsage.cacheInputTokens ??
        (loopRes.protocolUsed === 'anthropic-messages'
          ? inputTokens + cacheReadTokens + cacheWriteTokens
          : inputTokens);
      const usedTokens = totalInputTokens + outputTokens;
      pushUpdate('usage_update', {
        used: usedTokens,
        size: model.contextWindow,
        usage: {
          inputTokens,
          totalInputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          totalTokens: usedTokens,
          contextWindow: model.contextWindow,
          ...(loopRes.totalUsage.reported !== undefined ? { reported: loopRes.totalUsage.reported } : {}),
        },
      });

      session.updatedAt = nowIso();
      if (wasCancelled) {
        emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: session.sessionId }));
        return out;
      }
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
    } catch (err) {
      if (isCancelled()) {
        emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: session.sessionId }));
      } else {
        emit(formatRpcError(reqId, -32603, err instanceof Error ? err.message : String(err)));
      }
      return out;
    } finally {
      streamRedactor.clear();
      release?.();
      collab.close();
      if (this.activeAborts.get(session.sessionId) === abort) {
        this.activeAborts.delete(session.sessionId);
      }
    }
  }
}

const isAcpMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isAcpMain) {
  const acp = new OsmatAcpServer(undefined, { dataDir: process.env.OSMAT_DATA_DIR?.trim() || resolveDefaultOsmatHomeDir() });
  attachAcpStdioServer(acp, process.stdin, process.stdout, { registerSignals: true });
}

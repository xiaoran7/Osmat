import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  HarnessMode,
  OsmatDiyProfile,
  SessionTreeEntry,
  SkillsRegistryPort,
  WireStreamFn,
} from '@osmat/protocol';
import { isReasoningEffort, parseContextPolicy } from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop, DeclarativeMemoryStore, SessionPromptCache } from '@osmat/harness';
import {
  DEFAULT_DIY_PROFILE,
  classifyModel,
  cloneDiyProfile,
  getDefaultModelCatalog,
} from '@osmat/plugins';
import {
  AcpSessionStore,
  buildAcpCompactionUsageUpdatePayload,
  buildAcpUsageUpdatePayload,
  formatDiscoverSessionRow,
  hydratePersistedAcpSession,
  recoverCaughtAcpTurn,
  settleCompletedAcpTurn,
  toAcpSessionMetadata,
  type AcpHistoryItem,
  type AcpHistoryKind,
  type AcpTurnPreSnapshot,
  type AcpUpdateKind,
} from './acp-session-store.js';
import { createAcpLoopStreamGuard } from './acp-stream-guard.js';
import { createServerHookRunner } from './hooks-runner.js';
import {
  DEFAULT_ACP_IMAGE_PROMPT,
  asObject,
  attachAcpStdioServer,
  extractPromptPayload,
  formatRpcError,
  formatRpcResult,
  hasSameUrlOrigin,
  isCancelRpcLine,
  normalizeAcpSessionId,
  readAcpMetaString,
  readStringParam,
  redactAcpHistoryItems,
  resolveAcpSession,
  resolveWireSessionId,
} from './acp-session-helpers.js';
import { BackgroundProcessManager, buildBgProcessToolsRuntime, formatBgProcessScopeKey } from './bg-process-manager.js';
import { bootstrapScopedAgentContext, type ScopedAgentContext } from './context-bootstrap.js';
import { DesktopNativeBridge } from './desktop-bridge.js';
import { composeExtraToolRuntimes } from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime, releaseMcpPoolOwner } from './mcp-client.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { createMultiProtocolWireStreamer, createServerHostToolHandlers } from './production-executors.js';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import { CollabRuntime, parseDispatchMode, parseWriteScopeInput } from './routes-collab.js';
import { SERVER_VERSION } from './routes-v2.js';
import { parseRequestedPermissionPolicy } from './runtime-permission-policy.js';
import { NodeWorkspaceOperations } from './workspace-ops.js';

export interface OsmatAcpServerOptions {
  apiBaseUrl?: string;
  apiKey?: string;
  streamTurn?: WireStreamFn;
  dataDir?: string;
}

export type { AcpHistoryItem, AcpHistoryKind, AcpUpdateKind };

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
  liveHistory?: () => AcpHistoryItem[];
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
  private readonly sessionStore: AcpSessionStore | null;
  private readonly desktopBridge = new DesktopNativeBridge();
  private readonly bgProcessManager = new BackgroundProcessManager();
  private readonly mcpOwnerId = `acp:${randomUUID()}`;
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
    this.sessionStore = this.dataDir ? new AcpSessionStore(this.dataDir) : null;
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

  private touchCachedSession(sessionId: string, session: AcpSessionState): void {
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, session);
  }

  private evictIdleLruIfFull(): void {
    if (this.sessions.size < MAX_ACP_SESSIONS) return;
    for (const existingKey of this.sessions.keys()) {
      if (this.activeAborts.has(existingKey) || this.sessionLocks.has(existingKey)) continue;
      this.cancelGenerations.delete(existingKey);
      this.sessionCwds.delete(existingKey);
      this.sessions.delete(existingKey);
      this.promptCache.invalidate(existingKey);
      break;
    }
  }

  private resolveOrLoadSession(rawSessionId: string): { sessionId: string; session: AcpSessionState } | undefined {
    const cached = resolveAcpSession(this.sessions, rawSessionId);
    if (cached && !this.activeAborts.has(cached.sessionId) &&
        this.sessionStore?.hasNewerHistory(cached.sessionId, cached.session.history.length)) {
      this.sessions.delete(cached.sessionId);
      this.promptCache.invalidate(cached.sessionId);
    } else if (cached) {
      this.touchCachedSession(cached.sessionId, cached.session);
      this.sessionStore?.touchSession(cached.sessionId, new Date().toISOString());
      return cached;
    }
    if (!this.sessionStore) return undefined;
    const persisted = this.sessionStore.loadSession(rawSessionId);
    if (!persisted) return undefined;
    const session = hydratePersistedAcpSession(persisted, this.protectedDataDir);
    this.evictIdleLruIfFull();
    this.sessions.set(session.sessionId, session);
    this.sessionStore.touchSession(session.sessionId, new Date().toISOString());
    return { sessionId: session.sessionId, session };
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
        this.sessionStore?.updateSessionStatus(sessionId, { cancelled: true, updatedAt: now });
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
      this.bgProcessManager.stopAll(),
      releaseMcpPoolOwner(this.mcpOwnerId),
      ...activeLocks,
    ]).then(() => {
      this.sessionStore?.close();
    });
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

    if (this.disposePromise) {
      if (hasId) {
        emit(formatRpcError(reqId, -32000, 'ACP server is disposed.'));
      }
      return out;
    }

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
        const models = getDefaultModelCatalog(this.diyProfile.tierOverrides).map((m) => ({
          id: m.id,
          name: m.id,
          display_name: m.displayName,
          context_window: m.contextWindow,
        }));
        emit(formatRpcResult(reqId, { models }));
        return out;
      }

      if (method === 'agenthub/discover') {
        const sessions = this.sessionStore
          ? this.sessionStore.listSessions().map(formatDiscoverSessionRow)
          : [...this.sessions.values()]
              .filter((s) => s.sessionId.startsWith('osmat_'))
              .map(formatDiscoverSessionRow);
        emit(formatRpcResult(reqId, { sessions }));
        return out;
      }

      if (method === 'agenthub/history') {
        const sid = readStringParam(params, 'sessionId', 'session_id');
        const session = this.resolveOrLoadSession(sid)?.session;
        if (!session) {
          emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
          return out;
        }
        const items = redactAcpHistoryItems(session.history.concat(session.liveHistory?.() ?? []));
        emit(formatRpcResult(reqId, { sessionId: session.sessionId, items, history: items }));
        return out;
      }

      if (method === 'session/new') {
        const explicitCwd = readStringParam(params, 'cwd');
        if (explicitCwd && (!existsSync(explicitCwd) || !statSync(explicitCwd).isDirectory())) {
          emit(formatRpcError(reqId, -32602, `Invalid params: cwd directory does not exist (${explicitCwd}).`));
          return out;
        }
        const catalog = getDefaultModelCatalog(this.diyProfile.tierOverrides);
        const defaultModel = catalog[0]?.id ?? 'anthropic/claude-opus-4-6';
        const requestedModel = readStringParam(params, 'modelId', 'model') || readAcpMetaString(params, 'model') || defaultModel;
        const now = new Date().toISOString();
        const sessionId = `osmat_${randomUUID()}`;
        const sessionCwd = explicitCwd ? resolve(explicitCwd) : process.cwd();
        const scopedContext = bootstrapScopedAgentContext({
          osmatHomeDir: this.protectedDataDir,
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
        this.evictIdleLruIfFull();
        this.sessions.set(sessionId, session);
        this.sessionStore?.createSession(toAcpSessionMetadata(session, now));
        emit(formatRpcResult(reqId, { sessionId, cwd: session.cwd, modelId: session.modelId, createdAt: now }));
        return out;
      }

      if (method === 'session/load') {
        const sid = readStringParam(params, 'sessionId', 'session_id');
        const session = this.resolveOrLoadSession(sid)?.session;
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
            items: redactAcpHistoryItems(session.history.concat(session.liveHistory?.() ?? [])),
          }),
        );
        return out;
      }

      if (method === 'session/cancel') {
        const sid = readStringParam(params, 'sessionId', 'session_id');
        const resolved = this.resolveOrLoadSession(sid);
        if (!resolved) {
          if (hasId) emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
          return out;
        }
        const { session } = resolved;
        this.cancelGenerations.set(session.sessionId, (this.cancelGenerations.get(session.sessionId) ?? 0) + 1);
        session.cancelled = true;
        this.activeAborts.get(session.sessionId)?.abort();
        const now = new Date().toISOString();
        session.updatedAt = now;
        this.sessionStore?.updateSessionStatus(session.sessionId, { cancelled: true, updatedAt: now, lastAccessedAt: now });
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
    if (this.disposePromise) {
      emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: normalizeAcpSessionId(sid) }));
      return out;
    }
    const session = this.resolveOrLoadSession(sid)?.session;
    if (!session) {
      emit(formatRpcError(reqId, -32004, `ACP session not found: ${sid}`));
      return out;
    }
    if ((this.cancelGenerations.get(session.sessionId) ?? 0) !== expectedCancelGen) {
      emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: session.sessionId }));
      return out;
    }
    const { text: rawPromptText, images: promptImages, rawImageCount } = extractPromptPayload(params);
    if (rawImageCount > (promptImages?.length ?? 0)) {
      emit(
        formatRpcError(
          reqId,
          -32602,
          'Invalid params: image attachments must be PNG/JPEG/WebP/GIF within size limits.',
        ),
      );
      return out;
    }
    if (!rawPromptText && !promptImages?.length) {
      emit(formatRpcError(reqId, -32602, 'Invalid params: non-empty prompt is required.'));
      return out;
    }
    const requestedPermissionPolicy = parseRequestedPermissionPolicy(params.permissionPolicy);
    if (params.permissionPolicy !== undefined && !requestedPermissionPolicy) {
      emit(
        formatRpcError(
          reqId,
          -32602,
          'Invalid params: permissionPolicy must be one of "plan", "strict", "auto", or "full".',
        ),
      );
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

    const nextTitle = session.title === 'Osmat ACP Session' ? promptText.slice(0, 72) : session.title;
    const requestedModelId =
      readStringParam(params, 'modelId', 'model') || readAcpMetaString(params, 'model') || session.modelId;
    const requestedEffort = readStringParam(params, 'effort') || readAcpMetaString(params, 'effort');
    const preTurnSnap: AcpTurnPreSnapshot = {
      prevTitle: session.title,
      prevModelId: session.modelId,
      prevCancelled: session.cancelled,
      prevUpdatedAt: session.updatedAt,
      priorEntryCount: session.entries.length,
      priorHistoryCount: session.history.length,
      nextTitle,
      requestedModelId,
    };

    const catalog = getDefaultModelCatalog(this.diyProfile.tierOverrides);
    const model =
      catalog.find((m) => m.id === requestedModelId) ??
      classifyModel({ id: requestedModelId }, this.diyProfile.tierOverrides[requestedModelId]);
    const modeOverride =
      typeof params.harnessMode === 'string' ? (params.harnessMode as HarnessMode) : session.harnessMode;
    const profile = analyzeTaskPrompt(promptText, 'desktop');
    if (promptImages?.length) profile.hasVisualInput = true;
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
    const streamGuard = createAcpLoopStreamGuard(pushUpdate, decision.resolvedMode, model.id);
    let release: (() => void) | undefined;
    let loopFinished = false;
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
      session.cancelled = false;
      const userTimestamp = nowIso();
      session.history.push({
        id: `usr_${randomUUID().slice(0, 8)}`,
        role: 'user',
        kind: 'message',
        text: promptText,
        content: promptText,
        status: 'completed',
        timestamp: userTimestamp,
        harnessMode: decision.resolvedMode,
        modelId: model.id,
      });
      session.liveHistory = streamGuard.snapshot;
      const [reloadedMemory, , refreshed] = await Promise.all([
        session.context.reloadMemoryFromDiskAsync(),
        session.context.refreshDiskSkillsAsync(prep.workspace.rootDir),
        session.context.refreshWorkspaceContextAsync(prep.workspace.rootDir),
      ]);
      session.memoryStore = reloadedMemory;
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

      const acpExtras = composeExtraToolRuntimes([
        buildLocalMcpToolsRuntime({
          osmatHomeDir: session.context.osmatHomeDir,
          workspaceRoot: prep.effectiveRoot,
          ownerId: this.mcpOwnerId,
          signal: abort.signal,
        }),
        buildBgProcessToolsRuntime({
          workspaceRoot: prep.effectiveRoot,
          manager: this.bgProcessManager,
          sessionId: session.sessionId,
          scopeKey: formatBgProcessScopeKey(prep),
          shellError: prep.shellError,
          readonly: prep.mode === 'readonly',
        }),
      ]);
      const coordinationContext = prep.coordinationContext?.trim();
      const loopRes = await runAdaptiveAgentLoop({
        prompt: promptText,
        ...(promptImages ? { images: promptImages } : {}),
        sessionId: session.sessionId,
        model,
        decision,
        availableModels: [model],
        diy: this.diyProfile,
        streamTurn: this.streamTurn,
        tieredTools: params.tieredTools !== false,
        contextPolicy: parseContextPolicy(params.contextPolicy),
        ...(requestedPermissionPolicy ? { permissionPolicy: requestedPermissionPolicy } : {}),
        promptCache: this.promptCache,
        memoryStore: session.memoryStore,
        skillsRegistry: session.skillsRegistry,
        ...(coordinationContext ? { coordinationContext } : {}),
        ...(refreshed.agentsMdContent ? { agentsMdContent: refreshed.agentsMdContent } : {}),
        workspace: prep.workspace,
        hostHandlers,
        extraTools: acpExtras.extraTools,
        extraToolExecutor: acpExtras.extraToolExecutor,
        hookRunner: createServerHookRunner({ osmatHomeDir: session.context.osmatHomeDir, workspaceRoot: prep.effectiveRoot }),
        // Non-interactive ACP safety fence: fail closed on all tool approval requests.
        awaitToolApproval: async (approvalReq) => ({
          approved: false,
          reason: `ACP non-interactive safety policy blocked "${approvalReq.toolName}" (${approvalReq.code}).`,
        }),
        codemodeRunner: (code, cmOpts) =>
          executeQuickJsWasiCodemode(code, {
            ...cmOpts,
            workspace: prep.workspace,
            productionOnly: true,
            memoryStore: cmOpts?.memoryStore === undefined ? session.memoryStore : cmOpts.memoryStore,
            hostHandlers: cmOpts?.hostHandlers ?? hostHandlers,
            signal: cmOpts?.signal ?? abort.signal,
            sessionId: cmOpts?.sessionId ?? session.sessionId,
          }),
        endpointBase: effectiveBaseUrl,
        apiKey: effectiveApiKey,
        maxTurns,
        priorEntries: session.entries,
        signal: abort.signal,
        onEntry: streamGuard.onEntry,
        onLoopEvent: streamGuard.onLoopEvent,
      });

      loopFinished = true;
      delete session.liveHistory;
      const wasCancelled =
        session.cancelled ||
        abort.signal.aborted ||
        (this.cancelGenerations.get(session.sessionId) ?? 0) !== expectedCancelGen;
      const persistedTurn = settleCompletedAcpTurn({
        session,
        store: this.sessionStore,
        snap: preTurnSnap,
        loopEntries: loopRes.entries,
        resolvedMode: decision.resolvedMode,
        fallbackModelId: loopRes.resolvedModel || model.id,
        wasCancelled,
        partial: wasCancelled || !loopRes.ok ? streamGuard.partial() : undefined,
        settledAt: nowIso(),
      });
      if (!wasCancelled && !loopRes.ok) {
        emit(formatRpcError(reqId, -32010, loopRes.errorMessage || 'Live model turn failed.'));
        return out;
      }

      if (!wasCancelled || persistedTurn) {
        if (loopRes.turnsExecuted > 0) {
          pushUpdate('usage_update', buildAcpUsageUpdatePayload(loopRes, model.contextWindow));
        } else {
          const compactionUsage = buildAcpCompactionUsageUpdatePayload(
            loopRes.entries.slice(preTurnSnap.priorEntryCount),
            model.contextWindow,
          );
          if (compactionUsage) {
            pushUpdate('usage_update', compactionUsage);
          }
        }
      }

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
      const wasCancelled =
        session.cancelled ||
        abort.signal.aborted ||
        (this.cancelGenerations.get(session.sessionId) ?? 0) !== expectedCancelGen;
      delete session.liveHistory;
      if (!loopFinished) recoverCaughtAcpTurn({
        session,
        store: this.sessionStore,
        snap: preTurnSnap,
        entries: streamGuard.entries,
        resolvedMode: decision.resolvedMode,
        modelId: model.id,
        wasCancelled,
        partial: streamGuard.partial(),
        caughtAt: nowIso(),
      });
      if (wasCancelled) {
        emit(formatRpcResult(reqId, { stopReason: 'cancelled', sessionId: session.sessionId }));
      } else {
        emit(formatRpcError(reqId, -32603, err instanceof Error ? err.message : String(err)));
      }
      return out;
    } finally {
      streamGuard.clear();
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

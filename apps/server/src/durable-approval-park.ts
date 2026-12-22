/**
 * Durable Parked Approval Store & Post-Restart Run Resumption (`durable-approval-park.ts`).
 * Persists `ParkedRunTicket` + minimal resume descriptors in SQLite and orchestrates
 * atomic, epoch-fenced continuation of `runAdaptiveAgentLoop` after server restarts.
 * Author: Tanner
 */
import type {
  ExecutionPlane,
  HarnessMode,
  ModelStrengthProfile,
  ParkedRunTicket,
  PermissionPolicy,
  RunStreamSseEvent,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '@osmat/harness';
import { getBuiltinModelCatalog } from '@osmat/plugins';
import { buildBgProcessToolsRuntime } from './bg-process-manager.js';
import { buildCrossDeviceAgentToolsRuntime } from './cross-device-bridge.js';
import { buildDovetAgentToolsRuntime, composeExtraToolRuntimes } from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime } from './mcp-client.js';
import type { ParkedApprovalSqliteRow, ProductSqliteEngine } from './product-sqlite.js';
import type { ActiveRunSummary, PendingRunApprovalSummary } from './product-store-helpers.js';
import { createMultiProtocolWireStreamer, createServerHostToolHandlers } from './production-executors.js';
import { executeQuickJsWasiCodemode } from './quickjs-runner.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import {
  getOrCreateWorkspaceOps,
  probeHostCapabilities,
  readWorkspaceAgentsMd,
  resolveModelDescriptor,
} from './routes-product-runtime.js';
import { discoverMagpieModelsReadOnly, resolveEffectiveUpstreamBase } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export interface ParkedApprovalResumeDescriptor {
  runId: string;
  sessionId: string;
  approvalId: string;
  toolCallId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  code: string;
  reason: string;
  risk: 'medium' | 'high' | 'critical';
  replaySafety: 'safe' | 'unsafe';
  activeLeafId?: string | null;
  modelId: string;
  harnessMode: HarnessMode;
  permissionPolicy: PermissionPolicy;
  executionPlane: ExecutionPlane;
  strengthProfile: ModelStrengthProfile;
  workspacePath?: string;
  maxTurns: number;
  tieredTools: boolean;
  createdAt: string;
}

export interface DurableParkedApprovalRecord {
  ticket: ParkedRunTicket;
  descriptor: ParkedApprovalResumeDescriptor;
}

export type DurableParkedLookupResult =
  | { found: false }
  | { found: true; corrupt: true; approvalId: string; message: string }
  | { found: true; corrupt: false; record: DurableParkedApprovalRecord };

const READONLY_REPLAY_SAFE_TOOLS = new Set([
  'read_file',
  'list_dir',
  'grep_search',
  'search_files',
  'find_files',
  'web_search',
  'fetch_url',
  'memory_read',
  'skill_view',
]);

const VALID_HARNESS_MODES = new Set<HarnessMode>(['auto', 'pi-sovereign', 'omo-guarded', 'omo-dag']);
const VALID_PERMISSION_POLICIES = new Set<PermissionPolicy>(['strict', 'auto', 'full']);

export function classifyToolReplaySafety(
  toolName: string,
  risk: ToolApprovalRequest['risk'],
): 'safe' | 'unsafe' {
  if (risk === 'critical' || risk === 'high') return 'unsafe';
  return READONLY_REPLAY_SAFE_TOOLS.has(toolName.trim()) ? 'safe' : 'unsafe';
}

export function mapApprovalParkReason(
  code: string,
  risk: ToolApprovalRequest['risk'],
): ParkedRunTicket['reason'] {
  if (code.includes('CASHIER')) return 'cashier_handoff';
  if (risk === 'critical') return 'strongbox_biometric';
  return 'desktop_owner_confirm';
}

export function validateResumeDescriptor(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return 'Resume descriptor must be a JSON object.';
  }
  const d = raw as Record<string, unknown>;
  const reqStr = ['runId', 'sessionId', 'approvalId', 'toolCallId', 'toolName', 'modelId'] as const;
  for (const field of reqStr) {
    if (typeof d[field] !== 'string' || !d[field].trim()) {
      return `Resume descriptor missing required field "${field}".`;
    }
  }
  if (d.replaySafety !== 'safe' && d.replaySafety !== 'unsafe') {
    return 'Resume descriptor has invalid replaySafety.';
  }
  if (!VALID_HARNESS_MODES.has(d.harnessMode as HarnessMode)) {
    return 'Resume descriptor has invalid harnessMode.';
  }
  if (!VALID_PERMISSION_POLICIES.has(d.permissionPolicy as PermissionPolicy)) {
    return 'Resume descriptor has invalid permissionPolicy.';
  }
  return null;
}

function parseSqliteRow(row: ParkedApprovalSqliteRow): DurableParkedLookupResult {
  try {
    const ticket = JSON.parse(row.ticketJson) as ParkedRunTicket;
    const descriptor = JSON.parse(row.descriptorJson) as ParkedApprovalResumeDescriptor;
    if (!ticket || typeof ticket !== 'object' || typeof ticket.parkId !== 'string') {
      return { found: true, corrupt: true, approvalId: row.approvalId, message: 'Corrupt ParkedRunTicket payload.' };
    }
    const validationErr = validateResumeDescriptor(descriptor);
    if (validationErr) {
      return { found: true, corrupt: true, approvalId: row.approvalId, message: validationErr };
    }
    // Keep ticket.status synchronized with the authoritative SQLite status column.
    const syncedTicket: ParkedRunTicket = { ...ticket, status: row.status };
    return { found: true, corrupt: false, record: { ticket: syncedTicket, descriptor } };
  } catch (err) {
    return {
      found: true,
      corrupt: true,
      approvalId: row.approvalId,
      message: `Corrupt durable park JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export class DurableParkedApprovalStore {
  private readonly memoryByApprovalId = new Map<string, DurableParkedApprovalRecord>();
  private readonly memoryByToolCallId = new Map<string, string>();

  constructor(private readonly sqlite: ProductSqliteEngine | null) {}

  saveParkedApproval(record: DurableParkedApprovalRecord): void {
    const { ticket, descriptor } = record;
    const now = ticket.resumedAt ?? ticket.parkedAt ?? new Date().toISOString();
    if (this.sqlite) {
      this.sqlite.upsertParkedApprovalSync({
        approvalId: descriptor.approvalId,
        parkId: ticket.parkId,
        runId: descriptor.runId,
        sessionId: descriptor.sessionId,
        toolCallId: descriptor.toolCallId,
        status: ticket.status,
        ticketJson: JSON.stringify(ticket),
        descriptorJson: JSON.stringify(descriptor),
        createdAt: descriptor.createdAt || ticket.parkedAt,
        updatedAt: now,
      });
    } else {
      this.memoryByApprovalId.set(descriptor.approvalId, {
        ticket: { ...ticket },
        descriptor: { ...descriptor, toolInput: { ...descriptor.toolInput } },
      });
      if (descriptor.toolCallId) {
        this.memoryByToolCallId.set(descriptor.toolCallId, descriptor.approvalId);
      }
    }
  }

  getByApprovalOrToolCallId(id: string): DurableParkedLookupResult {
    const clean = id.trim();
    if (!clean) return { found: false };
    if (this.sqlite) {
      const row = this.sqlite.getParkedApprovalByIdOrToolCall(clean);
      return row ? parseSqliteRow(row) : { found: false };
    }
    const direct = this.memoryByApprovalId.get(clean);
    const mappedId = direct ? clean : this.memoryByToolCallId.get(clean);
    const rec = mappedId ? this.memoryByApprovalId.get(mappedId) : undefined;
    if (!rec) return { found: false };
    return { found: true, corrupt: false, record: { ticket: { ...rec.ticket }, descriptor: { ...rec.descriptor } } };
  }

  listParked(sessionId?: string): DurableParkedApprovalRecord[] {
    if (this.sqlite) {
      const rows = this.sqlite.listParkedApprovalsByStatus('parked', sessionId);
      const out: DurableParkedApprovalRecord[] = [];
      for (const row of rows) {
        const parsed = parseSqliteRow(row);
        if (parsed.found && !parsed.corrupt) out.push(parsed.record);
      }
      return out;
    }
    const cleanSid = sessionId?.trim();
    const out: DurableParkedApprovalRecord[] = [];
    for (const rec of this.memoryByApprovalId.values()) {
      if (rec.ticket.status !== 'parked') continue;
      if (cleanSid && rec.descriptor.sessionId !== cleanSid) continue;
      out.push({ ticket: { ...rec.ticket }, descriptor: { ...rec.descriptor } });
    }
    return out;
  }

  tryMarkResumedAtomic(approvalId: string, resumedTicket: ParkedRunTicket): boolean {
    const clean = approvalId.trim();
    const updatedAt = resumedTicket.resumedAt ?? new Date().toISOString();
    if (this.sqlite) {
      return this.sqlite.transitionParkedApprovalStatusSync(
        clean,
        'parked',
        'resumed',
        JSON.stringify(resumedTicket),
        updatedAt,
      );
    }
    const existing = this.memoryByApprovalId.get(clean);
    if (!existing || existing.ticket.status !== 'parked') return false;
    existing.ticket = { ...resumedTicket, status: 'resumed' };
    return true;
  }

  expireSessionParks(sessionId: string): number {
    const clean = sessionId.trim();
    const now = new Date().toISOString();
    if (this.sqlite) {
      return this.sqlite.expireParkedApprovalsForSessionSync(clean, now);
    }
    let count = 0;
    for (const rec of this.memoryByApprovalId.values()) {
      if (rec.descriptor.sessionId === clean && rec.ticket.status === 'parked') {
        rec.ticket = { ...rec.ticket, status: 'expired' };
        count += 1;
      }
    }
    return count;
  }

  expireRunParks(runId: string): number {
    const clean = runId.trim();
    const now = new Date().toISOString();
    if (this.sqlite) {
      return this.sqlite.expireParkedApprovalsForRunSync(clean, now);
    }
    let count = 0;
    for (const rec of this.memoryByApprovalId.values()) {
      if (rec.descriptor.runId === clean && rec.ticket.status === 'parked') {
        rec.ticket = { ...rec.ticket, status: 'expired' };
        count += 1;
      }
    }
    return count;
  }
}

function descriptorToPendingSummary(d: ParkedApprovalResumeDescriptor): PendingRunApprovalSummary {
  return {
    approvalId: d.approvalId,
    toolCallId: d.toolCallId,
    toolName: d.toolName,
    input: { ...d.toolInput },
    code: d.code,
    reason: d.reason,
    risk: d.risk,
    createdAt: d.createdAt,
  };
}

export function mergeParkedRunsIntoActiveSummaries(
  liveRuns: ActiveRunSummary[],
  parkedRecords: DurableParkedApprovalRecord[],
): ActiveRunSummary[] {
  if (parkedRecords.length === 0) return liveRuns;
  const byRunId = new Map<string, ActiveRunSummary>();
  const out: ActiveRunSummary[] = [];
  for (const run of liveRuns) {
    const cloned: ActiveRunSummary = {
      ...run,
      pendingApprovals: [...run.pendingApprovals],
    };
    byRunId.set(cloned.runId, cloned);
    out.push(cloned);
  }
  for (const rec of parkedRecords) {
    if (rec.ticket.status !== 'parked') continue;
    const summary = descriptorToPendingSummary(rec.descriptor);
    const existing = byRunId.get(rec.descriptor.runId);
    if (existing) {
      if (!existing.pendingApprovals.some((p) => p.approvalId === summary.approvalId)) {
        existing.pendingApprovals.push(summary);
        existing.pendingApproval = existing.pendingApprovals[0] ?? null;
        existing.status = 'awaiting_approval';
      }
    } else {
      const synthesized: ActiveRunSummary = {
        runId: rec.descriptor.runId,
        sessionId: rec.descriptor.sessionId,
        status: 'awaiting_approval',
        startedAt: rec.descriptor.createdAt || rec.ticket.parkedAt,
        lastSeq: 0,
        pendingApproval: summary,
        pendingApprovals: [summary],
        parked: true,
      };
      byRunId.set(synthesized.runId, synthesized);
      out.push(synthesized);
    }
  }
  return out;
}

export function checkResumeUpstreamReadiness(
  descriptor: ParkedApprovalResumeDescriptor,
  options: OsmatProductRouteOptions,
): { ok: true; endpointBase: string; apiKey: string } | { ok: false; status: 503; error: string; message: string } {
  const settings = options.productStore.getSettings();
  const configuredBase = settings.upstreamBaseUrl || options.magpieUrl;
  const endpointBase = resolveEffectiveUpstreamBase(configuredBase);
  const apiKey = settings.upstreamApiKey || 'magpie-osmat';
  if (!options.streamTurnOverride && !endpointBase) {
    return {
      ok: false,
      status: 503,
      error: 'upstream_credentials_missing',
      message: 'Cannot resume parked run after restart: upstream API endpoint/credentials are not configured.',
    };
  }
  return { ok: true, endpointBase, apiKey };
}

export interface DetachedResumeSinkFactory {
  (params: {
    runId: string;
    sessionId: string;
    store: OsmatHubStore;
    options: OsmatProductRouteOptions;
  }): {
    publishEvent: (ev: RunStreamSseEvent) => void;
    flushPendingDelta: () => void;
    createApprovalWaiter: (
      turnRef: () => number,
      signal: AbortSignal,
      resumeCtx?: Omit<
        ParkedApprovalResumeDescriptor,
        'runId' | 'sessionId' | 'approvalId' | 'toolCallId' | 'toolName' | 'toolInput' | 'code' | 'reason' | 'risk' | 'replaySafety' | 'createdAt' | 'activeLeafId'
      > & { getActiveLeafId?: () => string | null | undefined },
    ) => (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>;
    cleanup: () => void;
  };
}

export function launchResumedParkedRun(params: {
  descriptor: ParkedApprovalResumeDescriptor;
  approved: boolean;
  reason?: string;
  endpointBase: string;
  apiKey: string;
  store: OsmatHubStore;
  options: OsmatProductRouteOptions;
  createSink: DetachedResumeSinkFactory;
}): { runId: string; sessionId: string } {
  const { descriptor, approved, reason, endpointBase, apiKey, store, options, createSink } = params;
  const { productStore, workspace, desktopBridge } = options;
  const session = productStore.getSession(descriptor.sessionId);
  if (!session) {
    throw new Error(`Session "${descriptor.sessionId}" not found for parked run resume.`);
  }

  const runCtrl = productStore.registerRun(descriptor.runId, session.sessionId);
  const runEpoch = productStore.getSessionEpoch(session.sessionId);
  const now = new Date().toISOString();

  // Persist the owner's durable approval decision into the session tree (epoch-fenced).
  const decisionEntryId = `${descriptor.runId}-appr-${descriptor.approvalId.slice(-8)}`;
  const decisionText = approved
    ? `[DURABLE_APPROVAL_GRANTED] Owner approved "${descriptor.toolName}" (${descriptor.approvalId}) after restart.`
    : `[DURABLE_APPROVAL_DENIED] Owner denied "${descriptor.toolName}" (${descriptor.approvalId}) after restart${reason ? `: ${reason}` : ''}.`;
  productStore.appendSessionEntriesFast(
    session.sessionId,
    [
      {
        id: decisionEntryId,
        parentId: session.activeLeafId ?? descriptor.activeLeafId ?? (session.entries.at(-1)?.id ?? null),
        timestamp: now,
        kind: 'approval_gate',
        title: approved ? `Approval Granted (${descriptor.toolName})` : `Approval Denied (${descriptor.toolName})`,
        toolCallId: descriptor.toolCallId,
        toolName: descriptor.toolName,
        toolStatus: approved ? 'completed' : 'blocked',
        content: decisionText,
        harnessMode: descriptor.harnessMode === 'auto' ? 'pi-sovereign' : descriptor.harnessMode,
        modelId: descriptor.modelId,
      },
    ],
    undefined,
    runEpoch,
  );

  const refreshedSession = productStore.getSession(session.sessionId) ?? session;
  const sink = createSink({ runId: runCtrl.runId, sessionId: refreshedSession.sessionId, store, options });

  const continuationPrompt = approved
    ? `[DURABLE_APPROVAL_RESUMED] Owner approved tool "${descriptor.toolName}" (toolCallId: ${descriptor.toolCallId}, approvalId: ${descriptor.approvalId}). Continue from the saved checkpoint.`
    : `[DURABLE_APPROVAL_DENIED] Owner denied tool "${descriptor.toolName}" (toolCallId: ${descriptor.toolCallId}, approvalId: ${descriptor.approvalId})${reason ? `: ${reason}` : ''}. Do not execute this tool; acknowledge and continue safely.`;

  void (async () => {
    let currentTurnNum = 1;
    const writeSse: Parameters<typeof runAdaptiveAgentLoop>[0]['onLoopEvent'] = (ev) => {
      if (ev.type === 'turn_start') currentTurnNum = ev.turn;
      sink.publishEvent(ev);
    };
    const isRunStillAuthoritative = (): boolean =>
      !runCtrl.abortController.signal.aborted &&
      productStore.getSessionEpoch(refreshedSession.sessionId) === runEpoch &&
      productStore.getActiveRun(refreshedSession.sessionId)?.runId === runCtrl.runId;

    try {
      const settings = productStore.getSettings();
      const wsCandidate = descriptor.workspacePath ?? refreshedSession.workspacePath;
      const effectiveWsRoot =
        (wsCandidate ? resolveStrictRegisteredWorkspace(wsCandidate, options) : null) ?? workspace.rootDir;
      const effectiveWorkspace = getOrCreateWorkspaceOps(effectiveWsRoot, workspace, productStore.dataDir);
      const [model, hostCapabilities] = await Promise.all([
        resolveModelDescriptor({
          requestedModelId: descriptor.modelId,
          store,
          upstreamBaseUrl: endpointBase,
          upstreamApiKey: apiKey,
          probeLiveMagpie: Boolean(!options.streamTurnOverride && endpointBase),
          fetchImpl: options.fetchImpl,
        }),
        probeHostCapabilities(options, effectiveWsRoot),
      ]);

      const effectiveDiy = { ...store.getDiyProfile(), defaultExecutionPlane: descriptor.executionPlane };
      const taskProfile = analyzeTaskPrompt(
        continuationPrompt,
        descriptor.executionPlane === 'phone-direct-api' ? 'android' : 'desktop',
      );
      const decision = routeTaskAndModel(model, taskProfile, effectiveDiy, descriptor.harnessMode);
      const agentsMdContent = readWorkspaceAgentsMd(effectiveWsRoot);
      productStore.listSkills();

      const hostHandlers = createServerHostToolHandlers({
        workspace: effectiveWorkspace,
        desktopBridge,
        sessionId: refreshedSession.sessionId,
        sessionCwds: options.sessionCwds,
        skipAdbProbe: options.skipAdbProbe,
        adbBinPath: options.adbBinPath,
        adbRunner: options.adbRunner,
        signal: runCtrl.abortController.signal,
        fetchImpl: options.fetchImpl,
        onCheckpointCreated: (cp) => { productStore.addCheckpoint({ ...cp, workspacePath: effectiveWsRoot }); },
        onTodoUpdate: (todos) => { productStore.updateSessionTodosFast(refreshedSession.sessionId, todos); },
        onMemoryMutated: () => { productStore.persistMemoryFiles(); },
        onSkillMutated: () => { productStore.persistSkills(); },
        drainSteerMessages: () => productStore.drainSteer(runCtrl.runId),
      });

      const streamTurn = createMultiProtocolWireStreamer(options.streamTurnOverride, options.fetchImpl);
      const composedExtras = composeExtraToolRuntimes([
        buildLocalMcpToolsRuntime({ fetchImpl: options.fetchImpl, signal: runCtrl.abortController.signal }),
        buildBgProcessToolsRuntime({ workspaceRoot: effectiveWorkspace.rootDir }),
        buildDovetAgentToolsRuntime({
          dovetPluginStore: options.dovetPluginStore,
          workspaceRoot: effectiveWorkspace.rootDir,
          sessionId: refreshedSession.sessionId,
          dataDir: productStore.dataDir,
          fetchImpl: options.fetchImpl,
        }),
        buildCrossDeviceAgentToolsRuntime(options.crossDeviceBridge),
      ]);

      const enableLiveApprovals =
        descriptor.permissionPolicy === 'strict' || descriptor.permissionPolicy === 'auto';
      const availableModels =
        decision.resolvedMode === 'omo-dag'
          ? ((await discoverMagpieModelsReadOnly(store, endpointBase, apiKey, options.fetchImpl).catch(() => null))
              ?.models ?? getBuiltinModelCatalog(effectiveDiy.tierOverrides))
          : undefined;
      const priorCount = refreshedSession.entries.length;

      const loopRes = await runAdaptiveAgentLoop({
        prompt: continuationPrompt,
        sessionId: refreshedSession.sessionId,
        runId: runCtrl.runId,
        model,
        decision,
        diy: effectiveDiy,
        strengthProfile: descriptor.strengthProfile,
        tieredTools: descriptor.tieredTools,
        permissionPolicy: descriptor.permissionPolicy,
        sessionAllowedTools: refreshedSession.allowedTools,
        onAllowToolInSession: (toolName) => { productStore.allowToolInSession(refreshedSession.sessionId, toolName); },
        ...(availableModels ? { availableModels } : {}),
        activeLeafId: refreshedSession.activeLeafId ?? decisionEntryId,
        ...(enableLiveApprovals
          ? {
              awaitToolApproval: sink.createApprovalWaiter(() => currentTurnNum, runCtrl.abortController.signal, {
                modelId: model.id,
                harnessMode: descriptor.harnessMode,
                permissionPolicy: descriptor.permissionPolicy,
                executionPlane: descriptor.executionPlane,
                strengthProfile: descriptor.strengthProfile,
                workspacePath: effectiveWsRoot,
                maxTurns: descriptor.maxTurns,
                tieredTools: descriptor.tieredTools,
                getActiveLeafId: () => productStore.getSession(refreshedSession.sessionId)?.activeLeafId,
              }),
            }
          : {}),
        extraTools: composedExtras.extraTools,
        extraToolExecutor: composedExtras.extraToolExecutor,
        streamTurn,
        workspace: effectiveWorkspace,
        codemodeRunner: (code, cmOpts) =>
          executeQuickJsWasiCodemode(code, {
            ...cmOpts,
            workspace: effectiveWorkspace,
            productionOnly: true,
            signal: cmOpts?.signal ?? runCtrl.abortController.signal,
            hostHandlers,
            memoryStore: productStore.memoryStore,
            sessionId: refreshedSession.sessionId,
          }),
        endpointBase,
        apiKey,
        maxTurns: descriptor.maxTurns,
        priorEntries: refreshedSession.entries,
        initialTodos: refreshedSession.todos,
        promptCache: productStore.promptCache,
        memoryStore: productStore.memoryStore,
        skillsRegistry: productStore.skillsRegistry,
        startInstruction: settings.startInstruction,
        agentsMdContent,
        hostCapabilities,
        hostHandlers,
        signal: runCtrl.abortController.signal,
        onEntry: (entry) => {
          if (isRunStillAuthoritative()) {
            productStore.appendSessionEntriesFast(refreshedSession.sessionId, [entry], undefined, runEpoch);
          }
        },
        onLoopEvent: writeSse,
      });

      sink.flushPendingDelta();
      const deltaEntries = loopRes.entries.length > priorCount ? loopRes.entries.slice(priorCount) : loopRes.entries;
      if (isRunStillAuthoritative()) {
        productStore.appendSessionEntriesFast(refreshedSession.sessionId, deltaEntries, loopRes.todos, runEpoch);
      }
    } catch (err) {
      sink.flushPendingDelta();
      const errMsg = err instanceof Error ? err.message : String(err);
      writeSse({ type: 'run_error', sessionId: refreshedSession.sessionId, turn: 0, message: errMsg });
    } finally {
      sink.cleanup();
      productStore.finishRun(runCtrl.runId, runCtrl);
    }
  })();

  return { runId: runCtrl.runId, sessionId: refreshedSession.sessionId };
}

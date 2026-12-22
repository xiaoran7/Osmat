import type { NativeSlashCommand } from '../lib/agentSlashCommands';
import type { TurnRetry } from '../lib/remoteTurnRetry';
import { extractEventTurnId, type RemoteContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import type { useRemotePromptQueue } from './useRemotePromptQueue';
import type { CachedRemoteSessionEntry } from './agentHubPreload';
import { sameTranscriptImages, toCoreRemoteEvent } from '../lib/agenthubRemoteFold';
import { firstPromptTitle, isCodexInterruptContext } from '../lib/codexTranscript';
import type {
  PlanStepEntry,
  RemoteCommandRecord,
  RemoteDiscoveryCandidate,
  RemoteEventEnvelope,
  RemoteModelOption,
  RemotePendingApproval,
  RemotePendingQuestion,
  RemoteRunnerInfo,
  RemoteSessionDetail,
  RemoteSessionInfo,
} from '../lib/agenthubRemoteFold';
import type {
  AgentHubControlPhase,
  AgentHubGatewayPhase,
  GlobalRemoteApproval,
  GlobalRemoteQuestion,
  MergedRemoteTranscriptItem,
  OptimisticRemotePrompt,
} from './agentHubFsm';
import type {
  ActiveRemoteTarget,
  LaunchWorkspaceOptions,
  SendRemotePromptOptions,
} from './useAgentHubActions';
import { isCodexNativeThreadId, isLiveRunningExecutionState, preserveFinishedCodexTurn, resolveWireWorkspaceId, sanitizeSessionTitle } from '../lib/agenthubSessionTree';
import { computeResumeStartCursor } from '../lib/agenthubRemoteClient';

export interface AgentHubGlobalStore {
  configured: boolean;
  loading: boolean;
  error: string;
  streamState: 'connected' | 'disconnected';
  browserOnline: boolean;
  gatewayPhase: AgentHubGatewayPhase;
  controlPhase: AgentHubControlPhase;
  lastSyncedAt: number | null;
  fromCache: boolean;
  runners: RemoteRunnerInfo[];
  onlineRunners: RemoteRunnerInfo[];
  sessions: RemoteSessionInfo[];
  activeTarget: ActiveRemoteTarget | null;
  activeSession: RemoteSessionInfo | null;
  activeRunner: RemoteRunnerInfo | null;
  activeItems: MergedRemoteTranscriptItem[];
  activeContext?: RemoteContextUsage | null;
  activePlanSteps: PlanStepEntry[];
  activeRetry?: TurnRetry;
  activeNativeCommands?: ReadonlyArray<NativeSlashCommand>;
  activePendingApprovals: RemotePendingApproval[];
  activePendingQuestions: RemotePendingQuestion[];
  loadingHistory: boolean;
  historyFailed: boolean;
  hasPendingOptimisticPrompt: boolean;
  queue: ReturnType<typeof useRemotePromptQueue>;
  launchingKey: string | null;
  cmdBusy: boolean;
  resolvingIds: ReadonlySet<string>;
  allPendingApprovals: GlobalRemoteApproval[];
  allPendingQuestions: GlobalRemoteQuestion[];
  pendingCountForSession: (runnerId: string, hubSessionId: string) => number;
  refreshSnapshot: (opts?: { silent?: boolean; forceHello?: boolean }) => Promise<void>;
  refreshActiveHistory: (forceFull?: boolean, opts?: { background?: boolean }) => Promise<void>;
  selectRemoteSession: (runnerId: string, hubSessionId: string) => void;
  warmRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  clearRemoteTarget: () => void;
  launchWorkspaceSession: (
    runner: RemoteRunnerInfo,
    workspacePath: string,
    label: string,
    opts?: LaunchWorkspaceOptions,
  ) => Promise<string | null>;
  resumeCandidate: (
    runner: RemoteRunnerInfo,
    cand: RemoteDiscoveryCandidate,
    opts?: { onOptimisticOpen?: (runnerId: string, hubSessionId: string) => void },
  ) => Promise<string | null>;
  changeSessionControl: ReturnType<typeof import('./useAgentHubActions').useAgentHubActions>['changeSessionControl'];
  sendSessionCommand: (command: Record<string, unknown>, label: string, hostGenOverride?: string) => Promise<boolean>;
  sendOptimisticPrompt: (text: string, acquireOrOpts?: boolean | SendRemotePromptOptions) => Promise<boolean>;
  retryOptimisticPrompt: (optimisticId: string) => Promise<boolean>;
  dismissOptimisticPrompt: (optimisticId: string) => void;
  resolveApproval: (approval: RemotePendingApproval, approved: boolean, runnerIdOverride?: string) => Promise<'confirmed' | 'pending' | false>;
  answerQuestion: (question: RemotePendingQuestion, answer: string | string[], runnerIdOverride?: string) => Promise<boolean>;
  delegateOsmatToRunner: (
    runner: RemoteRunnerInfo,
    workspacePath: string,
    label: string,
    handoffPrompt: string,
  ) => Promise<boolean>;
  pushToast?: (message: string) => void;
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function stringRecordsEqual(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  if (a === b) return true;
  const recA = a ?? {};
  const recB = b ?? {};
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (recA[k] !== recB[k]) return false;
  }
  return true;
}

function candidatesEqual(
  a: ReadonlyArray<RemoteDiscoveryCandidate>,
  b: ReadonlyArray<RemoteDiscoveryCandidate>,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ca = a[i]!;
    const cb = b[i]!;
    if (
      ca.providerSessionId !== cb.providerSessionId ||
      ca.workspacePath !== cb.workspacePath ||
      ca.title !== cb.title ||
      ca.provider !== cb.provider ||
      ca.model !== cb.model ||
      ca.totalTokens !== cb.totalTokens ||
      ca.contextUsed !== cb.contextUsed || ca.contextWindow !== cb.contextWindow ||
      ca.executionState !== cb.executionState ||
      ca.lastActivityAtMs !== cb.lastActivityAtMs ||
      ca.resumable !== cb.resumable ||
      ca.desktopActive !== cb.desktopActive ||
      ca.archived !== cb.archived ||
      (ca.subagents?.length ?? 0) !== (cb.subagents?.length ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

function availableAgentsEqual(
  a: RemoteRunnerInfo['availableAgents'],
  b: RemoteRunnerInfo['availableAgents'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const aa = a[i]!;
    const ab = b[i]!;
    if (
      aa.id !== ab.id ||
      aa.label !== ab.label ||
      aa.reason !== ab.reason ||
      aa.available !== ab.available ||
      aa.launchable !== ab.launchable
    ) {
      return false;
    }
  }
  return true;
}

function modelListsEqual(
  a: ReadonlyArray<RemoteModelOption> | undefined,
  b: ReadonlyArray<RemoteModelOption> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.displayName !== b[i]!.displayName
        || a[i]!.isDefault !== b[i]!.isDefault
        || a[i]!.reasoningEfforts?.join() !== b[i]!.reasoningEfforts?.join()) return false;
  }
  return true;
}

function modelsCatalogEqual(
  a: RemoteRunnerInfo['models'],
  b: RemoteRunnerInfo['models'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  if (!modelListsEqual(a.data, b.data)) return false;
  const agentsA = a.agents ?? {};
  const agentsB = b.agents ?? {};
  const keysA = Object.keys(agentsA);
  const keysB = Object.keys(agentsB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (!modelListsEqual(agentsA[k], agentsB[k])) return false;
  }
  return true;
}

function runnerEqual(a: RemoteRunnerInfo, b: RemoteRunnerInfo): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.online === b.online &&
    a.localDirect === b.localDirect &&
    a.hostGeneration === b.hostGeneration &&
    a.deviceName === b.deviceName &&
    a.remoteFsSupported === b.remoteFsSupported &&
    a.connectInitialPrompt === b.connectInitialPrompt &&
    a.universalPreview === b.universalPreview &&
    a.codexSessionControl === b.codexSessionControl &&
    a.codexTurnSteer === b.codexTurnSteer &&
    a.codexGoal === b.codexGoal &&
    a.sessionRelease === b.sessionRelease &&
    a.attachRunning === b.attachRunning &&
    a.hasFullDiscovery === b.hasFullDiscovery &&
    Boolean(a.discoveryPending) === Boolean(b.discoveryPending) &&
    JSON.stringify(a.pendingApprovals) === JSON.stringify(b.pendingApprovals) &&
    JSON.stringify(a.pendingQuestions) === JSON.stringify(b.pendingQuestions) &&
    stringArraysEqual(a.workspaces, b.workspaces) &&
    stringRecordsEqual(a.workspaceLabels, b.workspaceLabels) &&
    availableAgentsEqual(a.availableAgents, b.availableAgents) &&
    modelsCatalogEqual(a.models, b.models) &&
    candidatesEqual(a.candidates, b.candidates)
  );
}

// Only an authoritative discovery can remove entries. A partial page may still update or add them.
function mergeDiscovery(prev: RemoteRunnerInfo, incoming: RemoteRunnerInfo) {
  if (incoming.hasFullDiscovery) return incoming.candidates;
  const keepActivity = incoming.hostGeneration
    ? prev.hostGeneration === incoming.hostGeneration : prev.online && incoming.online;
  const previous = keepActivity ? prev.candidates : clearCachedDiscoveryStatus(prev.candidates);
  if (!incoming.candidates.length) return previous;
  const byId = new Map(previous.map(item => [item.providerSessionId.toLowerCase(), item]));
  for (const item of incoming.candidates) byId.set(item.providerSessionId.toLowerCase(), item);
  return Array.from(byId.values());
}

export function mergeSlimRunnersWithoutFlash(
  prevRunners: ReadonlyArray<RemoteRunnerInfo>,
  incomingRunners: ReadonlyArray<RemoteRunnerInfo>,
): RemoteRunnerInfo[] {
  const prevById = new Map(prevRunners.map((r) => [r.id, r]));
  return incomingRunners.map((r) => {
    const prev = prevById.get(r.id);
    if (!prev || r.hasFullDiscovery) return r;
    const sameGen = Boolean(prev.hostGeneration && r.hostGeneration && prev.hostGeneration === r.hostGeneration);
    return {
      ...r,
      ...(r.localDirect !== undefined || prev.localDirect !== undefined ? { localDirect: r.localDirect ?? prev.localDirect } : {}),
      deviceName: r.deviceName ?? prev.deviceName,
      workspaces: r.workspaces.length > 0 ? r.workspaces : prev.workspaces,
      workspaceLabels: Object.keys(r.workspaceLabels).length > 0 ? r.workspaceLabels : prev.workspaceLabels,
      availableAgents: r.availableAgents && r.availableAgents.length > 0 ? r.availableAgents : prev.availableAgents,
      models: r.models ?? prev.models,
      connectInitialPrompt: r.connectInitialPrompt ?? prev.connectInitialPrompt,
      universalPreview: r.universalPreview ?? prev.universalPreview,
      codexSessionControl: r.codexSessionControl ?? prev.codexSessionControl,
      codexGoal: r.codexGoal ?? (sameGen ? prev.codexGoal : undefined),
      sessionRelease: r.sessionRelease ?? prev.sessionRelease,
      attachRunning: r.attachRunning ?? prev.attachRunning,
      candidates: mergeDiscovery(prev, r),
      pendingApprovals: r.pendingApprovals?.length ? r.pendingApprovals : (sameGen ? prev.pendingApprovals : undefined),
      pendingQuestions: r.pendingQuestions?.length ? r.pendingQuestions : (sameGen ? prev.pendingQuestions : undefined),
      discoveryPending: r.discoveryPending && prev.discoveryPending && !prev.candidates.length,
      hasFullDiscovery: Boolean(!r.candidates.length && prev.hasFullDiscovery && sameGen),
    };
  });
}

export function stabilizeRunners(
  prev: RemoteRunnerInfo[],
  next: RemoteRunnerInfo[],
): RemoteRunnerInfo[] {
  if (prev === next) return prev;
  const prevById = new Map(prev.map((r) => [r.id, r]));
  let allSame = prev.length === next.length;
  const stabilized = next.map((r, idx) => {
    const old = prevById.get(r.id);
    if (old && runnerEqual(old, r)) {
      if (prev[idx] !== old) allSame = false;
      return old;
    }
    allSame = false;
    return r;
  });
  return allSame ? prev : stabilized;
}

function sessionEqual(a: RemoteSessionInfo, b: RemoteSessionInfo): boolean {
  if (a === b) return true;
  return (
    a.hubSessionId === b.hubSessionId &&
    a.gatewayHistory === b.gatewayHistory &&
    (a.composer?.revision ?? a.composer) === (b.composer?.revision ?? b.composer) &&
    a.runnerId === b.runnerId &&
    a.title === b.title &&
    a.agent === b.agent &&
    a.workspacePath === b.workspacePath &&
    a.executionState === b.executionState &&
    a.bindingStateAtMs === b.bindingStateAtMs &&
    a.controlConnected === b.controlConnected &&
    a.hostGeneration === b.hostGeneration &&
    a.online === b.online &&
    a.providerSessionId === b.providerSessionId &&
    a.currentTurnId === b.currentTurnId &&
    a.model === b.model &&
    a.totalTokens === b.totalTokens &&
    a.lastActivityAtMs === b.lastActivityAtMs &&
    a.hasExplicitTitle === b.hasExplicitTitle &&
    a.desktopActive === b.desktopActive &&
    (a.subagents?.length ?? 0) === (b.subagents?.length ?? 0)
  );
}

export function stabilizeSessions(
  prev: RemoteSessionInfo[],
  next: RemoteSessionInfo[],
  snapshotStartedAt?: number,
): RemoteSessionInfo[] {
  if (prev === next) return prev;
  const prevByKey = new Map(prev.map((s) => [`${s.runnerId}::${s.hubSessionId}`, s]));
  let allSame = prev.length === next.length;
  const stabilized = next.map((incoming, idx) => {
    const old = prevByKey.get(`${incoming.runnerId}::${incoming.hubSessionId}`);
    let session = incoming;
    if (snapshotStartedAt !== undefined && old && old.hostGeneration === incoming.hostGeneration &&
        old.providerSessionId === incoming.providerSessionId) {
      const changed = old.controlConnected !== incoming.controlConnected || old.executionState !== incoming.executionState ||
        (old.currentTurnId ?? null) !== (incoming.currentTurnId ?? null);
      if ((old.bindingStateAtMs ?? 0) > snapshotStartedAt) session = old;
      else if (changed || old.bindingStateAtMs !== undefined) {
        session = { ...incoming, bindingStateAtMs: changed ? snapshotStartedAt : old.bindingStateAtMs, desktopActive: false };
      }
    }
    session = preserveFinishedCodexTurn(old, session);
    if (old && sessionEqual(old, session)) {
      if (prev[idx] !== old) allSame = false;
      return old;
    }
    allSame = false;
    return session;
  });
  return allSame ? prev : stabilized;
}

export type HistoryItem = { id?: string; turn_id?: string; phase?: string; text?: string; role?: string };

export function extractSnapshotItemsArray(env: RemoteEventEnvelope | undefined): HistoryItem[] | null {
  if (!env?.payload || typeof env.payload !== 'object') return null;
  const ev = (env.payload as { event?: Record<string, unknown> }).event;
  if (!ev || ev.kind !== 'history/snapshot') return null;
  const raw = ev.raw && typeof ev.raw === 'object' ? (ev.raw as Record<string, unknown>) : null;
  const params = raw?.params && typeof raw.params === 'object' ? (raw.params as Record<string, unknown>) : null;
  if (Array.isArray(params?.items)) return params.items;
  if (Array.isArray(ev.items)) return ev.items;
  return null;
}

export function historyFetchWindow(cached: CachedRemoteSessionEntry | null, detail: RemoteSessionDetail | null) {
  const cursor = cached?.cursorMeta.cursor ?? 0;
  const lastGlobal = cached?.cursorMeta.lastPolledGlobalCursor ?? -1;
  const transcript = detail?.resume?.transcript ?? 0;
  const missing = transcript > 0 && cursor >= transcript &&
    !cached?.events.some(event => event.cursor >= transcript && extractSnapshotItemsArray(event));
  const reset = missing || (detail && lastGlobal >= 0 &&
    (detail.cursor < lastGlobal || detail.replay_epoch !== cached?.cursorMeta.replayEpoch));
  const resume = resolveFastResumeStartCursor(detail?.resume);
  if (!cached || reset || resume > cursor) return { existingEvents: [], httpCursor: 0, startCursor: resume };
  return { existingEvents: cached.events, httpCursor: cursor, startCursor: cursor };
}

export function hasTranscriptContent(events: readonly RemoteEventEnvelope[]): boolean {
  return events.some(event => {
    const native = event.payload.event as { kind?: string; raw?: { params?: Record<string, unknown> } } | undefined;
    if (native?.kind === 'history/snapshot') return Boolean(extractSnapshotItemsArray(event)?.some(hasMessageBody));
    if (native?.kind === 'turn/failed') return true;
    const params = native?.raw?.params;
    return Boolean(native?.kind?.startsWith('item/') &&
      (hasMessageBody(params?.item) || (typeof params?.delta === 'string' && params.delta.trim())));
  });
}

function hasMessageBody(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (Array.isArray(item.images) && item.images.length) return true;
  if (item.role === 'user' || item.type === 'userMessage') {
    const content = Array.isArray(item.content) && item.content.length === 1 ? item.content[0]?.text : item.content;
    const text = item.text || content;
    if (typeof text === 'string' && isCodexInterruptContext(text)) return false;
  }
  return item.kind === 'tool' || Boolean(
    (typeof item.text === 'string' && item.text.trim()) ||
    (typeof item.content === 'string' && item.content.trim()) ||
    (Array.isArray(item.content) && item.content.length),
  );
}

export function finalAnswerTurn(events: readonly RemoteEventEnvelope[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const native = toCoreRemoteEvent(events[i]!).payload.event;
    if (native?.kind === 'history/snapshot') {
      const tail = extractSnapshotItemsArray(events[i])?.at(-1);
      return tail?.phase === 'final_answer' ? tail.turn_id : undefined;
    }
    if (native?.kind === 'item/completed') {
      const params = native.raw?.params;
      const item = params?.item as { phase?: string } | undefined;
      return params && item?.phase === 'final_answer' ? extractEventTurnId(params) : undefined;
    }
    if (native?.kind === 'turn/started' || native?.kind === 'item/started') break;
  }
}

export function shouldRejectRegressiveBackgroundSnapshot(
  prev: readonly RemoteEventEnvelope[], next: readonly RemoteEventEnvelope[], direct = false,
): boolean {
  if (!prev.length || prev === next) return false;
  if (!hasTranscriptContent(next)) return hasTranscriptContent(prev);
  const snapshot = next.findLast(event => extractSnapshotItemsArray(event));
  if (!snapshot || prev.includes(snapshot)) return false;
  const after = extractSnapshotItemsArray(snapshot)!;
  const before = extractSnapshotItemsArray(prev.findLast(event => extractSnapshotItemsArray(event)));
  // Both sources use a sliding window. An older window can have the same length and different tool metadata.
  const turn = finalAnswerTurn(prev);
  const tail = after.findLast(item => item?.turn_id || item?.role === 'user')?.turn_id;
  if (turn && tail && tail !== turn && before?.some(item => item?.turn_id === tail)) return true;
  if (turn && tail === turn) {
    // Compaction can leave an earlier final_answer in the same turn.
    const last = before?.at(-1);
    const answer = after.findLast(item => item?.turn_id === turn && item.phase === 'final_answer');
    if (!answer) return true;
    if (last?.phase === 'final_answer' && last.text !== answer.text &&
        before?.some(item => item?.turn_id === turn && item.phase === 'final_answer' && item.text === answer.text)) return true;
  }
  if (!direct || !before || after.length >= before.length) return false;
  return after.every((item, index) => JSON.stringify(item) === JSON.stringify(before[index]));
}

export function stabilizeEvents(
  prev: RemoteEventEnvelope[],
  next: RemoteEventEnvelope[],
): RemoteEventEnvelope[] {
  if (prev === next) return prev;
  // Local-direct snapshots wrap the full conversation in one `history/snapshot` envelope whose synthetic
  // `cursor` or `binding` metadata may tick even when the actual transcript items did NOT change.
  if (prev.length === 1 && next.length === 1 && prev[0]!.runner_id === next[0]!.runner_id) {
    if ((prev[0]!.cursor === 0) !== (next[0]!.cursor === 0)) return next;
    const prevItems = extractSnapshotItemsArray(prev[0]);
    const nextItems = extractSnapshotItemsArray(next[0]);
    if (prevItems && nextItems && prevItems.length === nextItems.length) {
      if (prevItems === nextItems || JSON.stringify(prevItems) === JSON.stringify(nextItems)) return prev;
    }
  }
  if (prev.length !== next.length) return next;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.cursor !== b.cursor || a.runner_id !== b.runner_id) return next;
    if (a.payload !== b.payload) {
      if (JSON.stringify(a.payload) !== JSON.stringify(b.payload)) return next;
    }
  }
  return prev;
}

function transcriptItemEqual(a: MergedRemoteTranscriptItem, b: MergedRemoteTranscriptItem): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.text === b.text &&
    a.title === b.title &&
    a.command === b.command &&
    a.output === b.output &&
    a.description === b.description &&
    a.diff === b.diff &&
    a.status === b.status &&
    a.background === b.background &&
    a.turnId === b.turnId &&
    a.phase === b.phase &&
    a.durationMs === b.durationMs &&
    a.optimisticStatus === b.optimisticStatus &&
    a.optimisticErrorCode === b.optimisticErrorCode &&
    a.optimisticId === b.optimisticId &&
    a.optimisticError === b.optimisticError &&
    sameTranscriptImages(a.images, b.images)
  );
}

/**
 * Preserves per-item and array object identity across background refreshes so unchanged
 * historical messages & activity groups never re-render or flicker.
 */
export function stabilizeTranscriptItems(
  prev: MergedRemoteTranscriptItem[],
  next: MergedRemoteTranscriptItem[],
): MergedRemoteTranscriptItem[] {
  if (prev === next) return prev;
  const prevById = new Map<string, MergedRemoteTranscriptItem>();
  for (const it of prev) prevById.set(it.id, it);
  let allSame = prev.length === next.length;
  const out = next.map((it, idx) => {
    const old = prevById.get(it.id);
    if (old && transcriptItemEqual(old, it)) {
      if (prev[idx] !== old) allSame = false;
      return old;
    }
    allSame = false;
    return it;
  });
  return allSame ? prev : out;
}

export function stabilizeCommands(
  prev: RemoteCommandRecord[],
  next: RemoteCommandRecord[],
): RemoteCommandRecord[] {
  if (prev === next) return prev;
  if (prev.length !== next.length) return next;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.command.client_cmd_id !== b.command.client_cmd_id) return next;
    if ((a.receipt?.status ?? null) !== (b.receipt?.status ?? null)) return next;
    if ((a.receipt?.code ?? null) !== (b.receipt?.code ?? null)) return next;
    if (a.receipt?.result?.turn?.id !== b.receipt?.result?.turn?.id) return next;
    if (a.command.command.action === 'resolve_approval' && JSON.stringify(a.receipt?.result) !== JSON.stringify(b.receipt?.result)) return next;
  }
  return prev;
}

export function stabilizeRecordMap<T>(
  prev: Record<string, T>,
  next: Record<string, T>,
): Record<string, T> {
  if (prev === next) return prev;
  const keysA = Object.keys(prev);
  const keysB = Object.keys(next);
  if (keysA.length !== keysB.length) return next;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (!(k in next)) return next;
    if (prev[k] !== next[k] && JSON.stringify(prev[k]) !== JSON.stringify(next[k])) {
      return next;
    }
  }
  return prev;
}

export function mergeHelloRunners(
  prev: RemoteRunnerInfo[],
  updatedById: ReadonlyMap<string, RemoteRunnerInfo>,
): RemoteRunnerInfo[] {
  const next = prev.map((r) => {
    const fresh = updatedById.get(r.id);
    if (!fresh) return r;
    return {
      ...r,
      online: fresh.online,
      ...(fresh.localDirect !== undefined || r.localDirect !== undefined
        ? { localDirect: fresh.localDirect ?? r.localDirect }
        : {}),
      hostGeneration: fresh.hostGeneration || r.hostGeneration,
      deviceName: fresh.deviceName ?? r.deviceName,
      workspaces: fresh.workspaces.length > 0 ? fresh.workspaces : r.workspaces,
      workspaceLabels: Object.keys(fresh.workspaceLabels).length > 0 ? fresh.workspaceLabels : r.workspaceLabels,
      remoteFsSupported: fresh.remoteFsSupported,
      codexTurnSteer: fresh.codexTurnSteer,
      ...(fresh.connectInitialPrompt !== undefined ? { connectInitialPrompt: fresh.connectInitialPrompt } : {}),
      ...(fresh.universalPreview !== undefined ? { universalPreview: fresh.universalPreview } : {}),
      ...(fresh.codexSessionControl !== undefined ? { codexSessionControl: fresh.codexSessionControl } : {}),
      ...(fresh.sessionRelease !== undefined ? { sessionRelease: fresh.sessionRelease } : {}),
      ...(fresh.attachRunning !== undefined ? { attachRunning: fresh.attachRunning } : {}),
      ...(fresh.codexGoal !== undefined ? { codexGoal: fresh.codexGoal } : {}),
      ...(fresh.availableAgents && fresh.availableAgents.length > 0 ? { availableAgents: fresh.availableAgents } : {}),
      ...(fresh.models ? { models: fresh.models } : {}),
      candidates: mergeDiscovery(r, fresh),
      discoveryPending: false,
      pendingApprovals: fresh.pendingApprovals,
      pendingQuestions: fresh.pendingQuestions,
      hasFullDiscovery: fresh.hasFullDiscovery,
    };
  });
  return stabilizeRunners(prev, next);
}

/**
 * Reconciles pending approvals or questions for refreshed runners while keeping reference stability.
 */
export function reconcileRunnerInterventions<T extends { runnerId: string }>(
  prev: Record<string, T>,
  updatedById: ReadonlyMap<string, RemoteRunnerInfo>,
  extractItems: (runner: RemoteRunnerInfo) => Array<[string, T]>,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [id, item] of Object.entries(prev)) {
    if (!updatedById.has(item.runnerId)) next[id] = item;
  }
  for (const fresh of updatedById.values()) {
    for (const [id, entry] of extractItems(fresh)) {
      next[id] = entry;
    }
  }
  return stabilizeRecordMap(prev, next);
}

/** Exponential backoff schedule (3s -> 6s -> 12s -> 24s -> 30s) for silent background recovery. */
export function computeAgentHubBackoffMs(failureCount: number): number {
  if (failureCount <= 0) return 3_000;
  return Math.min(30_000, 3_000 * 2 ** Math.min(failureCount - 1, 4));
}

export interface AutoPreviewPlan {
  previewKey: string;
  hostGen: string;
  command: Record<string, unknown>;
}

export function includePendingLaunches(
  sessions: RemoteSessionInfo[], prompts: readonly OptimisticRemotePrompt[], runners: readonly RemoteRunnerInfo[],
): RemoteSessionInfo[] {
  const pending: RemoteSessionInfo[] = [];
  for (const prompt of prompts) {
    if (!prompt.launch || sessions.some(session =>
      session.runnerId === prompt.runnerId && session.hubSessionId === prompt.hubSessionId)) continue;
    pending.push({
      ...buildConnectingSessionPlaceholder(prompt, runners),
      title: firstPromptTitle(prompt.text) || prompt.launch.label,
      agent: prompt.launch.agentType ?? 'agenthub',
      workspacePath: prompt.launch.workspacePath,
      lastActivityAtMs: prompt.createdAt,
    });
  }
  return pending.length ? [...pending, ...sessions] : sessions;
}

export function buildConnectingSessionPlaceholder(
  target: ActiveRemoteTarget,
  runners: ReadonlyArray<RemoteRunnerInfo>,
): RemoteSessionInfo {
  const runner = runners.find((r) => r.id === target.runnerId);
  const candidate = runner?.candidates.find((entry) =>
    entry.providerSessionId === target.hubSessionId && isCodexNativeThreadId(entry.providerSessionId, entry.provider),
  );
  return {
    hubSessionId: target.hubSessionId,
    runnerId: target.runnerId,
    title: candidate ? sanitizeSessionTitle(candidate.title, 'Codex') : '正在连接远端会话…',
    agent: candidate ? 'codex' : 'agenthub',
    workspacePath: candidate?.workspacePath || runner?.workspaces[0] || '.',
    executionState: candidate?.executionState || 'connecting',
    providerSessionId: candidate?.providerSessionId,
    desktopActive: candidate?.desktopActive,
    lastActivityAtMs: candidate?.lastActivityAtMs,
    model: candidate?.model,
    totalTokens: candidate?.totalTokens,
    controlConnected: false,
    hostGeneration: runner?.hostGeneration ?? '',
    online: Boolean(runner?.online),
  };
}

/**
 * Resolves whether an empty online bound session should auto-dispatch a one-shot read-only
 * `preview` command to hydrate history when Gateway's replay ring no longer holds a snapshot.
 */
export function resolveAutoPreviewPlan(params: {
  target: ActiveRemoteTarget;
  mergedCount: number;
  runners: ReadonlyArray<RemoteRunnerInfo>;
  sessions: ReadonlyArray<RemoteSessionInfo>;
  detail: RemoteSessionDetail | null;
  alreadyPreviewed: ReadonlySet<string>;
}): AutoPreviewPlan | null {
  if (params.mergedCount > 0) return null;
  const liveRunner = params.runners.find((r) => r.id === params.target.runnerId);
  if (!liveRunner?.online) return null;
  const boundMeta = params.sessions.find(
    (s) => s.runnerId === params.target.runnerId && s.hubSessionId === params.target.hubSessionId,
  );
  const binding = params.detail?.binding;
  const controlled = binding?.control_connected ?? boundMeta?.controlConnected;
  const codex = (params.detail?.provider ?? boundMeta?.agent) === 'codex';
  const turn = binding?.current_turn_id || boundMeta?.currentTurnId;
  if (turn && controlled) return null;
  if (!codex && (controlled || turn)) return null;
  if (binding?.host_generation && liveRunner.hostGeneration && binding.host_generation !== liveRunner.hostGeneration) return null;
  const providerSid = params.detail?.binding?.provider_session_id || boundMeta?.providerSessionId || '';
  const hostGen = liveRunner.hostGeneration || boundMeta?.hostGeneration || '';
  if (!providerSid || !hostGen) return null;
  const previewKey = `${params.target.runnerId}::${params.target.hubSessionId}::${hostGen}`;
  if (params.alreadyPreviewed.has(previewKey)) return null;
  const wireWs = resolveWireWorkspaceId(
    params.detail?.binding?.workspace_path || boundMeta?.workspacePath,
    liveRunner,
  );
  if (!wireWs || wireWs === '.') return null;
  return {
    previewKey,
    hostGen,
    command: {
      action: 'connect',
      mode: 'preview',
      workspace_path: wireWs,
      provider_session_id: providerSid,
      sandbox: 'read-only',
      approval_policy: 'untrusted',
    },
  };
}

const STREAM_COLD_CACHE_MAX_AGE_MS = 30_000;

/**
 * Prevents cold-start SSE subscriptions from replaying hours-old cached cursors.
 * When local cache is absent or older than 30s, start SSE at live tail (`0`) while
 * `/v3/remote/sessions` + `/hello` immediately hydrate the latest authoritative snapshot.
 */
export function resolveInitialStreamAfterCursor(
  cachedAt: number | null | undefined,
  cachedCursor: number | null | undefined,
  nowMs = Date.now(),
): number {
  if (!cachedAt || !cachedCursor || cachedCursor <= 0) return 0;
  if (nowMs - cachedAt > STREAM_COLD_CACHE_MAX_AGE_MS) return 0;
  return cachedCursor;
}

const COLD_CACHE_LIVE_BADGE_TTL_MS = 60_000;

function clearCachedDiscoveryStatus(candidates: RemoteDiscoveryCandidate[] = []): RemoteDiscoveryCandidate[] {
  return candidates.map((candidate) => ({ ...candidate, executionState: undefined, desktopActive: undefined }));
}

export function sanitizeColdCachedRunners(
  cachedAt: number | undefined,
  runners: RemoteRunnerInfo[] | undefined,
  nowMs = Date.now(),
): RemoteRunnerInfo[] {
  if (!runners) return [];
  if (cachedAt && nowMs - cachedAt <= COLD_CACHE_LIVE_BADGE_TTL_MS) return runners;
  return runners.map((runner) => ({
    ...runner,
    hasFullDiscovery: false,
    candidates: clearCachedDiscoveryStatus(runner.candidates),
  }));
}

/**
 * Strips stale volatile live states (`running` / `desktopActive`) from cold localStorage cache
 * older than 60s so reopening the app never flashes phantom "桌面端运行中" badges before fresh sync arrives.
 */
export function sanitizeColdCachedSessions(
  cachedAt: number | null | undefined,
  sessions: ReadonlyArray<RemoteSessionInfo> | null | undefined,
  nowMs = Date.now(),
): RemoteSessionInfo[] {
  if (!sessions || sessions.length === 0) return [];
  if (cachedAt && nowMs - cachedAt <= COLD_CACHE_LIVE_BADGE_TTL_MS) return [...sessions];
  return sessions.map((s) =>
    s.desktopActive || isLiveRunningExecutionState(s.executionState)
      ? { ...s, executionState: 'idle', desktopActive: false, currentTurnId: null }
      : s,
  );
}

/**
 * Computes a latest-first resume cursor from `detail.resume`.
 * Falls back to `transcript - 1` when `transcript` is present even if `approvals` is 0/absent,
 * avoiding full replay from cursor `0` when resyncing a session with no historical approval events.
 */
export function resolveFastResumeStartCursor(
  resume: RemoteSessionDetail['resume'] | null | undefined,
): number {
  if (!resume) return 0;
  const coreStart = computeResumeStartCursor(resume);
  if (coreStart > 0) return coreStart;
  const transcript = typeof resume.transcript === 'number' && resume.transcript > 0 ? resume.transcript : 0;
  const approvals = typeof resume.approvals === 'number' && resume.approvals > 0 ? resume.approvals : 0;
  if (transcript > 0 && approvals === 0) {
    return Math.max(0, transcript - 1);
  }
  return 0;
}

import type { NativeSlashCommand } from '../lib/agentSlashCommands';
import type { TurnRetry } from '../lib/remoteTurnRetry';
import type { RemoteContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import type { useRemotePromptQueue } from './useRemotePromptQueue';
import type { QuestionAnswerOutcome } from './questionDraftStore';
import type { CachedRemoteSessionEntry } from './agentHubPreload';
import { sameEventValue } from './agentHubEventCompare';
import { sameTranscriptImages } from '../lib/agenthubRemoteFold';
import { subagentsEqual } from '../lib/agenthubSubagentTree';
import { firstPromptTitle } from '../lib/codexTranscript';
import {
  extractSnapshotItemsArray, finalAnswerTurn, hasTranscriptContent, shouldRejectRegressiveBackgroundSnapshot,
  type HistoryItem,
} from './agentHubSnapshotGuard';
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
import { isAnyLiveExecutionState, isCodexNativeThreadId, preserveFinishedCodexTurn, resolveWireWorkspaceId, sameProviderSessionId, sanitizeSessionTitle } from '../lib/agenthubSessionTree';
import { computeResumeStartCursor } from '../lib/agenthubRemoteClient';
import { clearSessionBindingCursor, reconcileSessionSnapshot, resolveEffectiveBindingStateAtMs } from './sessionStateFence';
import {
  normalizeRunnerInterventions,
  pendingApprovalsEqual,
  pendingQuestionsEqual,
  reconcileRunnerInterventionEntries,
} from './agentHubInterventionOrder';

export { resolveEffectiveBindingStateAtMs };

export interface AgentHubGlobalStore {
  configured: boolean;
  loading: boolean;
  hydratingRunnerIds?: ReadonlySet<string>;
  error: string;
  streamState: 'connected' | 'disconnected';
  browserOnline: boolean;
  gatewayPhase: AgentHubGatewayPhase;
  controlPhase: AgentHubControlPhase;
  lastSyncedAt: number | null;
  fromCache: boolean;
  /** Display-only identity from the last complete local snapshot, never persisted. */
  verifiedLocalRunnerId?: string | null;
  snapshotPartial?: boolean;
  runners: RemoteRunnerInfo[];
  onlineRunners: RemoteRunnerInfo[];
  fallbackOsmatModels?: ReadonlyArray<{ id: string; displayName?: string; supportedEfforts?: ReadonlyArray<string> }>;
  sessions: RemoteSessionInfo[];
  activeTarget: ActiveRemoteTarget | null;
  activeSession: RemoteSessionInfo | null;
  activeRunner: RemoteRunnerInfo | null;
  activeItems: MergedRemoteTranscriptItem[];
  activeContext?: RemoteContextUsage | null;
  activePromptSuggestion?: string;
  hasActivePromptSuggestion?: boolean;
  dismissPromptSuggestion?: () => void;
  activePlanSteps: PlanStepEntry[];
  activeRetry?: TurnRetry;
  activeNativeCommands?: ReadonlyArray<NativeSlashCommand>;
  activePendingApprovals: RemotePendingApproval[];
  activePendingQuestions: RemotePendingQuestion[];
  loadingHistory: boolean;
  historyVerified?: boolean;
  historyFailed: boolean;
  historyError?: string;
  hasPendingOptimisticPrompt: boolean;
  queue: ReturnType<typeof useRemotePromptQueue>; endpointKey?: string; draftScope?: { endpoint?: string; account?: string; explicitAccount?: boolean };
  launchingKey: string | null;
  cmdBusy: boolean;
  startingTurn?: boolean;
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
  resolveApproval: (approval: RemotePendingApproval, approved: boolean, runnerIdOverride?: string) => Promise<'confirmed' | 'pending' | 'already_resolved' | false>;
  answerQuestion: (question: RemotePendingQuestion, answer: string | string[], runnerIdOverride?: string) => Promise<QuestionAnswerOutcome>;
  delegateOsmatToRunner: (
    runner: RemoteRunnerInfo,
    workspacePath: string,
    label: string,
    handoffPrompt: string,
    opts?: Pick<LaunchWorkspaceOptions, 'onPromptDispatched'>,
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
      ca.parentProviderSessionId !== cb.parentProviderSessionId ||
      !subagentsEqual(ca.subagents, cb.subagents)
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
    Boolean(a.localDirect) === Boolean(b.localDirect) &&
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
    pendingApprovalsEqual(a.pendingApprovals, b.pendingApprovals) &&
    pendingQuestionsEqual(a.pendingQuestions, b.pendingQuestions) &&
    stringArraysEqual(a.workspaces, b.workspaces) &&
    stringRecordsEqual(a.workspaceLabels, b.workspaceLabels) &&
    availableAgentsEqual(a.availableAgents, b.availableAgents) &&
    modelsCatalogEqual(a.models, b.models) &&
    candidatesEqual(a.candidates, b.candidates)
  );
}

// Only an authoritative discovery can remove entries. A partial page may still update or add them.
function mergeDiscovery(prev: RemoteRunnerInfo, incoming: RemoteRunnerInfo) {
  if (incoming.hasFullDiscovery) {
    return incoming.online ? incoming.candidates : clearCachedDiscoveryStatus(incoming.candidates);
  }
  const keepActivity = incoming.online && (incoming.hostGeneration
    ? prev.hostGeneration === incoming.hostGeneration : prev.online);
  const previous = keepActivity ? prev.candidates : clearCachedDiscoveryStatus(prev.candidates);
  if (!incoming.candidates.length) return previous;
  const byId = new Map(previous.map(item => [item.providerSessionId.toLowerCase(), item]));
  for (const item of incoming.candidates) {
    byId.set(
      item.providerSessionId.toLowerCase(),
      incoming.online ? item : { ...item, executionState: undefined, desktopActive: undefined },
    );
  }
  return Array.from(byId.values());
}

export function mergeSlimRunnersWithoutFlash(
  prevRunners: ReadonlyArray<RemoteRunnerInfo>,
  incomingRunners: ReadonlyArray<RemoteRunnerInfo>,
): RemoteRunnerInfo[] {
  const prevById = new Map(prevRunners.map((r) => [r.id, r]));
  return incomingRunners.map((r) => {
    const prev = prevById.get(r.id);
    if (!prev) return r;
    const sameOnlineGen = r.online && Boolean(prev.hostGeneration && r.hostGeneration && prev.hostGeneration === r.hostGeneration);
    return {
      ...r,
      localDirect: Boolean(r.localDirect),
      deviceName: r.deviceName ?? prev.deviceName,
      workspaces: r.workspaces.length > 0 ? r.workspaces : prev.workspaces,
      workspaceLabels: Object.keys(r.workspaceLabels).length > 0 ? r.workspaceLabels : prev.workspaceLabels,
      availableAgents: r.availableAgents && r.availableAgents.length > 0 ? r.availableAgents : prev.availableAgents,
      models: r.models ?? prev.models,
      connectInitialPrompt: r.connectInitialPrompt ?? prev.connectInitialPrompt,
      universalPreview: r.universalPreview ?? prev.universalPreview,
      codexSessionControl: r.codexSessionControl ?? prev.codexSessionControl,
      codexGoal: r.codexGoal ?? (sameOnlineGen ? prev.codexGoal : undefined),
      sessionRelease: r.sessionRelease ?? prev.sessionRelease,
      attachRunning: r.attachRunning ?? prev.attachRunning,
      candidates: mergeDiscovery(prev, r),
      pendingApprovals: r.online
        ? (r.hasFullDiscovery ? r.pendingApprovals : (r.pendingApprovals?.length ? r.pendingApprovals : (sameOnlineGen ? prev.pendingApprovals : undefined)))
        : undefined,
      pendingQuestions: r.online
        ? (r.hasFullDiscovery ? r.pendingQuestions : (r.pendingQuestions?.length ? r.pendingQuestions : (sameOnlineGen ? prev.pendingQuestions : undefined)))
        : undefined,
      discoveryPending: r.hasFullDiscovery ? false : r.discoveryPending && prev.discoveryPending && !prev.candidates.length,
      hasFullDiscovery: r.online && (r.hasFullDiscovery || Boolean(prev.hasFullDiscovery && sameOnlineGen)),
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
    return normalizeRunnerInterventions(r);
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
    a.bindingCursor === b.bindingCursor &&
    a.controlConnected === b.controlConnected &&
    a.hostGeneration === b.hostGeneration &&
    a.online === b.online &&
    a.providerSessionId === b.providerSessionId &&
    a.currentTurnId === b.currentTurnId &&
    a.failedTurnId === b.failedTurnId &&
    a.model === b.model &&
    a.totalTokens === b.totalTokens &&
    a.lastActivityAtMs === b.lastActivityAtMs &&
    a.hasExplicitTitle === b.hasExplicitTitle &&
    a.desktopActive === b.desktopActive &&
    a.parentProviderSessionId === b.parentProviderSessionId &&
    subagentsEqual(a.subagents, b.subagents)
  );
}

export function stabilizeSessions(
  prev: RemoteSessionInfo[],
  next: RemoteSessionInfo[],
  snapshotStartedAt?: number,
  snapshotCursor?: number,
  cursorReset?: boolean,
  retainedSessionKeys?: ReadonlySet<string>,
  localDirectSessionKeys?: ReadonlySet<string>,
): RemoteSessionInfo[] {
  if (prev === next) return prev;
  const prevByKey = new Map(prev.map((s) => [`${s.runnerId}::${s.hubSessionId}`, s]));
  let allSame = prev.length === next.length;
  const stabilized = next.map((incoming, idx) => {
    const key = `${incoming.runnerId}::${incoming.hubSessionId}`;
    const old = prevByKey.get(key);
    const session = preserveFinishedCodexTurn(old, reconcileSessionSnapshot(old, incoming, snapshotStartedAt, snapshotCursor, cursorReset, retainedSessionKeys?.has(key), localDirectSessionKeys?.has(key)));
    if (old && sessionEqual(old, session)) {
      if (prev[idx] !== old) allSame = false;
      return old;
    }
    allSame = false;
    return session;
  });
  return allSame ? prev : stabilized;
}

export {
  extractSnapshotItemsArray, finalAnswerTurn, hasTranscriptContent, shouldRejectRegressiveBackgroundSnapshot,
  type HistoryItem,
};

export function historyFetchWindow(cached: CachedRemoteSessionEntry | null, detail: RemoteSessionDetail | null) {
  const cursor = cached?.cursorMeta.cursor ?? 0;
  const lastGlobal = cached?.cursorMeta.lastPolledGlobalCursor ?? -1;
  const transcript = detail?.resume?.transcript ?? 0;
  const missing = transcript > 0 && cursor >= transcript &&
    !cached?.events.some(event => event.cursor >= transcript && extractSnapshotItemsArray(event));
  const reset = missing || (detail && lastGlobal >= 0 &&
    (detail.cursor < lastGlobal || detail.replay_epoch !== cached?.cursorMeta.replayEpoch));
  const resume = resolveFastResumeStartCursor(detail?.resume);
  if (!cached || (!cached.direct && cursor === 0) || reset || resume > cursor) return { existingEvents: [], httpCursor: 0, startCursor: resume };
  return { existingEvents: cached.events, httpCursor: cursor, startCursor: cursor };
}

export function stabilizeEvents(
  prev: RemoteEventEnvelope[],
  next: RemoteEventEnvelope[],
): RemoteEventEnvelope[] {
  if (prev === next) return prev;
  // Local-direct snapshots (`cursor === 0`) wrap the full conversation in one `history/snapshot` envelope
  // whose `binding` metadata may tick even when the actual transcript items did NOT change.
  if (prev.length === 1 && next.length === 1 && prev[0]!.runner_id === next[0]!.runner_id &&
    prev[0]!.cursor === 0 && next[0]!.cursor === 0) {
    const prevItems = extractSnapshotItemsArray(prev[0]);
    const nextItems = extractSnapshotItemsArray(next[0]);
    if (prevItems && nextItems) return sameEventValue(prevItems, nextItems) ? prev : next;
  }
  if (prev.length !== next.length) return next;
  for (let i = prev.length - 1; i >= 0; i--) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a === b) continue;
    if (a.cursor !== b.cursor || a.runner_id !== b.runner_id) return next;
    if (!sameEventValue(a.payload, b.payload)) return next;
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
    a.optimisticRawText === b.optimisticRawText &&
    a.optimisticAttachments === b.optimisticAttachments &&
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
    if ((a.command.command.action === 'resolve_approval' || a.command.command.action === 'answer_question') &&
        !sameEventValue(a.receipt?.result, b.receipt?.result)) return next;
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

export function isStaleHelloResponse(
  current: Pick<RemoteRunnerInfo, 'hostGeneration'>,
  fresh: Pick<RemoteRunnerInfo, 'hostGeneration'>,
  expectedGen?: string,
): boolean {
  if (!current.hostGeneration || !fresh.hostGeneration) return false;
  if (fresh.hostGeneration === current.hostGeneration) return false;
  return expectedGen === undefined || current.hostGeneration !== expectedGen;
}

export function mergeHelloRunners(
  prev: RemoteRunnerInfo[],
  updatedById: ReadonlyMap<string, RemoteRunnerInfo>,
  expectedGenById?: ReadonlyMap<string, string>,
): RemoteRunnerInfo[] {
  const next = prev.map((r) => {
    const fresh = updatedById.get(r.id);
    if (!fresh || isStaleHelloResponse(r, fresh, expectedGenById?.get(r.id))) return r;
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
export function reconcileRunnerInterventions<
  T extends { runnerId: string; hostGeneration?: string; turnId?: string; firstSeenAtMs?: number; sseCursor?: number },
>(
  prev: Record<string, T>,
  updatedById: ReadonlyMap<string, RemoteRunnerInfo>,
  extractItems: (runner: RemoteRunnerInfo) => Array<[string, T]>,
  opts?: Parameters<typeof reconcileRunnerInterventionEntries>[3],
): Record<string, T> {
  return stabilizeRecordMap(prev, reconcileRunnerInterventionEntries(prev, updatedById, extractItems, opts));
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
    const base = buildConnectingSessionPlaceholder(prompt, runners);
    const executionState = prompt.status === 'failed'
      ? 'error'
      : prompt.status === 'sent'
        ? (base.online ? 'running' : 'idle')
        : (base.online ? 'connecting' : 'error');
    pending.push({
      ...base,
      title: firstPromptTitle(prompt.text) || prompt.launch.label,
      agent: prompt.launch.agentType ?? 'agenthub',
      workspacePath: prompt.launch.workspacePath,
      executionState,
      lastActivityAtMs: prompt.createdAt,
    });
  }
  return pending.length ? [...pending, ...sessions] : sessions;
}

export function buildConnectingSessionPlaceholder(
  target: ActiveRemoteTarget,
  runners: ReadonlyArray<RemoteRunnerInfo>,
  isEn?: boolean,
): RemoteSessionInfo {
  const runner = runners.find((r) => r.id === target.runnerId);
  const candidate = runner?.candidates.find((entry) =>
    sameProviderSessionId(entry.providerSessionId, target.hubSessionId) && isCodexNativeThreadId(entry.providerSessionId, entry.provider),
  );
  const online = Boolean(runner?.online);
  return {
    hubSessionId: target.hubSessionId,
    runnerId: target.runnerId,
    title: candidate ? sanitizeSessionTitle(candidate.title, 'Codex') : (isEn ? 'Connecting to remote session…' : '正在连接远端会话…'),
    agent: candidate ? 'codex' : 'agenthub',
    workspacePath: candidate?.workspacePath || runner?.workspaces[0] || '.',
    executionState: candidate?.executionState || (online ? 'connecting' : 'idle'),
    providerSessionId: candidate?.providerSessionId,
    desktopActive: candidate?.desktopActive,
    lastActivityAtMs: candidate?.lastActivityAtMs,
    model: candidate?.model,
    totalTokens: candidate?.totalTokens,
    controlConnected: false,
    hostGeneration: runner?.hostGeneration ?? '',
    online,
  };
}

// Preview an empty binding once when the gateway lost its snapshot.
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
  const ageMs = cachedAt ? nowMs - cachedAt : Number.POSITIVE_INFINITY;
  if (ageMs <= STREAM_COLD_CACHE_MAX_AGE_MS) return [...sessions];
  const clearLiveBadge = ageMs > COLD_CACHE_LIVE_BADGE_TTL_MS;
  return sessions.map((s) => {
    const base = clearSessionBindingCursor(s);
    if (!clearLiveBadge) return base;
    return base.desktopActive || isAnyLiveExecutionState(base.executionState)
      ? { ...base, executionState: 'idle', desktopActive: false, currentTurnId: null }
      : base;
  });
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

export function applyTitlesToRunners(
  runners: RemoteRunnerInfo[],
  titles: ReadonlyMap<string, string>,
  makeKey: (runnerId: string, providerSessionId: string) => string,
): RemoteRunnerInfo[] {
  if (!titles.size) return runners;
  return runners.map((runner) => ({
    ...runner,
    candidates: runner.candidates.map((candidate) => {
      const title = titles.get(makeKey(runner.id, candidate.providerSessionId));
      return title ? { ...candidate, title } : candidate;
    }),
  }));
}

export function buildSessionTitleMap(sessions: readonly RemoteSessionInfo[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of sessions) map.set(`${s.runnerId}::${s.hubSessionId}`, s.title);
  return map;
}

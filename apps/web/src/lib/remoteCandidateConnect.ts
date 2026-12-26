/**
 * Osmat — Remote v3 Candidate Session Connect & Unknown-Receipt Reconciliation (`remoteCandidateConnect.ts`).
 * Extracted from `remoteCommandRetry.ts` to keep candidate-connect planning, optimistic upsert,
 * idempotent `clientCmdId`/`hubSessionId` reuse, and reconciliation cohesive and well below the 800-line cap.
 * Author: Tanner
 */
import {
  dispatchRemoteCommand,
  fetchRemoteSessionDetail,
  formatRemoteErrorCode,
  makeClientCmdId,
  type RemoteDiscoveryCandidate,
  type RemoteRunnerInfo,
  type RemoteSessionDetail,
  type RemoteSessionInfo,
} from './agenthubRemoteClient';
import { resolveCandidateConnectPlan, resolveWireWorkspaceId } from './agenthubSessionTree';
import {
  isBrowserOffline,
  isUnknownOutcomeError,
  resolveRemoteCommandRetryStatus,
  UNKNOWN_OUTCOME_MESSAGE,
  type RemoteCommandRetryDecision,
} from './remoteCommandRetry';
import { migrateCachedRemoteSessionEvents } from '../state/agentHubPreload';
import { migrateRemoteSessionPreference } from '../state/remoteSessionPreferences';
import {
  buildSessionDraftScopeKey,
  migrateSharedDraftSyncState,
  type DraftScopeIdentity,
} from '../state/useSharedDraft';
import { migrateScrollPosition, migrateSessionDraft, readSessionDraft } from '../utils/experienceContinuity';

export function createOptimisticCandidateSession(
  runner: RemoteRunnerInfo,
  cand: RemoteDiscoveryCandidate,
  targetHubId: string,
): RemoteSessionInfo {
  return {
    hubSessionId: targetHubId,
    runnerId: runner.id,
    title: cand.title || targetHubId,
    agent: cand.provider || 'agent',
    workspacePath: resolveWireWorkspaceId(cand.workspacePath, runner),
    executionState: cand.executionState || 'idle',
    controlConnected: false,
    hostGeneration: runner.hostGeneration || '',
    online: runner.online,
    providerSessionId: cand.providerSessionId,
    model: cand.model,
    totalTokens: cand.totalTokens,
    lastActivityAtMs: cand.lastActivityAtMs ?? Date.now(),
    desktopActive: Boolean(cand.desktopActive),
    subagents: cand.subagents,
  };
}

export function upsertCandidateSession(
  sessions: RemoteSessionInfo[],
  session: RemoteSessionInfo,
  targetHubId: string,
  candPidLower: string,
): RemoteSessionInfo[] {
  const cleaned = sessions.filter(
    (s) =>
      !(
        s.runnerId === session.runnerId &&
        (s.hubSessionId === targetHubId ||
          s.hubSessionId === session.hubSessionId ||
          (candPidLower && s.providerSessionId?.trim().toLowerCase() === candPidLower))
      ),
  );
  return [session, ...cleaned];
}

export function resolveCandidateConnectCommand(
  planCommand: Record<string, unknown> | undefined,
  cand: RemoteDiscoveryCandidate,
  runner: RemoteRunnerInfo,
): Record<string, unknown> {
  return planCommand ?? {
    action: 'connect',
    mode: 'preview',
    workspace_path: resolveWireWorkspaceId(cand.workspacePath, runner),
    provider_session_id: cand.providerSessionId,
    sandbox: 'read-only',
    approval_policy: 'untrusted',
  };
}

export function buildResolvedCandidateSession(params: {
  initial: RemoteSessionInfo;
  runner: RemoteRunnerInfo;
  cand: RemoteDiscoveryCandidate;
  targetHubId: string;
  receiptBinding?: NonNullable<RemoteSessionDetail['binding']> | null;
  responseHubSessionId?: string;
}): { authoritativeHubId: string; resolvedSession: RemoteSessionInfo } {
  const { initial, runner, cand, targetHubId, receiptBinding, responseHubSessionId } = params;
  const authoritativeHubId =
    (typeof receiptBinding?.hub_session_id === 'string' && receiptBinding.hub_session_id) ||
    (typeof responseHubSessionId === 'string' && responseHubSessionId) ||
    targetHubId;
  const currentTurnId =
    receiptBinding && (typeof receiptBinding.current_turn_id === 'string' || receiptBinding.current_turn_id === null)
      ? receiptBinding.current_turn_id
      : initial.currentTurnId;
  return {
    authoritativeHubId,
    resolvedSession: {
      ...initial,
      hubSessionId: authoritativeHubId,
      workspacePath: resolveWireWorkspaceId(receiptBinding?.workspace_path || cand.workspacePath, runner),
      executionState: receiptBinding?.execution_state || cand.executionState || 'idle',
      controlConnected: Boolean(receiptBinding?.control_connected),
      ...(currentTurnId !== undefined ? { currentTurnId } : {}),
    },
  };
}

export function migrateRemoteHubIdentityState(params: {
  runnerId: string;
  fromHubSessionId: string;
  toHubSessionId: string;
  draftScope?: DraftScopeIdentity;
  flushDraft?: () => void;
  migrateAttachments?: (
    fromTarget: { runnerId: string; hubSessionId: string },
    toTarget: { runnerId: string; hubSessionId: string },
  ) => void;
}): boolean {
  const { runnerId, fromHubSessionId, toHubSessionId, draftScope, flushDraft, migrateAttachments } = params;
  if (!fromHubSessionId || !toHubSessionId || fromHubSessionId === toHubSessionId) return false;
  migrateCachedRemoteSessionEvents(runnerId, fromHubSessionId, toHubSessionId);
  flushDraft?.();
  const draftKey = (id: string) =>
    draftScope ? buildSessionDraftScopeKey({ runnerId, hubSessionId: id }, draftScope) : `ah:${runnerId}::${id}`;
  const fromDraftKey = draftKey(fromHubSessionId);
  const toDraftKey = draftKey(toHubSessionId);
  const hasTargetDraft = Boolean(readSessionDraft(toDraftKey));
  migrateSessionDraft(fromDraftKey, toDraftKey);
  if (!hasTargetDraft) {
    migrateSharedDraftSyncState(runnerId, fromHubSessionId, toHubSessionId, draftScope);
  }
  migrateRemoteSessionPreference(runnerId, fromHubSessionId, toHubSessionId, draftScope);
  migrateScrollPosition(`ah:${runnerId}::${fromHubSessionId}`, `ah:${runnerId}::${toHubSessionId}`);
  migrateAttachments?.(
    { runnerId, hubSessionId: fromHubSessionId },
    { runnerId, hubSessionId: toHubSessionId },
  );
  return true;
}

export async function reconcileUnknownCandidateConnect(params: {
  runnerId: string;
  hubSessionId: string;
  clientCmdId: string;
  fetchDetail?: typeof fetchRemoteSessionDetail;
}): Promise<
  | { status: 'reconciled'; binding: NonNullable<RemoteSessionDetail['binding']> | null; decision: RemoteCommandRetryDecision }
  | { status: 'failed'; errorCode?: string }
  | { status: 'unknown' }
> {
  const { runnerId, hubSessionId, clientCmdId, fetchDetail = fetchRemoteSessionDetail } = params;
  if (isBrowserOffline()) return { status: 'unknown' };
  const detail = await fetchDetail(runnerId, hubSessionId, undefined, false).catch(() => ({
    ok: false as const,
    status: 0,
    data: null,
  }));
  if (!detail.ok || !detail.data) return { status: 'unknown' };
  const decision = resolveRemoteCommandRetryStatus(detail.data, clientCmdId, hubSessionId);
  if (decision.action === 'reconcile' || detail.data.binding) {
    return { status: 'reconciled', binding: detail.data.binding ?? null, decision };
  }
  if (decision.reason === 'terminal_failure') {
    return { status: 'failed', errorCode: decision.errorCode };
  }
  return { status: 'unknown' };
}

export interface PendingCandidateConnect {
  hubSessionId: string;
  clientCmdId: string;
}

export function prunePendingCandidateSessions(
  sessions: RemoteSessionInfo[],
  pendingMap: ReadonlyMap<string, PendingCandidateConnect>,
): RemoteSessionInfo[] {
  if (pendingMap.size === 0) return sessions;
  return sessions.filter((s) => {
    for (const [key, pending] of pendingMap.entries()) {
      if (pending.hubSessionId === s.hubSessionId && key.startsWith(`${s.runnerId}::`)) {
        return false;
      }
    }
    return true;
  });
}

export function resolvePendingCandidatePlan(params: {
  runner: RemoteRunnerInfo;
  cand: RemoteDiscoveryCandidate;
  sessions: ReadonlyArray<RemoteSessionInfo>;
  pendingMap: Map<string, PendingCandidateConnect>;
  makeId?: () => string;
}) {
  const { runner, cand, sessions, pendingMap, makeId = makeClientCmdId } = params;
  const candPidLower = cand.providerSessionId.trim().toLowerCase();
  const candCmdKey = candPidLower ? `${runner.id}::${candPidLower}` : '';
  const pending = candCmdKey ? pendingMap.get(candCmdKey) : undefined;
  const sessionsForPlan = pending
    ? sessions.filter((s) => !(s.runnerId === runner.id && s.hubSessionId === pending.hubSessionId))
    : sessions;
  const plan = resolveCandidateConnectPlan({
    runner,
    candidate: cand,
    sessions: sessionsForPlan,
    makeFallbackHubId: () => pending?.hubSessionId ?? makeId(),
  });
  return { candPidLower, candCmdKey, pending, plan };
}

export type CandidateConnectOutcome =
  | { status: 'connected'; authoritativeHubId: string; resolvedSession: RemoteSessionInfo; clientCmdId: string }
  | { status: 'unknown'; errorMessage: string; clientCmdId: string }
  | { status: 'failed'; errorMessage: string; clientCmdId: string };

export async function executeCandidateConnect(params: {
  runner: RemoteRunnerInfo;
  cand: RemoteDiscoveryCandidate;
  targetHubId: string;
  planCommand?: Record<string, unknown>;
  initialSession: RemoteSessionInfo;
  candCmdKey: string;
  pending?: PendingCandidateConnect;
  pendingMap: Map<string, PendingCandidateConnect>;
  isStaleConnection: () => boolean;
  makeCmdId?: () => string;
  dispatchCommand?: typeof dispatchRemoteCommand;
  fetchDetail?: typeof fetchRemoteSessionDetail;
}): Promise<CandidateConnectOutcome | null> {
  const {
    runner,
    cand,
    targetHubId,
    planCommand,
    initialSession,
    candCmdKey,
    pending,
    pendingMap,
    isStaleConnection,
    makeCmdId = makeClientCmdId,
    dispatchCommand = dispatchRemoteCommand,
    fetchDetail = fetchRemoteSessionDetail,
  } = params;
  let activeCmdId = pending?.clientCmdId ?? makeCmdId();
  if (candCmdKey) pendingMap.set(candCmdKey, { hubSessionId: targetHubId, clientCmdId: activeCmdId });

  const toConnected = (
    receiptBinding?: NonNullable<RemoteSessionDetail['binding']> | null,
    responseHubSessionId?: string,
  ): CandidateConnectOutcome => {
    if (candCmdKey) pendingMap.delete(candCmdKey);
    const { authoritativeHubId, resolvedSession } = buildResolvedCandidateSession({
      initial: initialSession,
      runner,
      cand,
      targetHubId,
      receiptBinding,
      responseHubSessionId,
    });
    return { status: 'connected', authoritativeHubId, resolvedSession, clientCmdId: activeCmdId };
  };

  if (pending) {
    const pre = await reconcileUnknownCandidateConnect({
      runnerId: runner.id,
      hubSessionId: targetHubId,
      clientCmdId: activeCmdId,
      fetchDetail,
    });
    if (isStaleConnection()) return null;
    if (pre.status === 'reconciled') return toConnected(pre.binding);
    if (pre.status === 'failed') {
      activeCmdId = makeCmdId();
      if (candCmdKey) pendingMap.set(candCmdKey, { hubSessionId: targetHubId, clientCmdId: activeCmdId });
    }
  }

  const res = await dispatchCommand(
    runner.id,
    targetHubId,
    runner.hostGeneration ?? '',
    resolveCandidateConnectCommand(planCommand, cand, runner),
    activeCmdId,
  );
  if (isStaleConnection()) return null;

  if (res.ok) {
    return toConnected(res.data?.receipt?.result?.binding, res.data?.hub_session_id);
  }
  if (pending && res.errorCode === 'network_offline') {
    return {
      status: 'unknown',
      errorMessage: res.errorMessage ?? formatRemoteErrorCode('network_offline'),
      clientCmdId: activeCmdId,
    };
  }
  if (isUnknownOutcomeError(res.errorCode)) {
    const reconciled = await reconcileUnknownCandidateConnect({
      runnerId: runner.id,
      hubSessionId: targetHubId,
      clientCmdId: activeCmdId,
      fetchDetail,
    });
    if (isStaleConnection()) return null;
    if (reconciled.status === 'reconciled') return toConnected(reconciled.binding);
    if (reconciled.status === 'unknown') {
      if (candCmdKey) pendingMap.set(candCmdKey, { hubSessionId: targetHubId, clientCmdId: activeCmdId });
      return {
        status: 'unknown',
        errorMessage: res.errorMessage ?? UNKNOWN_OUTCOME_MESSAGE,
        clientCmdId: activeCmdId,
      };
    }
  }
  if (candCmdKey) pendingMap.delete(candCmdKey);
  return {
    status: 'failed',
    errorMessage: res.errorMessage ?? '打开远端会话失败',
    clientCmdId: activeCmdId,
  };
}

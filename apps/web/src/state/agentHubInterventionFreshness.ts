/**
 * Shared runner/session `hostGeneration` freshness evaluation and pre-dispatch guard
 * classification for AgentHub remote approvals and questions.
 * Only treats `hostGeneration` as mismatched when both compared values are non-empty
 * and unequal, preserving backward compatibility with legacy frames omitting `hostGeneration`.
 * Author: Tanner
 */
import type {
  RemotePendingApproval,
  RemotePendingQuestion,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { isTerminalExecutionState } from '../lib/agenthubSessionTree';
import { getLiveSessionWriteBlockReason } from '../lib/codexControlView';

export type RunnerHostGenerationLookup =
  | ReadonlyMap<string, string>
  | ReadonlyArray<Pick<RemoteRunnerInfo, 'id' | 'hostGeneration'>>;

export type InterventionContextGuardResult =
  | { kind: 'ok'; hostGen: string }
  | { kind: 'missing_runner_context' }
  | { kind: 'stale_host_generation' };

export type ApprovalDispatchBlockReason = 'stale' | 'cannot_approve' | 'cannot_decline';
export type QuestionDispatchBlockReason = 'stale';

export type InterventionPreDispatchResult =
  | { ok: true; hostGen: string }
  | { ok: false; kind: 'write_blocked'; reason: string }
  | { ok: false; kind: 'missing_runner_context' | 'stale' | 'capability_blocked'; refreshSnapshot: boolean; toast?: string };

const EMPTY_RUNNER_GEN_MAP: ReadonlyMap<string, string> = new Map();

export const MISSING_RUNNER_CONTEXT_TOAST_ZH = '缺少 Runner 上下文，请稍候自动同步';
export const STALE_APPROVAL_TOAST_ZH = '该审批已过期，已同步最新状态';
export const STALE_QUESTION_TOAST_ZH = '该追问已过期，已同步最新状态';

/**
 * Returns true only when both compared `hostGeneration` strings are non-empty and unequal.
 */
export function isHostGenerationMismatch(
  liveHostGeneration: string | undefined,
  itemHostGeneration: string | undefined,
): boolean {
  return Boolean(liveHostGeneration && itemHostGeneration && liveHostGeneration !== itemHostGeneration);
}

export function buildRunnerHostGenerationMap(
  source?: RunnerHostGenerationLookup,
): ReadonlyMap<string, string> {
  if (!source) return EMPTY_RUNNER_GEN_MAP;
  if (Array.isArray(source)) {
    if (source.length === 0) return EMPTY_RUNNER_GEN_MAP;
    const map = new Map<string, string>();
    for (const runner of source) {
      if (runner.hostGeneration) map.set(runner.id, runner.hostGeneration);
    }
    return map;
  }
  return source as ReadonlyMap<string, string>;
}

export function isStaleIntervention(
  session: RemoteSessionInfo | undefined,
  turnId: string | undefined,
  hostGeneration: string | undefined,
  runnerHostGeneration?: string,
): boolean {
  if (isHostGenerationMismatch(runnerHostGeneration, hostGeneration)) return true;
  return Boolean(
    session && (
      (session.currentTurnId && turnId && session.currentTurnId !== turnId) ||
      isHostGenerationMismatch(session.hostGeneration, hostGeneration) ||
      isTerminalExecutionState(session.executionState) ||
      session.executionState === 'idle'
    ),
  );
}

export function getApprovalDispatchBlockReason(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  approval: Pick<RemotePendingApproval, 'hubSessionId' | 'turnId' | 'hostGeneration' | 'canApprove' | 'canDecline'>,
  approved: boolean,
  runnerHostGeneration?: string,
): ApprovalDispatchBlockReason | null {
  if (approved && approval.canApprove === false) return 'cannot_approve';
  if (!approved && approval.canDecline === false) return 'cannot_decline';
  const liveSession = sessions.find(
    item => item.runnerId === runnerId && item.hubSessionId === approval.hubSessionId,
  );
  return isStaleIntervention(liveSession, approval.turnId, approval.hostGeneration, runnerHostGeneration) ? 'stale' : null;
}

export function getQuestionDispatchBlockReason(
  sessions: readonly RemoteSessionInfo[],
  runnerId: string,
  question: Pick<RemotePendingQuestion, 'hubSessionId' | 'turnId' | 'hostGeneration'>,
  runnerHostGeneration?: string,
): QuestionDispatchBlockReason | null {
  const liveSession = sessions.find(
    item => item.runnerId === runnerId && item.hubSessionId === question.hubSessionId,
  );
  return isStaleIntervention(liveSession, question.turnId, question.hostGeneration, runnerHostGeneration) ? 'stale' : null;
}

/**
 * Separates true missing-runner context (`!runnerId || !hostGen` or invalid target) from
 * stale `hostGeneration` mismatch (`isHostGenerationMismatch(hostGen, itemHostGeneration)`).
 */
export function evaluateInterventionContextGuard(params: {
  runnerId: string;
  hubSessionId?: string;
  requireHubSessionId?: boolean;
  runnerIdOverride?: string;
  runnerHostGeneration?: string;
  itemHostGeneration?: string;
}): InterventionContextGuardResult {
  const {
    runnerId,
    hubSessionId,
    requireHubSessionId,
    runnerIdOverride,
    runnerHostGeneration,
    itemHostGeneration,
  } = params;
  const hostGen = runnerHostGeneration || itemHostGeneration;
  if (
    !runnerId ||
    (requireHubSessionId && !hubSessionId) ||
    !hostGen ||
    (runnerIdOverride && runnerIdOverride !== runnerId)
  ) {
    return { kind: 'missing_runner_context' };
  }
  if (isHostGenerationMismatch(hostGen, itemHostGeneration)) {
    return { kind: 'stale_host_generation' };
  }
  return { kind: 'ok', hostGen };
}

export function checkApprovalPreDispatch(params: {
  runnerId: string;
  runner: RemoteRunnerInfo | undefined;
  approval: RemotePendingApproval;
  approved: boolean;
  sessions: readonly RemoteSessionInfo[];
}): InterventionPreDispatchResult {
  const { runnerId, runner, approval, approved, sessions } = params;
  const ctx = evaluateInterventionContextGuard({
    runnerId,
    runnerHostGeneration: runner?.hostGeneration,
    itemHostGeneration: approval.hostGeneration,
  });
  if (ctx.kind === 'missing_runner_context') {
    return { ok: false, kind: 'missing_runner_context', refreshSnapshot: true, toast: MISSING_RUNNER_CONTEXT_TOAST_ZH };
  }
  if (ctx.kind === 'stale_host_generation') {
    return { ok: false, kind: 'stale', refreshSnapshot: true, toast: STALE_APPROVAL_TOAST_ZH };
  }
  const writeBlock = getLiveSessionWriteBlockReason(sessions, runnerId, approval.hubSessionId, runner);
  if (writeBlock) return { ok: false, kind: 'write_blocked', reason: writeBlock };
  const block = getApprovalDispatchBlockReason(sessions, runnerId, approval, approved, runner?.hostGeneration);
  if (block === 'stale') {
    return { ok: false, kind: 'stale', refreshSnapshot: true, toast: STALE_APPROVAL_TOAST_ZH };
  }
  if (block) return { ok: false, kind: 'capability_blocked', refreshSnapshot: false };
  return { ok: true, hostGen: ctx.hostGen };
}

export function checkQuestionPreDispatch(params: {
  runnerId: string;
  runnerIdOverride?: string;
  runner: RemoteRunnerInfo | undefined;
  question: RemotePendingQuestion;
  sessions: readonly RemoteSessionInfo[];
}): InterventionPreDispatchResult {
  const { runnerId, runnerIdOverride, runner, question, sessions } = params;
  const ctx = evaluateInterventionContextGuard({
    runnerId,
    hubSessionId: question.hubSessionId,
    requireHubSessionId: true,
    runnerIdOverride,
    runnerHostGeneration: runner?.hostGeneration,
    itemHostGeneration: question.hostGeneration,
  });
  if (ctx.kind === 'missing_runner_context') {
    return { ok: false, kind: 'missing_runner_context', refreshSnapshot: true, toast: MISSING_RUNNER_CONTEXT_TOAST_ZH };
  }
  if (ctx.kind === 'stale_host_generation') {
    return { ok: false, kind: 'stale', refreshSnapshot: true, toast: STALE_QUESTION_TOAST_ZH };
  }
  const writeBlock = getLiveSessionWriteBlockReason(sessions, runnerId, question.hubSessionId, runner);
  if (writeBlock) return { ok: false, kind: 'write_blocked', reason: writeBlock };
  if (getQuestionDispatchBlockReason(sessions, runnerId, question, runner?.hostGeneration)) {
    return { ok: false, kind: 'stale', refreshSnapshot: true, toast: STALE_QUESTION_TOAST_ZH };
  }
  return { ok: true, hostGen: ctx.hostGen };
}

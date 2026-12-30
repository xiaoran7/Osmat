/**
 * Osmat — Store-backed Remote Question Drafts & Stable Command ID Coordinator (`questionDraftStore.ts`).
 * Preserves user selections and custom text across card unmounts, session switches, and transient `host_lost`
 * disconnects, while keeping retry `client_cmd_id` stable across unknown outcomes.
 * Author: Tanner
 */
import { useEffect, useState } from 'react';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import {
  extractRemoteCommandReceipt,
  hasTerminalCommandReceipt,
  type RemoteCommandReceiptCarrier,
} from '../lib/remoteCommandReconcile';

export interface QuestionDraft {
  picked: string[];
  custom: string;
  preferCustom: boolean;
}

export type QuestionAnswerOutcome = 'confirmed' | 'pending' | 'already_resolved' | 'failed';

export interface QuestionCommandMeta {
  clientCmdId: string;
  answerDigest: string;
  terminalFailure: boolean;
  pendingAttempt?: boolean;
}

interface QuestionDispatchSettlement {
  outcome: QuestionAnswerOutcome;
  succeeded: boolean;
  tactile: 'tick' | 'light' | 'confirm' | 'reject';
  removeQuestion: boolean;
  scheduleRefresh: boolean;
  toast?: string;
}

export const EMPTY_QUESTION_DRAFT: QuestionDraft = {
  picked: [],
  custom: '',
  preferCustom: false,
};

type ParsedAttemptKey = {
  runnerId: string;
  hubSessionId: string;
  questionId: string;
  hostGeneration?: string;
  turnId?: string;
};

const drafts = new Map<string, QuestionDraft>();
const cmdMeta = new Map<string, QuestionCommandMeta>();
const listeners = new Set<() => void>();
let draftsSnapshot: ReadonlyMap<string, QuestionDraft> = new Map();

function notifyDraftListeners(): void {
  draftsSnapshot = new Map(drafts);
  for (const listener of listeners) listener();
}

function parseAttemptKey(key: string): ParsedAttemptKey | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length < 3) return null;
    const [runnerId, hubSessionId, questionId, hostGeneration, turnId] = parsed;
    if (typeof runnerId !== 'string' || typeof hubSessionId !== 'string' || typeof questionId !== 'string') {
      return null;
    }
    return {
      runnerId,
      hubSessionId,
      questionId,
      hostGeneration: typeof hostGeneration === 'string' ? hostGeneration : undefined,
      turnId: typeof turnId === 'string' ? turnId : undefined,
    };
  } catch {
    return null;
  }
}

function isEmptyDraft(draft: QuestionDraft): boolean {
  return draft.picked.length === 0 && draft.custom.length === 0 && !draft.preferCustom;
}

export function getQuestionDraft(attemptKey: string): QuestionDraft | undefined {
  return drafts.get(attemptKey);
}

export function setQuestionDraft(attemptKey: string, draft: QuestionDraft): void {
  if (isEmptyDraft(draft)) {
    if (drafts.delete(attemptKey)) notifyDraftListeners();
    return;
  }
  drafts.set(attemptKey, {
    picked: [...draft.picked],
    custom: draft.custom,
    preferCustom: draft.preferCustom,
  });
  notifyDraftListeners();
}

export function deleteQuestionDraft(attemptKey: string): void {
  const removedDraft = drafts.delete(attemptKey);
  cmdMeta.delete(attemptKey);
  if (removedDraft) notifyDraftListeners();
}

export function clearAllQuestionDrafts(): void {
  const hadDrafts = drafts.size > 0;
  drafts.clear();
  cmdMeta.clear();
  if (hadDrafts) notifyDraftListeners();
}

export function clearQuestionDraftsForResolved(
  runnerId: string,
  hubSessionId: string,
  questionId: string,
  hostGeneration?: string,
  turnId?: string,
  requireConfirmedFences = false,
): void {
  const keys = new Set([...drafts.keys(), ...cmdMeta.keys()]);
  const matches: string[] = [];
  for (const key of keys) {
    const parsed = parseAttemptKey(key);
    if (!parsed) continue;
    if (parsed.runnerId !== runnerId || parsed.questionId !== questionId) continue;
    if (hubSessionId && parsed.hubSessionId !== hubSessionId) continue;
    if (requireConfirmedFences) {
      if (parsed.hostGeneration && hostGeneration !== parsed.hostGeneration) continue;
      if (parsed.turnId && turnId !== parsed.turnId) continue;
    } else {
      if (hostGeneration && parsed.hostGeneration && parsed.hostGeneration !== hostGeneration) continue;
      if (turnId && parsed.turnId && parsed.turnId !== turnId) continue;
    }
    matches.push(key);
  }
  // Mirror removeQuestion: when hubSessionId is missing, only clear an unambiguous match.
  if (!hubSessionId && matches.length !== 1) return;
  let changed = false;
  for (const key of matches) {
    if (drafts.delete(key)) changed = true;
    cmdMeta.delete(key);
  }
  if (changed) notifyDraftListeners();
}

export function clearQuestionDraftsForTurn(
  runnerId: string,
  hubSessionId: string,
  turnId?: string,
  hostGeneration?: string,
): void {
  const keys = new Set([...drafts.keys(), ...cmdMeta.keys()]);
  let changed = false;
  for (const key of keys) {
    const parsed = parseAttemptKey(key);
    if (!parsed) continue;
    if ((runnerId && parsed.runnerId !== runnerId) || parsed.hubSessionId !== hubSessionId) continue;
    if (turnId && parsed.turnId && parsed.turnId !== turnId) continue;
    if (hostGeneration && parsed.hostGeneration && parsed.hostGeneration !== hostGeneration) continue;
    if (drafts.delete(key)) changed = true;
    cmdMeta.delete(key);
  }
  if (changed) notifyDraftListeners();
}

function clearQuestionDraftsForHostGeneration(runnerId: string, currentHostGeneration: string): void {
  if (!runnerId || !currentHostGeneration) return;
  const keys = new Set([...drafts.keys(), ...cmdMeta.keys()]);
  let changed = false;
  for (const key of keys) {
    const parsed = parseAttemptKey(key);
    if (!parsed || parsed.runnerId !== runnerId) continue;
    if (parsed.hostGeneration && parsed.hostGeneration !== currentHostGeneration) {
      if (drafts.delete(key)) changed = true;
      cmdMeta.delete(key);
    }
  }
  if (changed) notifyDraftListeners();
}

export function pruneQuestionDraftsForRunners(runners: ReadonlyArray<Pick<RemoteRunnerInfo, 'id' | 'hostGeneration'>>): void {
  if (drafts.size === 0 && cmdMeta.size === 0) return;
  for (const runner of runners) {
    if (runner.hostGeneration) {
      clearQuestionDraftsForHostGeneration(runner.id, runner.hostGeneration);
    }
  }
}

function subscribeQuestionDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getQuestionDraftsSnapshot(): ReadonlyMap<string, QuestionDraft> {
  return draftsSnapshot;
}

export function useQuestionDrafts(): ReadonlyMap<string, QuestionDraft> {
  const [snapshot, setSnapshot] = useState<ReadonlyMap<string, QuestionDraft>>(getQuestionDraftsSnapshot);
  useEffect(() => {
    setSnapshot(getQuestionDraftsSnapshot());
    return subscribeQuestionDrafts(() => setSnapshot(getQuestionDraftsSnapshot()));
  }, []);
  return snapshot;
}

export function getQuestionCommandMeta(attemptKey: string): QuestionCommandMeta | undefined {
  return cmdMeta.get(attemptKey);
}

export function getOrCreateQuestionCmdId(
  attemptKey: string,
  answer: string | string[],
  createId: () => string,
): string {
  const answerDigest = JSON.stringify(answer);
  const existing = cmdMeta.get(attemptKey);
  if (existing && existing.answerDigest === answerDigest && !existing.terminalFailure) {
    return existing.clientCmdId;
  }
  const clientCmdId = createId();
  cmdMeta.set(attemptKey, { clientCmdId, answerDigest, terminalFailure: false, pendingAttempt: false });
  return clientCmdId;
}

export function settleQuestionDispatch(
  attemptKey: string,
  res: {
    ok: boolean;
    errorCode?: string;
    errorMessage?: string;
    data?: RemoteCommandReceiptCarrier['data'];
    errorPayload?: RemoteCommandReceiptCarrier['errorPayload'];
  },
): QuestionDispatchSettlement {
  if (res.ok) {
    deleteQuestionDraft(attemptKey);
    return {
      outcome: 'confirmed',
      succeeded: true,
      tactile: 'confirm',
      removeQuestion: true,
      scheduleRefresh: true,
      toast: '已回复远端提问',
    };
  }
  if (res.errorCode === 'question_not_pending') {
    deleteQuestionDraft(attemptKey);
    return {
      outcome: 'already_resolved',
      succeeded: true,
      tactile: 'light',
      removeQuestion: true,
      scheduleRefresh: true,
      toast: '该提问已在其他端处理或已失效',
    };
  }
  if (
    res.errorCode === 'command_outcome_unknown' ||
    res.errorCode === 'indeterminate' ||
    res.errorCode === 'question_unconfirmed'
  ) {
    const existing = cmdMeta.get(attemptKey);
    if (existing) {
      cmdMeta.set(attemptKey, { ...existing, terminalFailure: false, pendingAttempt: true });
    }
    return {
      outcome: 'pending',
      succeeded: false,
      tactile: 'tick',
      removeQuestion: false,
      scheduleRefresh: true,
    };
  }
  const existing = cmdMeta.get(attemptKey);
  if (existing) {
    const receipt = extractRemoteCommandReceipt(res);
    const hasMismatchedReceipt = Boolean(receipt?.client_cmd_id && receipt.client_cmd_id !== existing.clientCmdId);
    const hasPendingAttempt = Boolean(existing.pendingAttempt);
    if (!hasMismatchedReceipt && (!hasPendingAttempt || hasTerminalCommandReceipt(res, existing.clientCmdId))) {
      cmdMeta.set(attemptKey, { ...existing, terminalFailure: true, pendingAttempt: false });
    }
  }
  return {
    outcome: 'failed',
    succeeded: false,
    tactile: 'reject',
    removeQuestion: false,
    scheduleRefresh: false,
    toast: res.errorMessage ?? '工作站尚未确认回复送达',
  };
}

registerPlatformTenantCacheResetHook(clearAllQuestionDrafts);

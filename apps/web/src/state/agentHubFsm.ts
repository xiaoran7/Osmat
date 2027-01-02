/**
 * Osmat — AgentHub Gateway & Control Finite State Machine, Local-First Snapshot Cache,
 * Optimistic Transcript Merging & Wire Intervention Reducers (`agentHubFsm.ts`).
 * Aligns strictly with `@xiaoran7/agenthub-remote-core` wire event kinds (`approval_requested`,
 * `approval_resolved`, `question_requested`, `question_resolved`, `host_lost`, `ready`) and
 * live title-preserving binding updates.
 * Author: Tanner
 */
import { matchesPromptReceipt, type ExtractedRemoteCommandReceipt } from '../lib/remoteCommandReconcile';
import { promptWithFiles, restorePromptImages, sentImages } from './remotePromptImages';
import { codexDisplayItem } from '../lib/codexTranscript';
import { isCommittedRemoteReceiptStatus } from '../lib/remoteFollowUps';
import { preserveFinishedCodexTurn, sameProviderSessionId, sanitizeSessionTitle } from '../lib/agenthubSessionTree';
import {
  isActiveSessionState,
  isFenceableStateTransition,
  isOwnedOrTurnBearingSession,
  maxPositiveCursor,
  normalizePositiveCursor,
  resolveEffectiveBindingCursor,
  resolveEffectiveBindingStateAtMs,
  shouldRejectBindingUpdate,
} from './sessionStateFence';
import type { ComposerPermission } from '../lib/composerPermissions';
import { promptWithReceipt } from '../lib/remoteCommandRetry';
import type {
  RemoteCommandRecord,
  RemoteRunnerInfo,
  RemoteSessionInfo,
  RemoteTranscriptItem,
  SnapshotBindingUpdate,
} from '../lib/agenthubRemoteClient';
export {
  applyGlobalStreamFrameToInterventions,
  approvalAttemptKey,
  checkApprovalPreDispatch,
  checkQuestionPreDispatch,
  clearApprovalCommandAttempts,
  clearQuestionCommandAttempts,
  extractInitialGlobalInterventions,
  getApprovalDispatchBlockReason,
  getQuestionDispatchBlockReason,
  interventionKey,
  isHostGenerationMismatch,
  isRemoteFrameForSession,
  isStaleIntervention,
  mergeGlobalPendingApprovals,
  mergeGlobalPendingQuestions,
  MISSING_RUNNER_CONTEXT_TOAST_ZH,
  parseRawApproval,
  parseRawQuestion,
  questionAttemptKey,
  questionKey,
  reconcileSnapshotInterventions,
  recordAuthoritativeInterventionCursors,
  rememberApprovalCommandAttempt,
  rememberQuestionCommandAttempt,
  removeApproval,
  removeQuestion,
  shouldSkipStaleInterventionFrame,
  STALE_APPROVAL_TOAST_ZH,
  STALE_QUESTION_TOAST_ZH,
  syncSnapshotInterventions,
  type ApprovalCommandAttempt,
  type ApprovalDispatchBlockReason,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
  type QuestionCommandAttempt,
  type QuestionDispatchBlockReason,
} from './agentHubInterventions';

export type AgentHubGatewayPhase =
  | 'unconfigured'
  | 'offline'
  | 'offline_cached'
  | 'auth_required'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'error';

export type AgentHubControlPhase =
  | 'readonly'
  | 'acquiring'
  | 'controlled'
  | 'releasing'
  | 'interrupting';

export type ControlFsmEvent =
  | { type: 'SYNC_HOST'; controlConnected: boolean; releasingControl?: boolean }
  | { type: 'BEGIN_ACQUIRE' }
  | { type: 'BEGIN_RELEASE' }
  | { type: 'BEGIN_INTERRUPT' }
  | { type: 'CMD_OK'; action: 'acquire' | 'release' | 'interrupt' }
  | { type: 'CMD_FAIL'; action?: 'acquire' | 'release' | 'interrupt' | 'prompt' | 'command'; fallbackControlled: boolean };

export interface OptimisticRemoteAttachment {
  name: string;
  media_type: string;
  encoding: 'base64' | 'utf8';
  data: string;
}

export interface OptimisticRemotePrompt {
  id: string;
  turnId?: string;
  turnEnded?: boolean;
  runnerId: string;
  hubSessionId: string;
  text: string;
  rawText?: string;
  clientCmdId?: string;
  providerSessionId?: string;
  rejectedByRunner?: boolean;
  launch?: { workspacePath: string; label: string; agentType?: string };
  createdAt: number;
  status: 'sending' | 'sent' | 'failed';
  errorCode?: string;
  retryCommand?: { hostGeneration: string; command: Record<string, unknown> };
  errorMessage?: string;
  acquireControl?: boolean;
  expectedTurnId?: string;
  permissionMode?: ComposerPermission;
  model?: string;
  effort?: string;
  attachments?: OptimisticRemoteAttachment[];
  priorUserKeys?: ReadonlySet<string>;
}

export interface CachedAgentHubSnapshot {
  endpoint?: { hub: string; account?: string };
  cachedAt: number;
  configured: boolean;
  cursor: number;
  runners: RemoteRunnerInfo[];
  sessions: RemoteSessionInfo[];
}

const AH_CACHE_KEY = 'osmat.v25.agenthub-snapshot-cache';

/**
 * Pure finite-state reducer for AgentHub remote session control fencing.
 * Guarantees deterministic UI transitions with zero illegal mode combinations.
 */
export function transitionControlFsm(
  current: AgentHubControlPhase,
  event: ControlFsmEvent,
): AgentHubControlPhase {
  switch (event.type) {
    case 'SYNC_HOST':
      if (current === 'acquiring' && event.controlConnected) return 'controlled';
      if (current === 'releasing' && !event.controlConnected) {
        return event.releasingControl ? 'releasing' : 'readonly';
      }
      if (current === 'acquiring' || current === 'releasing' || current === 'interrupting') {
        return current;
      }
      if (event.releasingControl && !event.controlConnected) return 'releasing';
      return event.controlConnected ? 'controlled' : 'readonly';
    case 'BEGIN_ACQUIRE':
      return current === 'controlled' ? 'controlled' : 'acquiring';
    case 'BEGIN_RELEASE':
      return current === 'readonly' ? 'readonly' : 'releasing';
    case 'BEGIN_INTERRUPT':
      return 'interrupting';
    case 'CMD_OK':
      if (event.action === 'acquire') return 'controlled';
      if (event.action === 'release') return 'readonly';
      return current === 'interrupting' ? 'controlled' : current;
    case 'CMD_FAIL':
      if (event.action) {
        if (current === 'interrupting' && event.action !== 'interrupt') return current;
        if (current === 'acquiring' && event.action !== 'acquire' && event.action !== 'prompt') return current;
        if (current === 'releasing' && event.action !== 'release') return current;
      }
      return event.fallbackControlled ? 'controlled' : 'readonly';
  }
}

export function deriveGatewayPhase(params: {
  configured: boolean;
  browserOnline: boolean;
  loading: boolean;
  error: string;
  streamState: 'connected' | 'disconnected';
  hasCachedData: boolean;
  authPaused?: boolean;
}): AgentHubGatewayPhase {
  if (!params.configured) return 'unconfigured';
  if (!params.browserOnline) return params.hasCachedData ? 'offline_cached' : 'offline';
  if (params.authPaused) return 'auth_required';
  if (params.error) return params.hasCachedData ? 'reconnecting' : 'error';
  if (params.streamState === 'connected') return 'live';
  if (params.loading) return 'connecting';
  return 'reconnecting';
}

/* ==========================================================================
   Local-First Non-Secret Snapshot Cache
   ========================================================================== */
export function readCachedAgentHubSnapshot(): CachedAgentHubSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(AH_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedAgentHubSnapshot>;
    if (!Array.isArray(parsed.runners) || !Array.isArray(parsed.sessions)) return null;
    return {
      endpoint: parsed.endpoint,
      cachedAt: typeof parsed.cachedAt === 'number' ? parsed.cachedAt : Date.now(),
      configured: Boolean(parsed.configured),
      cursor: typeof parsed.cursor === 'number' ? parsed.cursor : 0,
      runners: parsed.runners,
      sessions: parsed.sessions,
    };
  } catch {
    return null;
  }
}

export function writeCachedAgentHubSnapshot(snap: CachedAgentHubSnapshot): void {
  if (typeof window === 'undefined') return;
  try {
    const isLiveState = (st?: string) =>
      /^(?:running|active|streaming|executing|thinking|working|busy|in_progress|awaiting_permission|waiting_approval|awaiting_input|waiting_input)$/i.test(
        (st ?? '').trim(),
      );
    const prioritizedSessions = [...snap.sessions].sort((a, b) => {
      const aLive = (isLiveState(a.executionState) || a.desktopActive ? 2 : 0) + (a.controlConnected ? 1 : 0);
      const bLive = (isLiveState(b.executionState) || b.desktopActive ? 2 : 0) + (b.controlConnected ? 1 : 0);
      if (bLive !== aLive) return bLive - aLive;
      return (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0);
    });
    const compact: CachedAgentHubSnapshot = {
      endpoint: snap.endpoint,
      cachedAt: snap.cachedAt,
      configured: snap.configured,
      cursor: snap.cursor,
      runners: snap.runners.slice(0, 32).map((r) => {
        const prioritizedCandidates = [...(r.candidates ?? [])].sort((a, b) => {
          const aLive = isLiveState(a.executionState) || a.desktopActive ? 1 : 0;
          const bLive = isLiveState(b.executionState) || b.desktopActive ? 1 : 0;
          if (bLive !== aLive) return bLive - aLive;
          return (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0);
        });
        return {
          ...r,
          workspaces: r.workspaces.slice(0, 64),
          candidates: prioritizedCandidates.slice(0, 48),
          // Cached slices are never full discovery; force silent /hello hydration on next boot
          hasFullDiscovery: false,
          pendingApprovals: undefined,
          pendingQuestions: undefined,
        };
      }),
      sessions: prioritizedSessions.slice(0, 120),
    };
    window.localStorage.setItem(AH_CACHE_KEY, JSON.stringify(compact));
  } catch { /* ignore storage quota */ }
}

/* ==========================================================================
   Optimistic Prompt Merging & Reconciliation (Eventual Consistency)
   ========================================================================== */
export interface MergedRemoteTranscriptItem extends RemoteTranscriptItem {
  missingImageCount?: number;
  imageNames?: string[];
  optimisticStatus?: 'sending' | 'sent' | 'failed';
  optimisticId?: string;
  optimisticError?: string;
  optimisticErrorCode?: string;
  optimisticRawText?: string;
  optimisticAttachments?: OptimisticRemoteAttachment[];
}

function normalizeOptimisticMatchText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function remoteUserKey(item: RemoteTranscriptItem): string {
  return item.turnId ? `user:${item.turnId}` : item.id;
}

export function applyPromptReceipt(
  prompts: OptimisticRemotePrompt[], runnerId: string, receipt: ExtractedRemoteCommandReceipt | undefined,
): OptimisticRemotePrompt[] {
  if (!receipt?.client_cmd_id) return prompts;
  const target = prompts.find(item => item.runnerId === runnerId && item.clientCmdId === receipt.client_cmd_id);
  if (!target) return prompts;
  const updated = promptWithReceipt(target, receipt);
  return updated === target ? prompts : prompts.map(item => item === target ? updated : item);
}

function historyReceipt(item: OptimisticRemotePrompt, commands?: readonly RemoteCommandRecord[]) {
  if (!item.clientCmdId) return;
  const record = commands?.find(({ command }) => command.client_cmd_id === item.clientCmdId);
  if (!record?.receipt) return;
  const { command, receipt } = record;
  if (command.hub_session_id && command.hub_session_id !== item.hubSessionId) return;
  if (item.retryCommand && (!command.hub_session_id || command.host_generation !== item.retryCommand.hostGeneration)) return;
  return receipt;
}

function matchOptimisticPrompts(
  canonical: ReadonlyArray<RemoteTranscriptItem>,
  scoped: ReadonlyArray<OptimisticRemotePrompt>,
  commands: ReadonlyArray<RemoteCommandRecord> | undefined,
  interruptedTurns?: ReadonlySet<string>,
) {
  const reconciled = new Map<string, RemoteTranscriptItem | null>();
  if (scoped.length === 0) return reconciled;
  const canonicalUsers = canonical.filter(item => item.kind === 'user');

  const claimedCanonicalUserSlots = new Set<number>();
  for (const opt of scoped) {
    if (opt.status === 'failed' && opt.errorCode !== 'command_outcome_unknown' && opt.errorCode !== 'indeterminate') continue;
    const normOpt = normalizeOptimisticMatchText(promptWithFiles(opt.rawText ?? opt.text, opt.attachments));
    const receipt = historyReceipt(opt, commands);
    const turnId = receipt && isCommittedRemoteReceiptStatus(receipt.status) && matchesPromptReceipt(opt, receipt)
      ? receipt.result?.turn?.id ?? opt.turnId : opt.turnId;
    if (turnId && interruptedTurns?.has(turnId) && !opt.expectedTurnId && opt.status !== 'failed') {
      reconciled.set(opt.id, null);
      continue;
    }
    let matchedSlot = canonicalUsers.findIndex((user, index) =>
      !claimedCanonicalUserSlots.has(index) && (user.id === opt.clientCmdId ||
        Boolean(!opt.expectedTurnId && turnId && remoteUserKey(user) === `user:${turnId}`)));
    if (matchedSlot < 0 && (normOpt || opt.attachments?.length)) {
      matchedSlot = canonicalUsers.findIndex((user, index) =>
        !opt.priorUserKeys?.has(opt.expectedTurnId ? user.id : remoteUserKey(user)) && !claimedCanonicalUserSlots.has(index) &&
        (opt.expectedTurnId ? !user.turnId || user.turnId === opt.expectedTurnId : !(turnId && (user.turnId || user.id.startsWith('user:')))) &&
        matchesPrompt(user, normOpt, opt.attachments));
    }
    if (matchedSlot >= 0) {
      claimedCanonicalUserSlots.add(matchedSlot);
      reconciled.set(opt.id, canonicalUsers[matchedSlot]!);
    }
  }
  return reconciled;
}

function matchesPrompt(user: RemoteTranscriptItem, text: string, attachments?: OptimisticRemoteAttachment[]) {
  const display = codexDisplayItem(user);
  if (normalizeOptimisticMatchText(display.text) !== text) return false;
  const names = display.imageNames ?? user.images?.map(image => image.name);
  if (!names?.length) return Boolean(text);
  const sent = sentImages(attachments);
  return sent?.length === names.length && names.every((name, index) => !name || name === sent[index]?.name);
}

export function pruneReconciledOptimisticPrompts(
  optimisticList: ReadonlyArray<OptimisticRemotePrompt>,
  canonical: ReadonlyArray<RemoteTranscriptItem>,
  runnerId: string,
  hubSessionId: string,
  commands?: ReadonlyArray<RemoteCommandRecord>,
  interruptedTurns?: ReadonlySet<string>,
  failedTurnId?: string,
): OptimisticRemotePrompt[] {
  const updated = commands?.length || failedTurnId ? optimisticList.map(item => {
    if (item.runnerId !== runnerId || item.hubSessionId !== hubSessionId) return item;
    const receipt = historyReceipt(item, commands);
    const next = receipt ? promptWithReceipt(item, receipt) : item;
    return failedTurnId && next.status === 'sent' && !next.turnEnded &&
      (next.turnId ?? next.expectedTurnId) === failedTurnId ? { ...next, turnEnded: true } : next;
  }) : optimisticList;
  const scoped = updated.filter(
    (item) => item.runnerId === runnerId && item.hubSessionId === hubSessionId,
  );
  if (scoped.length === 0) return optimisticList as OptimisticRemotePrompt[];
  const reconciled = matchOptimisticPrompts(canonical, scoped, commands, interruptedTurns);
  const pending = new Set(commands?.filter(command => !command.receipt).map(({ command }) => command.client_cmd_id));
  const remaining = updated.filter(item => !reconciled.has(item.id) ||
    (reconciled.get(item.id) && item.clientCmdId && pending.has(item.clientCmdId)));
  return remaining.length === optimisticList.length && remaining.every((item, index) => item === optimisticList[index])
    ? optimisticList as OptimisticRemotePrompt[] : remaining;
}

export function mergeOptimisticTranscript(
  canonical: ReadonlyArray<RemoteTranscriptItem>,
  optimisticList: ReadonlyArray<OptimisticRemotePrompt>,
  runnerId: string,
  hubSessionId: string,
  commands?: ReadonlyArray<RemoteCommandRecord>,
  interruptedTurns?: ReadonlySet<string>,
): MergedRemoteTranscriptItem[] {
  const scoped = optimisticList.filter(
    (item) => item.runnerId === runnerId && item.hubSessionId === hubSessionId,
  );
  const reconciled = matchOptimisticPrompts(canonical, scoped, commands, interruptedTurns);
  const matchedImages = new Map<RemoteTranscriptItem, NonNullable<RemoteTranscriptItem['images']>>();
  const pending: MergedRemoteTranscriptItem[] = [];
  for (const opt of scoped) {
    const match = reconciled.get(opt.id);
    if (match === null) continue;
    const images = sentImages(opt.attachments);
    if (match) {
      if (images) matchedImages.set(match, images);
      continue;
    }
    pending.push({
      id: opt.id,
      kind: 'user',
      text: promptWithFiles(opt.text, opt.attachments),
      images,
      timestamp: opt.createdAt,
      optimisticStatus: opt.turnEnded ? undefined : opt.status,
      ...(opt.turnEnded && { turnId: opt.turnId ?? opt.expectedTurnId }),
      optimisticId: opt.id,
      optimisticErrorCode: opt.errorCode,
      ...(opt.errorMessage ? { optimisticError: opt.errorMessage } : {}),
      ...(opt.rawText !== undefined ? { optimisticRawText: opt.rawText } : {}),
      ...(opt.attachments?.length ? { optimisticAttachments: opt.attachments } : {}),
    });
  }

  const items = restorePromptImages(canonical, runnerId, hubSessionId, commands ?? [], matchedImages);
  if (!pending.length) return items;
  const merged = [...items];
  for (const item of pending) {
    const index = item.turnId ? merged.findIndex(entry => entry.id === `err:${item.turnId}`) : -1;
    merged.splice(index === -1 ? merged.length : index, 0, item);
  }
  return merged;
}

/* ==========================================================================
   Binding Live Updates
   ========================================================================== */
export function applyBindingUpdatesToSessions(
  prev: RemoteSessionInfo[],
  updates: ReadonlyArray<SnapshotBindingUpdate>,
  runners: ReadonlyArray<RemoteRunnerInfo>,
  observedAtMs?: number,
): RemoteSessionInfo[] {
  if (updates.length === 0) return prev;
  let nextList: RemoteSessionInfo[] | null = null;
  const ensureMutable = () => {
    if (nextList === null) nextList = [...prev];
    return nextList;
  };
  for (const upd of updates) {
    const hubSid = upd.binding.hub_session_id;
    if (!hubSid || !upd.runnerId) continue;
    const list = nextList ?? prev;
    const idx = list.findIndex((s) => s.runnerId === upd.runnerId && s.hubSessionId === hubSid);
    const runner = runners.find((r) => r.id === upd.runnerId);
    const nextWs = upd.binding.workspace_path || '';
    const nextExec = upd.binding.execution_state || 'unknown';
    const nextCtrl = Boolean(upd.binding.control_connected);
    const rawHostGen = (upd.binding as unknown as { host_generation?: string }).host_generation;
    if (rawHostGen && runner?.hostGeneration && rawHostGen !== runner.hostGeneration) continue;
    const rawTitle = (upd.binding as unknown as { title?: unknown }).title;
    const incomingTitle = typeof rawTitle === 'string' && !rawTitle.trimStart().startsWith('[附件')
      ? sanitizeSessionTitle(rawTitle, '') : '';
    const nextProviderSid = upd.binding.provider_session_id || undefined;
    const nextTurnId = upd.binding.current_turn_id ?? null;
    const updCursor = normalizePositiveCursor(upd.cursor);

    if (idx < 0) {
      const wsLabel =
        (nextWs && runner?.workspaceLabels[nextWs]) ||
        nextWs.split(/[/\\]/).filter(Boolean).pop() ||
        '';
      const title = incomingTitle || (wsLabel ? `${wsLabel} · ${hubSid.slice(-6)}` : hubSid);
      const isFenceableNew = isOwnedOrTurnBearingSession({
        controlConnected: nextCtrl,
        currentTurnId: nextTurnId,
        executionState: nextExec,
      });
      const newBindingStateAtMs = isFenceableNew ? (observedAtMs ?? Date.now()) : undefined;
      ensureMutable().unshift({
        hubSessionId: hubSid,
        runnerId: upd.runnerId,
        title,
        hasExplicitTitle: Boolean(incomingTitle),
        agent: upd.provider || 'agent',
        workspacePath: nextWs,
        executionState: nextExec,
        controlConnected: nextCtrl,
        hostGeneration: rawHostGen || runner?.hostGeneration || '',
        online: runner ? runner.online : true,
        ...(nextProviderSid ? { providerSessionId: nextProviderSid } : {}),
        currentTurnId: nextTurnId,
        ...(newBindingStateAtMs !== undefined ? { bindingStateAtMs: newBindingStateAtMs } : {}),
        ...(isFenceableNew && updCursor !== undefined ? { bindingCursor: updCursor } : {}),
      });
      continue;
    }
    const cur = list[idx]!;
    const nextHostGen = rawHostGen || runner?.hostGeneration || cur.hostGeneration || '';
    const nextOnline = runner ? runner.online : true;
    const nextWorkspacePath = nextWs || cur.workspacePath;
    const nextAgent = upd.provider || cur.agent;
    const nextTitle = incomingTitle || cur.title;
    const resolvedProviderSid = nextProviderSid || cur.providerSessionId;
    const resolvedExec = nextExec === 'unknown' && nextTurnId && nextTurnId === cur.currentTurnId && nextHostGen === cur.hostGeneration &&
      cur.executionState !== 'releasing_control' ? cur.executionState : nextExec;
    const stateChanged = cur.executionState !== resolvedExec || (cur.currentTurnId ?? null) !== nextTurnId
      || cur.controlConnected !== nextCtrl || cur.hostGeneration !== nextHostGen;
    // A completed release is reported as unknown. Fence out older reads even though the execution state is empty.
    const controlChanged = cur.controlConnected !== nextCtrl || cur.executionState === 'releasing_control';
    const curBindingAt = resolveEffectiveBindingStateAtMs(cur);
    const curCursor = resolveEffectiveBindingCursor(cur);
    const sameBindingIdentity =
      cur.hostGeneration === nextHostGen &&
      (sameProviderSessionId(cur.providerSessionId, nextProviderSid) || !nextProviderSid);
    const nextDesktopActive =
      sameBindingIdentity &&
      !nextCtrl &&
      !nextTurnId?.trim() &&
      !controlChanged &&
      resolvedExec === 'unknown' &&
      cur.desktopActive === true;
    const nextStateView = {
      executionState: resolvedExec,
      currentTurnId: nextTurnId,
      controlConnected: nextCtrl,
      desktopActive: nextDesktopActive,
    };
    const isActiveOwned = isActiveSessionState(nextStateView) && (nextCtrl || Boolean(nextTurnId?.trim()));
    const isFenceableTransition =
      isFenceableStateTransition(cur, nextStateView) ||
      cur.bindingStateAtMs !== undefined;
    const effectiveObservedAtMs = observedAtMs ?? (isActiveOwned || controlChanged ? Date.now() : undefined);
    if (sameBindingIdentity && shouldRejectBindingUpdate(cur, nextStateView, effectiveObservedAtMs, updCursor)) {
      continue;
    }
    const shouldStamp =
      effectiveObservedAtMs !== undefined &&
      isFenceableTransition &&
      ((stateChanged && (nextExec !== 'unknown' || controlChanged)) ||
        (cur.bindingStateAtMs === undefined && isActiveOwned && nextExec !== 'unknown'));
    const bindingStateAtMs = shouldStamp
      ? Math.max(curBindingAt, effectiveObservedAtMs)
      : cur.bindingStateAtMs;
    const bindingCursor = sameBindingIdentity
      ? (updCursor === undefined && stateChanged
          ? undefined
          : isFenceableTransition || curCursor !== undefined
            ? (stateChanged || isActiveOwned || updCursor !== undefined
                ? maxPositiveCursor(curCursor, updCursor)
                : curCursor)
            : cur.bindingCursor)
      : (isFenceableTransition ? updCursor : undefined);
    if (
      cur.executionState !== resolvedExec ||
      cur.controlConnected !== nextCtrl ||
      cur.workspacePath !== nextWorkspacePath ||
      cur.hostGeneration !== nextHostGen ||
      cur.online !== nextOnline ||
      cur.agent !== nextAgent ||
      cur.title !== nextTitle ||
      cur.providerSessionId !== resolvedProviderSid ||
      cur.currentTurnId !== nextTurnId ||
      cur.bindingStateAtMs !== bindingStateAtMs ||
      cur.bindingCursor !== bindingCursor ||
      Boolean(cur.desktopActive) !== nextDesktopActive
    ) {
      ensureMutable()[idx] = preserveFinishedCodexTurn(cur, {
        ...cur,
        title: nextTitle,
        hasExplicitTitle: Boolean(incomingTitle) || cur.hasExplicitTitle,
        executionState: resolvedExec,
        desktopActive: nextDesktopActive,
        bindingStateAtMs,
        bindingCursor,
        controlConnected: nextCtrl,
        workspacePath: nextWorkspacePath,
        hostGeneration: nextHostGen,
        online: nextOnline,
        agent: nextAgent,
        ...(resolvedProviderSid ? { providerSessionId: resolvedProviderSid } : {}),
        currentTurnId: nextTurnId,
        failedTurnId: undefined,
      });
    }
  }
  return nextList ?? prev;
}

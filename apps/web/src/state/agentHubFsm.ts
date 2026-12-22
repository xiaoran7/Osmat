/**
 * Osmat — AgentHub Gateway & Control Finite State Machine, Local-First Snapshot Cache,
 * Optimistic Transcript Merging & Wire Intervention Reducers (`agentHubFsm.ts`).
 * Aligns strictly with `@xiaoran7/agenthub-remote-core` wire event kinds (`approval_requested`,
 * `approval_resolved`, `question_requested`, `question_resolved`, `host_lost`, `ready`) and
 * live title-preserving binding updates.
 * Author: Tanner
 */
import type { RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';
import { promptWithFiles, restorePromptImages, sentImages } from './remotePromptImages';
import { codexDisplayItem } from '../lib/codexTranscript';
import { isTerminalExecutionState, preserveFinishedCodexTurn, sanitizeSessionTitle } from '../lib/agenthubSessionTree';
import type { ComposerPermission } from '../lib/composerPermissions';
import {
  formatRemoteErrorCode,
  mapCoreApproval,
  mapCoreQuestion,
  type RemoteCommandRecord,
  type RemotePendingApproval,
  type RemotePendingQuestion,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
  type RemoteTranscriptItem,
  type SnapshotBindingUpdate,
} from '../lib/agenthubRemoteClient';

export type AgentHubGatewayPhase =
  | 'unconfigured'
  | 'offline_cached'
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
  | { type: 'SYNC_HOST'; controlConnected: boolean }
  | { type: 'BEGIN_ACQUIRE' }
  | { type: 'BEGIN_RELEASE' }
  | { type: 'BEGIN_INTERRUPT' }
  | { type: 'CMD_OK'; action: 'acquire' | 'release' | 'interrupt' }
  | { type: 'CMD_FAIL'; fallbackControlled: boolean };

export interface GlobalRemoteApproval extends RemotePendingApproval {
  runnerId: string;
  sessionTitle?: string;
}

export interface GlobalRemoteQuestion extends RemotePendingQuestion {
  runnerId: string;
  sessionTitle?: string;
}

export interface OptimisticRemoteAttachment {
  name: string;
  media_type: string;
  encoding: 'base64' | 'utf8';
  data: string;
}

export interface OptimisticRemotePrompt {
  id: string;
  turnId?: string;
  runnerId: string;
  hubSessionId: string;
  text: string;
  rawText?: string;
  clientCmdId?: string;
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
      if (current === 'releasing' && !event.controlConnected) return 'readonly';
      if (current === 'acquiring' || current === 'releasing' || current === 'interrupting') {
        return current;
      }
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
}): AgentHubGatewayPhase {
  if (!params.configured) return 'unconfigured';
  if (!params.browserOnline) return params.hasCachedData ? 'offline_cached' : 'error';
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
}

function normalizeOptimisticMatchText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

export function remoteUserKey(item: RemoteTranscriptItem): string {
  return item.turnId ? `user:${item.turnId}` : item.id;
}

function promptWithReceipt(item: OptimisticRemotePrompt, receipt: NonNullable<RemoteCommandRecord['receipt']>): OptimisticRemotePrompt {
  if (receipt.status === 'accepted') {
    const turnId = receipt.result?.turn?.id ?? item.turnId;
    return item.status === 'sent' && item.turnId === turnId ? item : {
      ...item, status: 'sent', turnId, errorCode: undefined, errorMessage: undefined, retryCommand: undefined,
    };
  }
  if (!['failed', 'rejected', 'indeterminate'].includes(receipt.status)) return item;
  const errorCode = receipt.status === 'indeterminate' ? 'indeterminate' : receipt.code ?? undefined;
  if (item.status === 'failed' && item.errorCode === errorCode) return item;
  return { ...item, status: 'failed', errorCode, retryCommand: undefined,
    errorMessage: formatRemoteErrorCode(errorCode, '远端工作站拒绝了消息') };
}

export function applyPromptReceipt(
  prompts: OptimisticRemotePrompt[], runnerId: string, receipt: RemoteEvent['payload']['receipt'],
): OptimisticRemotePrompt[] {
  if (!receipt?.client_cmd_id) return prompts;
  const target = prompts.find(item => item.runnerId === runnerId && item.clientCmdId === receipt.client_cmd_id);
  if (!target) return prompts;
  const updated = promptWithReceipt(target, receipt);
  return updated === target ? prompts : prompts.map(item => item === target ? updated : item);
}

function matchOptimisticPrompts(
  canonical: ReadonlyArray<RemoteTranscriptItem>,
  scoped: ReadonlyArray<OptimisticRemotePrompt>,
  commands: ReadonlyArray<RemoteCommandRecord> | undefined,
): Map<string, RemoteTranscriptItem> {
  const reconciled = new Map<string, RemoteTranscriptItem>();
  if (scoped.length === 0 || canonical.length === 0) return reconciled;
  const canonicalUsers = canonical.filter(item => item.kind === 'user');
  if (canonicalUsers.length === 0) return reconciled;

  const claimedCanonicalUserSlots = new Set<number>();
  for (const opt of scoped) {
    if (opt.status === 'failed' && opt.errorCode !== 'command_outcome_unknown' && opt.errorCode !== 'indeterminate') continue;
    const normOpt = normalizeOptimisticMatchText(promptWithFiles(opt.rawText ?? opt.text, opt.attachments));
    const receipt = opt.clientCmdId ? commands?.find(({ command }) => command.client_cmd_id === opt.clientCmdId)?.receipt : null;
    const turnId = receipt?.status === 'accepted' ? receipt.result?.turn?.id ?? opt.turnId : opt.turnId;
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
): OptimisticRemotePrompt[] {
  const updated = commands?.length ? optimisticList.map(item => {
    if (item.runnerId !== runnerId || item.hubSessionId !== hubSessionId || !item.clientCmdId) return item;
    const receipt = commands?.find(({ command }) => command.client_cmd_id === item.clientCmdId)?.receipt;
    return receipt ? promptWithReceipt(item, receipt) : item;
  }) : optimisticList;
  const scoped = updated.filter(
    (item) => item.runnerId === runnerId && item.hubSessionId === hubSessionId,
  );
  if (scoped.length === 0) return optimisticList as OptimisticRemotePrompt[];
  const reconciled = matchOptimisticPrompts(canonical, scoped, commands);
  if (reconciled.size === 0) return (updated.every((item, index) => item === optimisticList[index])
    ? optimisticList : updated) as OptimisticRemotePrompt[];
  const pending = new Set(commands?.filter(command => !command.receipt).map(({ command }) => command.client_cmd_id));
  return updated.filter(item => !reconciled.has(item.id) || (item.clientCmdId && pending.has(item.clientCmdId)));
}

export function mergeOptimisticTranscript(
  canonical: ReadonlyArray<RemoteTranscriptItem>,
  optimisticList: ReadonlyArray<OptimisticRemotePrompt>,
  runnerId: string,
  hubSessionId: string,
  commands?: ReadonlyArray<RemoteCommandRecord>,
): MergedRemoteTranscriptItem[] {
  const scoped = optimisticList.filter(
    (item) => item.runnerId === runnerId && item.hubSessionId === hubSessionId,
  );
  const reconciled = matchOptimisticPrompts(canonical, scoped, commands);
  const matchedImages = new Map<RemoteTranscriptItem, NonNullable<RemoteTranscriptItem['images']>>();
  const pending: MergedRemoteTranscriptItem[] = [];
  for (const opt of scoped) {
    const match = reconciled.get(opt.id);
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
      optimisticStatus: opt.status,
      optimisticId: opt.id,
      optimisticErrorCode: opt.errorCode,
      ...(opt.errorMessage ? { optimisticError: opt.errorMessage } : {}),
    });
  }

  const items = restorePromptImages(canonical, runnerId, hubSessionId, commands ?? [], matchedImages);
  return pending.length > 0 ? [...items, ...pending] : items;
}

/* ==========================================================================
   Wire Approval & Question Helpers (Delegating Field Normalization to remote-core)
   ========================================================================== */
export function parseRawApproval(
  raw: Record<string, unknown>,
  runnerId: string,
  fallbackHubId = '',
): GlobalRemoteApproval | null {
  const base = mapCoreApproval(raw, fallbackHubId);
  return base ? { ...base, runnerId } : null;
}

export function parseRawQuestion(
  raw: Record<string, unknown>,
  runnerId: string,
  fallbackHubId = '',
): GlobalRemoteQuestion | null {
  const base = mapCoreQuestion(raw, fallbackHubId);
  return base ? { ...base, runnerId } : null;
}

export function extractInitialGlobalInterventions(
  runners: ReadonlyArray<RemoteRunnerInfo>,
): {
  approvals: Record<string, GlobalRemoteApproval>;
  questions: Record<string, GlobalRemoteQuestion>;
} {
  const approvals: Record<string, GlobalRemoteApproval> = {};
  const questions: Record<string, GlobalRemoteQuestion> = {};
  for (const runner of runners) {
    for (const app of runner.pendingApprovals ?? []) {
      approvals[app.approvalId] = { ...app, runnerId: runner.id };
    }
    for (const q of runner.pendingQuestions ?? []) {
      questions[q.questionId] = { ...q, runnerId: runner.id };
    }
  }
  return { approvals, questions };
}

export function applyGlobalStreamFrameToInterventions(
  frame: { runner_id: string; payload?: Record<string, unknown> },
  setApprovals: (
    updater: (prev: Record<string, GlobalRemoteApproval>) => Record<string, GlobalRemoteApproval>,
  ) => void,
  setQuestions: (
    updater: (prev: Record<string, GlobalRemoteQuestion>) => Record<string, GlobalRemoteQuestion>,
  ) => void,
  onWarnHaptic: () => void,
): void {
  const payload = frame.payload ?? {};
  const frameRunner = frame.runner_id || (typeof payload.runner_id === 'string' ? payload.runner_id : '');

  if (payload.type === 'host_lost' && frameRunner) {
    setApprovals((prev) => {
      const next: Record<string, GlobalRemoteApproval> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (item.runnerId === frameRunner) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
    setQuestions((prev) => {
      const next: Record<string, GlobalRemoteQuestion> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (item.runnerId === frameRunner) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
    return;
  }

  if (payload.type === 'ready') {
    if (Array.isArray(payload.pending_approvals)) {
      const incoming = payload.pending_approvals as Array<Record<string, unknown>>;
      setApprovals((prev) => {
        const next: Record<string, GlobalRemoteApproval> = {};
        if (frameRunner) {
          for (const [id, item] of Object.entries(prev)) {
            if (item.runnerId !== frameRunner) next[id] = item;
          }
        }
        for (const raw of incoming) {
          const parsed = parseRawApproval(raw, String(raw.runner_id ?? frameRunner));
          if (parsed) next[parsed.approvalId] = parsed;
        }
        return next;
      });
    }
    if (Array.isArray(payload.pending_questions)) {
      const incoming = payload.pending_questions as Array<Record<string, unknown>>;
      setQuestions((prev) => {
        const next: Record<string, GlobalRemoteQuestion> = {};
        if (frameRunner) {
          for (const [id, item] of Object.entries(prev)) {
            if (item.runnerId !== frameRunner) next[id] = item;
          }
        }
        for (const raw of incoming) {
          const parsed = parseRawQuestion(raw, String(raw.runner_id ?? frameRunner));
          if (parsed) next[parsed.questionId] = parsed;
        }
        return next;
      });
    }
  }

  const receipt = payload.receipt as Record<string, unknown> | undefined;
  if (receipt?.result && typeof receipt.result === 'object') {
    const resObj = receipt.result as Record<string, unknown>;
    if (typeof resObj.approval_id === 'string' && receipt.status === 'accepted' && resObj.response_sent !== false) {
      const id = resObj.approval_id;
      setApprovals((prev) => { if (!prev[id]) return prev; const c = { ...prev }; delete c[id]; return c; });
    }
    if (typeof resObj.question_id === 'string') {
      const id = resObj.question_id;
      setQuestions((prev) => { if (!prev[id]) return prev; const c = { ...prev }; delete c[id]; return c; });
    }
  }

  const native = payload.event as Record<string, unknown> | undefined;
  if (!native) return;
  const binding = native.binding as Record<string, unknown> | undefined;
  const hubSid =
    (typeof binding?.hub_session_id === 'string' && binding.hub_session_id) ||
    (typeof native.hub_session_id === 'string' ? native.hub_session_id : '');
  const evRunnerId = frameRunner || (typeof binding?.runner_id === 'string' ? binding.runner_id : '');
  const kind = String(native.kind ?? '');

  if (kind === 'approval_requested' && native.approval && typeof native.approval === 'object') {
    const parsed = parseRawApproval(native.approval as Record<string, unknown>, evRunnerId, hubSid);
    if (parsed) {
      setApprovals((prev) => ({ ...prev, [parsed.approvalId]: parsed }));
    }
  } else if (kind === 'approval_resolved' && typeof native.approval_id === 'string') {
    const id = native.approval_id;
    setApprovals((prev) => { if (!prev[id]) return prev; const c = { ...prev }; delete c[id]; return c; });
  } else if (kind === 'question_requested' && native.question && typeof native.question === 'object') {
    const parsed = parseRawQuestion(native.question as Record<string, unknown>, evRunnerId, hubSid);
    if (parsed) {
      onWarnHaptic();
      setQuestions((prev) => ({ ...prev, [parsed.questionId]: parsed }));
    }
  } else if (kind === 'question_resolved' && typeof native.question_id === 'string') {
    const id = native.question_id;
    setQuestions((prev) => { if (!prev[id]) return prev; const c = { ...prev }; delete c[id]; return c; });
  } else if (kind === 'turn/completed' && hubSid) {
    setApprovals((prev) => {
      const next: Record<string, GlobalRemoteApproval> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (item.hubSessionId === hubSid && (!evRunnerId || item.runnerId === evRunnerId)) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
    setQuestions((prev) => {
      const next: Record<string, GlobalRemoteQuestion> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (item.hubSessionId === hubSid && (!evRunnerId || item.runnerId === evRunnerId)) changed = true;
        else next[id] = item;
      }
      return changed ? next : prev;
    });
  }
}

/* ==========================================================================
   Session Frame Routing, Binding Live Updates & Intervention Merging
   ========================================================================== */
export function isRemoteFrameForSession(
  frame: { runner_id?: string; runnerId?: string; payload?: Record<string, unknown> },
  target: { runnerId: string; hubSessionId: string },
): boolean {
  const payload = frame.payload ?? {};
  const native = payload.event && typeof payload.event === 'object' ? (payload.event as Record<string, unknown>) : null;
  const binding = native?.binding && typeof native.binding === 'object' ? (native.binding as Record<string, unknown>) : null;
  const receipt = payload.receipt && typeof payload.receipt === 'object' ? (payload.receipt as Record<string, unknown>) : null;
  const receiptResult =
    receipt?.result && typeof receipt.result === 'object' ? (receipt.result as Record<string, unknown>) : null;
  const receiptBinding =
    receiptResult?.binding && typeof receiptResult.binding === 'object'
      ? (receiptResult.binding as Record<string, unknown>)
      : null;

  const frameRunnerId =
    frame.runner_id ||
    frame.runnerId ||
    (typeof binding?.runner_id === 'string' ? binding.runner_id : '') ||
    (typeof payload.runner_id === 'string' ? payload.runner_id : '');
  if (frameRunnerId && frameRunnerId !== target.runnerId) {
    return false;
  }

  const frameHubSessionId =
    (typeof binding?.hub_session_id === 'string' && binding.hub_session_id) ||
    (typeof native?.hub_session_id === 'string' && native.hub_session_id) ||
    (typeof receipt?.hub_session_id === 'string' && receipt.hub_session_id) ||
    (typeof receiptBinding?.hub_session_id === 'string' && receiptBinding.hub_session_id) ||
    (typeof receiptResult?.hub_session_id === 'string' && receiptResult.hub_session_id) ||
    (typeof payload.hub_session_id === 'string' && payload.hub_session_id) ||
    '';
  if (frameHubSessionId && frameHubSessionId !== target.hubSessionId) {
    return false;
  }
  return true;
}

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

    if (idx < 0) {
      const wsLabel =
        (nextWs && runner?.workspaceLabels[nextWs]) ||
        nextWs.split(/[/\\]/).filter(Boolean).pop() ||
        '';
      const title = incomingTitle || (wsLabel ? `${wsLabel} · ${hubSid.slice(-6)}` : hubSid);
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
        ...(observedAtMs !== undefined && (nextCtrl || nextTurnId || (nextExec !== 'idle' && nextExec !== 'unknown'))
          ? { bindingStateAtMs: observedAtMs } : {}),
      });
      continue;
    }
    const cur = list[idx]!;
    const nextHostGen = rawHostGen || runner?.hostGeneration || cur.hostGeneration || '';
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
    const bindingStateAtMs = observedAtMs !== undefined && stateChanged && (nextExec !== 'unknown' || controlChanged)
      ? observedAtMs : cur.bindingStateAtMs;
    if (
      cur.executionState !== resolvedExec ||
      cur.controlConnected !== nextCtrl ||
      cur.workspacePath !== nextWorkspacePath ||
      cur.hostGeneration !== nextHostGen ||
      cur.agent !== nextAgent ||
      cur.title !== nextTitle ||
      cur.providerSessionId !== resolvedProviderSid ||
      cur.currentTurnId !== nextTurnId ||
      cur.bindingStateAtMs !== bindingStateAtMs ||
      cur.desktopActive
    ) {
      ensureMutable()[idx] = preserveFinishedCodexTurn(cur, {
        ...cur,
        title: nextTitle,
        hasExplicitTitle: Boolean(incomingTitle) || cur.hasExplicitTitle,
        executionState: resolvedExec,
        desktopActive: false,
        bindingStateAtMs,
        controlConnected: nextCtrl,
        workspacePath: nextWorkspacePath,
        hostGeneration: nextHostGen,
        agent: nextAgent,
        ...(resolvedProviderSid ? { providerSessionId: resolvedProviderSid } : {}),
        currentTurnId: nextTurnId,
      });
    }
  }
  return nextList ?? prev;
}

function isStaleIntervention(
  session: RemoteSessionInfo | undefined,
  turnId: string | undefined,
  hostGeneration: string | undefined,
): boolean {
  return Boolean(
    session && (
      (session.currentTurnId && turnId && session.currentTurnId !== turnId) ||
      (session.hostGeneration && hostGeneration && session.hostGeneration !== hostGeneration) ||
      isTerminalExecutionState(session.executionState) ||
      session.executionState === 'idle'
    ),
  );
}

export function mergeGlobalPendingApprovals(
  globalApprovals: Record<string, GlobalRemoteApproval>,
  activeTarget: { runnerId: string; hubSessionId: string } | null,
  activePendingApprovals: ReadonlyArray<RemotePendingApproval>,
  sessionTitleMap: ReadonlyMap<string, string>,
  commands: readonly RemoteCommandRecord[] = [],
  sessions: readonly RemoteSessionInfo[] = [],
): GlobalRemoteApproval[] {
  const merged = new Map<string, GlobalRemoteApproval>();
  for (const app of Object.values(globalApprovals)) {
    const session = sessions.find(item => item.runnerId === app.runnerId && item.hubSessionId === app.hubSessionId);
    if (isStaleIntervention(session, app.turnId, app.hostGeneration)) continue;
    merged.set(app.approvalId, {
      ...app,
      sessionTitle: sessionTitleMap.get(`${app.runnerId}::${app.hubSessionId}`),
    });
  }
  if (activeTarget) {
    for (const app of activePendingApprovals) {
      const live = merged.get(app.approvalId);
      if (live && live.runnerId === activeTarget.runnerId && live.hubSessionId === app.hubSessionId &&
          live.turnId === app.turnId && live.hostGeneration === app.hostGeneration) {
        merged.set(app.approvalId, { ...app, ...live });
      }
    }
    for (const { command, receipt } of commands) {
      const action = command.command;
      if (action.action !== 'resolve_approval' || command.hub_session_id !== activeTarget.hubSessionId) continue;
      const app = merged.get(action.approval_id);
      if (!app || app.runnerId !== activeTarget.runnerId || app.hubSessionId !== command.hub_session_id ||
        (command.host_generation && app.hostGeneration && command.host_generation !== app.hostGeneration)) continue;
      if (receipt?.status === 'accepted' && !(receipt.result && 'response_sent' in receipt.result && receipt.result.response_sent === false)) {
        merged.delete(app.approvalId);
      } else {
        app.decision = { approved: action.approved, status: receipt ? 'failed' : 'pending' };
      }
    }
  }
  return Array.from(merged.values());
}

export function mergeGlobalPendingQuestions(
  globalQuestions: Record<string, GlobalRemoteQuestion>,
  activeTarget: { runnerId: string; hubSessionId: string } | null,
  activePendingQuestions: ReadonlyArray<RemotePendingQuestion>,
  sessionTitleMap: ReadonlyMap<string, string>,
  commands: readonly RemoteCommandRecord[] = [],
  sessions: readonly RemoteSessionInfo[] = [],
): GlobalRemoteQuestion[] {
  const merged = new Map<string, GlobalRemoteQuestion>();
  for (const q of Object.values(globalQuestions)) {
    const session = sessions.find(item => item.runnerId === q.runnerId && item.hubSessionId === q.hubSessionId);
    if (isStaleIntervention(session, q.turnId, q.hostGeneration)) continue;
    merged.set(q.questionId, {
      ...q,
      sessionTitle: sessionTitleMap.get(`${q.runnerId}::${q.hubSessionId}`),
    });
  }
  if (activeTarget) {
    for (const q of activePendingQuestions) {
      if (q.hubSessionId !== activeTarget.hubSessionId) continue;
      const session = sessions.find(item => item.runnerId === activeTarget.runnerId && item.hubSessionId === q.hubSessionId);
      if (isStaleIntervention(session, q.turnId, q.hostGeneration)) continue;
      const live = merged.get(q.questionId);
      if (live) {
        if (live.runnerId === activeTarget.runnerId && live.hubSessionId === q.hubSessionId &&
            live.turnId === q.turnId && live.hostGeneration === q.hostGeneration) {
          merged.set(q.questionId, { ...q, ...live });
        }
        continue;
      }
      merged.set(q.questionId, {
        ...q,
        runnerId: activeTarget.runnerId,
        sessionTitle: sessionTitleMap.get(`${activeTarget.runnerId}::${q.hubSessionId}`),
      });
    }
    for (const { command, receipt } of commands) {
      const action = command.command;
      if (action.action !== 'answer_question' || command.hub_session_id !== activeTarget.hubSessionId) continue;
      const q = merged.get(action.question_id);
      if (!q || q.runnerId !== activeTarget.runnerId || q.hubSessionId !== command.hub_session_id ||
        (command.host_generation && q.hostGeneration && command.host_generation !== q.hostGeneration)) continue;
      if (receipt?.status === 'accepted' && !(receipt.result && 'response_sent' in receipt.result && receipt.result.response_sent === false)) {
        merged.delete(q.questionId);
      }
    }
  }
  return Array.from(merged.values());
}

export function countPendingInterventionsForSession(
  approvals: ReadonlyArray<GlobalRemoteApproval>,
  questions: ReadonlyArray<GlobalRemoteQuestion>,
  runnerId: string,
  hubSessionId: string,
): number {
  let count = 0;
  for (const a of approvals) {
    if (a.hubSessionId === hubSessionId && (!a.runnerId || a.runnerId === runnerId)) count += 1;
  }
  for (const q of questions) {
    if (q.hubSessionId === hubSessionId && (!q.runnerId || q.runnerId === runnerId)) count += 1;
  }
  return count;
}

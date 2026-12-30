/**
 * Osmat — Isolated AgentHub Remote Composer Dock (`AgentHubComposerDock.tsx`).
 * Keeps keystroke-frequency `promptDraft` and `useSharedDraft` state local so typing
 * never re-renders the `AgentHubMainStage` transcript timeline or message cards.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useRef, useState, type ComponentProps, type MutableRefObject } from 'react';
import { isCodexGoalCommand } from '../lib/agentSlashCommands';
import { useSlashCommands } from '../state/productCommandsApi';
import { usePromptSnippets } from '../state/promptSnippetsStore';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { remotePermissionToComposer } from '../lib/composerPermissions';
import {
  canSteerRemoteDraft,
  exceedsRemoteCommandBudget,
  formatQuotedPrompt,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
} from '../lib/composerSubmitPreflight';
import { runningSendIntent } from '../lib/sendIntent';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { OptimisticRemoteAttachment } from '../state/agentHubFsm';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { runRemoteEnqueueWithOutcome } from '../state/remoteQueueOutcome';
import {
  formatRemoteQueueError,
  isIndeterminateRemoteQueueError,
  type RemoteEnqueueOutcome,
} from '../state/useRemotePromptQueue';
import { hasDirectPromptCmdId } from '../lib/remoteInFlightJournal';
import { buildSessionDraftScopeKey, clearScopedSessionDraft, markSharedDraftDirty, readScopedSessionDraft, useSharedDraft, type DraftScopeIdentity } from '../state/useSharedDraft';
import type { QuotedSnippet } from '../types/product';
import { readSessionDraft, useDraftPersistence, writeSessionDraft } from '../utils/experienceContinuity';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import { AgentHubComposer, type AgentHubComposerSubmitPayload } from './AgentHubComposer';
import { ComposerQuotesTray } from './ComposerAuxiliaryBars';

const MAX_REMOTE_QUOTE_SCOPES = 24;
const remoteQuotesByScope = new Map<string, QuotedSnippet[]>();

interface ActiveDockHandle {
  flush: () => void;
  markMigrated: () => void;
  syncAcceptedSubmit: (originalDraft: string, submittedQuoteIds: ReadonlySet<string> | null) => void;
  restoreRejectedSubmit: (originalDraft: string) => void;
  appendQueuedDraft: (text: string, attachments?: AgentHubComposerSubmitPayload['attachments']) => boolean;
  addQuote: (label: string, text: string) => void;
}

const activeDockByScope = new Map<string, ActiveDockHandle>();
const inFlightSubmitScopes = new Set<string>();
const inFlightSubmittedDraftByScope = new Map<string, string>();

export function getActiveComposerDockHandoff(
  scopeKey: string,
): Pick<ComposerDraftHandoff, 'flush' | 'markMigrated'> | null {
  const handle = activeDockByScope.get(scopeKey);
  return handle ? { flush: handle.flush, markMigrated: handle.markMigrated } : null;
}

export function readRemoteSessionQuotes(scopeKey: string): QuotedSnippet[] {
  return remoteQuotesByScope.get(scopeKey) ?? [];
}

export function writeRemoteSessionQuotes(scopeKey: string, next: QuotedSnippet[]): void {
  if (next.length === 0) {
    remoteQuotesByScope.delete(scopeKey);
    return;
  }
  if (!remoteQuotesByScope.has(scopeKey) && remoteQuotesByScope.size >= MAX_REMOTE_QUOTE_SCOPES) {
    const oldestKey = remoteQuotesByScope.keys().next().value;
    if (oldestKey !== undefined) remoteQuotesByScope.delete(oldestKey);
  }
  remoteQuotesByScope.set(scopeKey, next);
}

export function migrateRemoteSessionQuotes(fromScopeKey: string, toScopeKey: string, overwriteIfPresent = false): boolean {
  if (!fromScopeKey || !toScopeKey || fromScopeKey === toScopeKey) return false;
  const source = remoteQuotesByScope.get(fromScopeKey);
  if (!source || source.length === 0) return false;
  const target = remoteQuotesByScope.get(toScopeKey);
  if (target && target.length > 0 && !overwriteIfPresent) return false;
  remoteQuotesByScope.delete(fromScopeKey);
  writeRemoteSessionQuotes(toScopeKey, source);
  return true;
}

registerPlatformTenantCacheResetHook(() => {
  remoteQuotesByScope.clear();
  inFlightSubmittedDraftByScope.clear();
});

/**
 * Enqueues a quote into a remote AgentHub session's `AgentHubComposerDock` quote tray.
 * Routes directly to the mounted dock when active, or persists into `remoteQuotesByScope`
 * so the dock hydrates it immediately on mount.
 */
export function addRemoteSessionQuote(
  scopeKey: string,
  label: string,
  text: string,
  isEn = false,
): boolean {
  const clean = text.trim();
  if (!scopeKey || !clean) return false;
  const activeDock = activeDockByScope.get(scopeKey);
  if (activeDock) {
    activeDock.addQuote(label, clean);
    return true;
  }
  const nextItem: QuotedSnippet = {
    id: `rqt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    label: label.trim() || (isEn ? 'Quote' : '引用片段'),
    text: clean,
  };
  writeRemoteSessionQuotes(scopeKey, [...readRemoteSessionQuotes(scopeKey), nextItem]);
  return true;
}

type ComposerProps = ComponentProps<typeof AgentHubComposer>;

export interface ComposerDraftHandoff {
  flush: () => void;
  markMigrated: () => void;
  clearIfMatches?: (
    submittedText: string,
    expectedScopeKey: string,
    submittedAttachments?: readonly OptimisticRemoteAttachment[],
  ) => void;
  addQuote?: (label: string, text: string) => void;
}

function isSameAttachment(a: OptimisticRemoteAttachment, b: OptimisticRemoteAttachment): boolean {
  return a === b || (a.name === b.name && a.media_type === b.media_type && a.encoding === b.encoding && a.data === b.data);
}

function removeMatchingAttachments(
  staged: OptimisticRemoteAttachment[],
  retried: readonly OptimisticRemoteAttachment[],
): OptimisticRemoteAttachment[] {
  const remaining = [...retried];
  const next = staged.filter((file) => {
    const idx = remaining.findIndex((target) => isSameAttachment(file, target));
    if (idx < 0) return true;
    remaining.splice(idx, 1);
    return false;
  });
  return next.length === staged.length ? staged : next;
}

export interface AgentHubComposerDockProps {
  queue: AgentHubGlobalStore['queue'];
  startingTurn: AgentHubGlobalStore['startingTurn'];
  controlPhase: AgentHubGlobalStore['controlPhase'];
  hasPendingOptimisticPrompt?: AgentHubGlobalStore['hasPendingOptimisticPrompt'];
  activePromptSuggestion?: AgentHubGlobalStore['activePromptSuggestion'];
  onDismissPromptSuggestion?: AgentHubGlobalStore['dismissPromptSuggestion'];
  isLastItemOptimisticSent?: boolean;
  pushToast?: AgentHubGlobalStore['pushToast'];
  sendSessionCommand: AgentHubGlobalStore['sendSessionCommand'];
  session: RemoteSessionInfo;
  sessionScopeKey: string;
  draftScope?: DraftScopeIdentity;
  draftHandoffRef?: MutableRefObject<ComposerDraftHandoff | null>;
  stageVisible?: boolean;
  runnerLabel: string;
  contextUsage?: ComposerProps['contextUsage'];
  modelOptions: ComposerProps['modelOptions'];
  codexGoal: boolean;
  canSendGoalNow: boolean;
  nativeCommands?: ComposerProps['nativeCommands'];
  onOpenLibrary?: ComposerProps['onOpenLibrary'];
  isMobile: boolean;
  isEn: boolean;
  isRemoteRunning: boolean;
  cmdBusy: boolean;
  controlPending: boolean;
  browserOnline: boolean;
  desktopOccupied?: boolean;
  canDeliverNow: boolean;
  canRetryQueueHeadNow?: boolean;
  retryBlockedReason?: string;
  canEnqueuePrompt?: boolean;
  writeBlockedReason?: string;
  canSteer: boolean;
  runningSend?: OsmatChatUiPrefs['runningSend'];
  suggestedReplies?: boolean;
  syncDrafts: boolean;
  folded?: boolean;
  onExpandFolded?: () => void;
  onDispatchPayload: (payload: AgentHubComposerSubmitPayload, steer?: boolean) => Promise<boolean | 'failed_optimistic'>;
}

export const AgentHubComposerDock = memo(function AgentHubComposerDock({
  queue,
  startingTurn,
  controlPhase,
  hasPendingOptimisticPrompt = false,
  activePromptSuggestion,
  onDismissPromptSuggestion,
  isLastItemOptimisticSent = false,
  pushToast,
  sendSessionCommand,
  session,
  sessionScopeKey,
  draftScope,
  draftHandoffRef,
  stageVisible,
  runnerLabel,
  contextUsage,
  modelOptions,
  codexGoal,
  canSendGoalNow,
  nativeCommands,
  onOpenLibrary,
  isMobile,
  isEn,
  isRemoteRunning,
  suggestedReplies = false,
  cmdBusy,
  controlPending,
  browserOnline,
  desktopOccupied = false,
  canDeliverNow,
  canRetryQueueHeadNow = canDeliverNow,
  retryBlockedReason = '',
  canEnqueuePrompt = !controlPending && !desktopOccupied,
  writeBlockedReason = '',
  canSteer,
  runningSend,
  syncDrafts,
  folded = false,
  onExpandFolded,
  onDispatchPayload,
}: AgentHubComposerDockProps) {
  const [promptDraft, setPromptDraft] = useState<string>(
    () => readScopedSessionDraft(session, draftScope) || inFlightSubmittedDraftByScope.get(sessionScopeKey) || '',
  );
  const customCommands = useSlashCommands(session.workspacePath);
  const promptSnippets = usePromptSnippets();
  const draftRef = useRef(promptDraft);
  draftRef.current = promptDraft;
  const inFlightSubmitted = inFlightSubmittedDraftByScope.get(sessionScopeKey);
  const persistedDraft = inFlightSubmitted !== undefined && promptDraft === inFlightSubmitted ? '' : promptDraft;
  const persistedDraftRef = useRef(persistedDraft);
  persistedDraftRef.current = persistedDraft;
  const [quoteState, setQuoteState] = useState<{ scopeKey: string; items: QuotedSnippet[] }>(() => ({
    scopeKey: sessionScopeKey,
    items: readRemoteSessionQuotes(sessionScopeKey),
  }));
  const quotes = quoteState.scopeKey === sessionScopeKey ? quoteState.items : readRemoteSessionQuotes(sessionScopeKey);
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const activeScopeKeyRef = useRef(sessionScopeKey);
  activeScopeKeyRef.current = sessionScopeKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const addQuote = useCallback((label: string, text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const scopeKey = activeScopeKeyRef.current;
    const nextItem: QuotedSnippet = {
      id: `rqt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      label: label.trim() || (isEn ? 'Quote' : '引用片段'),
      text: clean,
    };
    const next = [...readRemoteSessionQuotes(scopeKey), nextItem];
    writeRemoteSessionQuotes(scopeKey, next);
    quotesRef.current = next;
    setQuoteState({ scopeKey, items: next });
  }, [isEn]);

  const removeQuote = useCallback((id: string) => {
    const scopeKey = activeScopeKeyRef.current;
    const next = readRemoteSessionQuotes(scopeKey).filter((q) => q.id !== id);
    writeRemoteSessionQuotes(scopeKey, next);
    quotesRef.current = next;
    setQuoteState({ scopeKey, items: next });
  }, []);

  const queued = queue?.items ?? [];
  const [queueIndex, setQueueIndex] = useState(0);
  const headItem = queued[0];
  const headId = headItem?.id ?? null;
  const headState = headItem?.state ?? null;
  const prevHeadRef = useRef<{ id: string | null; state: string | null } | null>(null);
  useEffect(() => {
    const prevHead = prevHeadRef.current;
    const headEnteredFailed =
      headState === 'failed' &&
      (prevHead?.id !== headId || prevHead?.state !== 'failed');
    prevHeadRef.current = headId ? { id: headId, state: headState } : null;
    if (queued.length === 0 || queueIndex >= queued.length || headEnteredFailed) {
      setQueueIndex(0);
    }
  }, [headId, headState, queueIndex, queued.length]);
  const selectedIndex = Math.max(0, Math.min(queueIndex, queued.length - 1));
  const bufferedPayload = queued[selectedIndex];
  const queueHeadPaused = queued[0]?.state === 'failed';
  const bufferedText = bufferedPayload?.command.text ?? '';
  const bufferedGoal = canSendGoalNow && isCodexGoalCommand(bufferedText);
  const retryQueueIntent = runningSendIntent(runningSend) === 'queue';
  const bufferedAllowSteerNow = selectedIndex === 0 && canSteerRemoteDraft({
    canSteer,
    prompt: bufferedText,
    isGoal: bufferedGoal,
    queueIntent: retryQueueIntent,
  });
  const canRetryHeadDirectNow = selectedIndex === 0 && canRetryQueueHeadNow;
  const canRetryDirectNow = bufferedGoal || canRetryHeadDirectNow || bufferedAllowSteerNow;
  const retryBlockedByFifo = bufferedPayload?.state === 'failed' && !canRetryDirectNow && queued.length > 1;
  const retryWriteBlocked = bufferedPayload?.state === 'failed'
    && (desktopOccupied || controlPending || (!canRetryDirectNow && !canEnqueuePrompt));
  const headRetryBlockedReason = writeBlockedReason
    || retryBlockedReason
    || (!browserOnline
      ? (isEn
        ? 'Browser is offline. Reconnect before retrying.'
        : '当前浏览器已离线，请恢复网络后再重试')
      : !session.online
        ? (isEn
          ? 'Workstation is offline. Retry once reconnected.'
          : '工作站当前离线，请恢复连接后再重试')
        : isRemoteRunning
          ? (isEn
            ? 'Wait for the current turn to finish before retrying so queued order is preserved.'
            : '请等待当前轮次结束后再重试，以保持队列发送顺序')
          : (isEn
            ? 'Wait for the session to be ready before retrying so queued order is preserved.'
            : '请等待会话就绪后再重试，以保持队列发送顺序'));
  const fifoRetryBlockedReason = selectedIndex > 0
    ? (isEn
      ? 'Retry or clear earlier queued messages first so queued order is preserved.'
      : '请先处理前面的排队消息再重试，以保持队列发送顺序')
    : headRetryBlockedReason;
  const editingQueuedRef = useRef(false);
  const retryingQueuedRef = useRef(false);
  const starting = startingTurn || (!cmdBusy && session.executionState !== 'releasing_control' && isLastItemOptimisticSent);
  const turnTransition = controlPhase === 'interrupting' ? 'stopping' : starting ? 'starting' : undefined;

  const activeDraftScopeKey = buildSessionDraftScopeKey(session, draftScope);
  const isInputActiveRef = useRef<() => boolean>(() => false);
  const sharedDraft = useSharedDraft(
    session, syncDrafts, promptDraft, setPromptDraft, draftScope, () => isInputActiveRef.current(),
  );
  const clearSharedDraft = sharedDraft.clear;
  const flushSharedDraftClear = sharedDraft.flushClear;
  const draftPersistence = useDraftPersistence(sessionScopeKey, persistedDraft, persistedDraftRef);
  useEffect(() => {
    if (typeof window === 'undefined' || !syncDrafts) return;
    const onPageHide = () => {
      if (inFlightSubmittedDraftByScope.has(sessionScopeKey)) {
        flushSharedDraftClear();
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => { window.removeEventListener('pagehide', onPageHide); };
  }, [flushSharedDraftClear, sessionScopeKey, syncDrafts]);
  const flushDraftNow = useCallback(() => {
    writeSessionDraft(sessionScopeKey, persistedDraftRef.current);
  }, [sessionScopeKey]);
  const markDraftMigrated = useCallback(() => {
    draftPersistence.markMigrated();
    if (!readSessionDraft(sessionScopeKey)) {
      draftRef.current = '';
      persistedDraftRef.current = '';
    }
  }, [draftPersistence, sessionScopeKey]);
  const appendLocalDraft = useCallback((
    text: string,
    attachments?: AgentHubComposerSubmitPayload['attachments'],
  ): boolean => {
    if (activeScopeKeyRef.current !== sessionScopeKey) return false;
    if (text) {
      const nextDraft = draftRef.current ? `${draftRef.current}\n${text}` : text;
      draftRef.current = nextDraft;
      persistedDraftRef.current = nextDraft;
      setPromptDraft(nextDraft);
      writeSessionDraft(sessionScopeKey, nextDraft);
    }
    if (attachments?.length) {
      queue.setAttachments(files => [...files, ...attachments], {
        runnerId: session.runnerId,
        hubSessionId: session.hubSessionId,
      });
    }
    return true;
  }, [queue, session.hubSessionId, session.runnerId, sessionScopeKey]);
  useEffect(() => {
    const handle: ActiveDockHandle = {
      flush: flushDraftNow,
      markMigrated: markDraftMigrated,
      addQuote,
      syncAcceptedSubmit: (originalDraft, submittedQuoteIds) => {
        if (activeScopeKeyRef.current !== sessionScopeKey) return;
        if (submittedQuoteIds && submittedQuoteIds.size > 0) {
          const remaining = readRemoteSessionQuotes(sessionScopeKey).filter((q) => !submittedQuoteIds.has(q.id));
          quotesRef.current = remaining;
          setQuoteState({ scopeKey: sessionScopeKey, items: remaining });
        }
        if (draftRef.current === originalDraft) {
          draftRef.current = '';
          persistedDraftRef.current = '';
          setPromptDraft('');
          clearScopedSessionDraft({ runnerId: session.runnerId, hubSessionId: session.hubSessionId }, draftScope, originalDraft);
          if (readSessionDraft(sessionScopeKey) === originalDraft) writeSessionDraft(sessionScopeKey, '');
          clearSharedDraft();
        }
      },
      restoreRejectedSubmit: (originalDraft) => {
        if (activeScopeKeyRef.current !== sessionScopeKey || !originalDraft) return;
        if (draftRef.current === originalDraft) {
          persistedDraftRef.current = originalDraft;
          writeSessionDraft(sessionScopeKey, originalDraft);
        }
      },
      appendQueuedDraft: appendLocalDraft,
    };
    activeDockByScope.set(sessionScopeKey, handle);
    return () => {
      if (activeDockByScope.get(sessionScopeKey) === handle) {
        activeDockByScope.delete(sessionScopeKey);
      }
    };
  }, [addQuote, appendLocalDraft, clearSharedDraft, draftScope, flushDraftNow, markDraftMigrated, session.hubSessionId, session.runnerId, sessionScopeKey]);
  useEffect(() => {
    if (!draftHandoffRef) return;
    draftHandoffRef.current = {
      flush: flushDraftNow,
      markMigrated: markDraftMigrated,
      clearIfMatches: (
        submittedText: string,
        expectedScopeKey: string,
        submittedAttachments?: readonly OptimisticRemoteAttachment[],
      ) => {
        if (!expectedScopeKey || expectedScopeKey !== activeDraftScopeKey) return;
        const expected = submittedText.trim();
        if (expected && draftRef.current.trim() === expected) {
          draftRef.current = '';
          persistedDraftRef.current = '';
          setPromptDraft('');
          if (readSessionDraft(sessionScopeKey).trim() === expected) writeSessionDraft(sessionScopeKey, '');
          clearSharedDraft();
        }
        if (submittedAttachments?.length) {
          queue.setAttachments((files) => removeMatchingAttachments(files, submittedAttachments));
        }
      },
      addQuote,
    };
    return () => { draftHandoffRef.current = null; };
  }, [activeDraftScopeKey, addQuote, clearSharedDraft, draftHandoffRef, flushDraftNow, markDraftMigrated, queue, sessionScopeKey]);

  const handleComposerSubmit = useCallback(
    (payload: AgentHubComposerSubmitPayload, shouldQueue = true, wasSlashCommand = false): Promise<void> => {
      const original = draftRef.current;
      const capturedScopeKey = sessionScopeKey;
      if (inFlightSubmitScopes.has(capturedScopeKey)) return Promise.resolve();
      const currentQuotes = quotesRef.current;
      const rawIsGoal = (codexGoal || canSendGoalNow) && isCodexGoalCommand(payload.prompt);
      if (rawIsGoal && (currentQuotes.length > 0 || (payload.attachments?.length ?? 0) > 0)) {
        pushToast?.(
          payload.attachments?.length && currentQuotes.length > 0
            ? (isEn ? 'Send images and quotes in a separate message.' : '图片和引用请单独发送')
            : currentQuotes.length > 0
              ? (isEn ? 'Send quotes in a separate message.' : '引用请单独发送')
              : (isEn ? 'Send images in a separate message.' : '图片请单独发送'),
        );
        return Promise.resolve();
      }
      const mergedPrompt = currentQuotes.length > 0
        ? formatQuotedPrompt(payload.prompt, currentQuotes)
        : payload.prompt;
      if (currentQuotes.length > 0 && exceedsRemoteCommandBudget({
        mode: 'send_prompt',
        hubSessionId: session.hubSessionId,
        hostGeneration: session.hostGeneration ?? null,
        promptText: mergedPrompt,
        attachments: payload.attachments,
        model: payload.model,
        effort: payload.effort,
        permissionMode: payload.permissionMode,
      })) {
        pushToast?.(isEn ? REMOTE_PAYLOAD_TOO_LARGE_EN : REMOTE_PAYLOAD_TOO_LARGE_ZH);
        return Promise.resolve();
      }
      const nextPayload: AgentHubComposerSubmitPayload = mergedPrompt === payload.prompt
        ? payload
        : { ...payload, prompt: mergedPrompt };
      const goal = canSendGoalNow && isCodexGoalCommand(nextPayload.prompt);
      const allowSteerNow = canSteerRemoteDraft({
        canSteer,
        prompt: nextPayload.prompt,
        isGoal: goal,
        queueIntent: shouldQueue,
        wasSlashCommand,
      });
      if (desktopOccupied || (!goal && !canDeliverNow && !allowSteerNow && !canEnqueuePrompt)) {
        if (writeBlockedReason) pushToast?.(writeBlockedReason);
        return Promise.resolve();
      }
      const defer = !goal && !canDeliverNow && !allowSteerNow;
      inFlightSubmitScopes.add(capturedScopeKey);
      inFlightSubmittedDraftByScope.set(capturedScopeKey, original);
      persistedDraftRef.current = '';
      clearScopedSessionDraft(session, draftScope, original);
      if (readSessionDraft(capturedScopeKey) === original) writeSessionDraft(capturedScopeKey, '');
      const restoreDraftIfUnchanged = () => {
        if (!original) return;
        const dock = activeDockByScope.get(capturedScopeKey);
        if (dock) {
          dock.restoreRejectedSubmit(original);
        } else if (!readSessionDraft(capturedScopeKey)) {
          writeSessionDraft(capturedScopeKey, original);
        }
      };
      const finishSubmit = (
        accepted: boolean,
        enqueueOutcome: RemoteEnqueueOutcome | undefined,
        directOutcome: boolean | 'failed_optimistic',
      ) => {
        inFlightSubmitScopes.delete(capturedScopeKey);
        inFlightSubmittedDraftByScope.delete(capturedScopeKey);
        if (!accepted) {
          const deterministicNonDelivery = defer
            ? enqueueOutcome !== 'indeterminate'
            : directOutcome !== 'failed_optimistic' || !hasDirectPromptCmdId(session.runnerId, session.hubSessionId);
          if (deterministicNonDelivery) restoreDraftIfUnchanged();
          return;
        }
        if (defer) triggerTactileFeedback('confirm');
        const submittedIds = currentQuotes.length > 0 ? new Set(currentQuotes.map((q) => q.id)) : null;
        if (submittedIds) {
          const remaining = readRemoteSessionQuotes(capturedScopeKey).filter((q) => !submittedIds.has(q.id));
          writeRemoteSessionQuotes(capturedScopeKey, remaining);
        }
        const activeDock = activeDockByScope.get(capturedScopeKey);
        if (activeDock) {
          activeDock.syncAcceptedSubmit(original, submittedIds);
        } else {
          clearScopedSessionDraft(session, draftScope, original);
          if (readSessionDraft(capturedScopeKey) === original) writeSessionDraft(capturedScopeKey, '');
          sharedDraft.clear();
        }
        if (payload.attachments) queue.setAttachments(files => files.filter(file => !payload.attachments?.includes(file)));
      };
      const failSubmit = (err: unknown): never => {
        inFlightSubmitScopes.delete(capturedScopeKey);
        inFlightSubmittedDraftByScope.delete(capturedScopeKey);
        restoreDraftIfUnchanged();
        throw err;
      };
      try {
        if (defer) {
          return runRemoteEnqueueWithOutcome(
            session,
            () => queue.enqueue(nextPayload),
            ({ accepted, outcome }) => finishSubmit(accepted, outcome, false),
            failSubmit,
          );
        }
        return onDispatchPayload(nextPayload, !goal && allowSteerNow).then(
          (directOutcome) => finishSubmit(directOutcome === true, undefined, directOutcome),
          failSubmit,
        );
      } catch (err) {
        inFlightSubmitScopes.delete(capturedScopeKey);
        inFlightSubmittedDraftByScope.delete(capturedScopeKey);
        restoreDraftIfUnchanged();
        return Promise.reject(err);
      }
    },
    [canDeliverNow, canEnqueuePrompt, canSendGoalNow, canSteer, codexGoal, desktopOccupied, draftScope, isEn, onDispatchPayload, pushToast, queue, session, sessionScopeKey, sharedDraft, writeBlockedReason],
  );

  const handleInterrupt = useCallback(() => {
    if (controlPending || session.executionState === 'releasing_control' || turnTransition === 'stopping') return;
    if (!session.controlConnected && turnTransition !== 'starting') return;
    void sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
  }, [controlPending, sendSessionCommand, session.controlConnected, session.executionState, turnTransition]);
  const appendQueuedToDraft = useCallback((
    text: string,
    attachments?: AgentHubComposerSubmitPayload['attachments'],
    targetScopeKey = sessionScopeKey,
    targetSession: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'> = {
      runnerId: session.runnerId,
      hubSessionId: session.hubSessionId,
    },
    targetDraftScope: DraftScopeIdentity | undefined = draftScope,
  ) => {
    const activeDock = activeDockByScope.get(targetScopeKey);
    if (activeDock?.appendQueuedDraft(text, attachments)) return;
    if (mountedRef.current && activeScopeKeyRef.current === targetScopeKey && appendLocalDraft(text, attachments)) {
      return;
    }
    if (text) {
      const persisted = readSessionDraft(targetScopeKey);
      writeSessionDraft(targetScopeKey, persisted ? `${persisted}\n${text}` : text);
      markSharedDraftDirty(targetSession, targetDraftScope, syncDrafts);
    }
    if (attachments?.length) {
      queue.setAttachments(files => [...files, ...attachments], targetSession);
    }
  }, [appendLocalDraft, draftScope, queue, session.hubSessionId, session.runnerId, sessionScopeKey, syncDrafts]);
  const handleFlushQueuedNow = useCallback(() => {
    if (bufferedPayload && canSteer && session.currentTurnId) void queue.steer(bufferedPayload.id, session.currentTurnId);
  }, [bufferedPayload, canSteer, queue, session.currentTurnId]);
  const handleEditQueued = useCallback(async () => {
    if (!bufferedPayload || editingQueuedRef.current) return;
    const target = bufferedPayload;
    const capturedScopeKey = sessionScopeKey;
    const capturedTarget = { runnerId: session.runnerId, hubSessionId: session.hubSessionId };
    const capturedDraftScope = draftScope;
    editingQueuedRef.current = true;
    try {
      if (!await queue.remove(target.id)) return;
      appendQueuedToDraft(target.command.text, target.command.attachments, capturedScopeKey, capturedTarget, capturedDraftScope);
    } finally {
      editingQueuedRef.current = false;
    }
  }, [appendQueuedToDraft, bufferedPayload, draftScope, queue, session.hubSessionId, session.runnerId, sessionScopeKey]);
  const handleRetryQueued = useCallback(async () => {
    if (!bufferedPayload || bufferedPayload.state !== 'failed' || retryingQueuedRef.current) return;
    const target = bufferedPayload;
    if (isIndeterminateRemoteQueueError(target.error)) {
      pushToast?.(formatRemoteQueueError(target.error ?? 'indeterminate', isEn));
      return;
    }
    const payload: AgentHubComposerSubmitPayload = {
      prompt: target.command.text,
      attachments: target.command.attachments,
      ...(target.command.model ? { model: target.command.model } : {}),
      ...(target.command.effort ? { effort: target.command.effort } : {}),
      ...(target.command.permission_mode
        ? { permissionMode: remotePermissionToComposer(target.command.permission_mode) }
        : {}),
    };
    const goal = canSendGoalNow && isCodexGoalCommand(payload.prompt);
    const allowSteerNow = selectedIndex === 0 && canSteerRemoteDraft({
      canSteer,
      prompt: payload.prompt,
      isGoal: goal,
      queueIntent: runningSendIntent(runningSend) === 'queue',
    });
    const canDirectNow = goal || (selectedIndex === 0 && canRetryQueueHeadNow) || allowSteerNow;
    if (!canDirectNow && queued.length > 1) {
      pushToast?.(fifoRetryBlockedReason);
      return;
    }
    if (desktopOccupied || controlPending || (!canDirectNow && !canEnqueuePrompt)) {
      if (headRetryBlockedReason) pushToast?.(headRetryBlockedReason);
      return;
    }
    const capturedScopeKey = sessionScopeKey;
    const capturedTarget = { runnerId: session.runnerId, hubSessionId: session.hubSessionId };
    const capturedDraftScope = draftScope;
    retryingQueuedRef.current = true;
    try {
      const removed = await queue.remove(target.id);
      if (!removed) return;
      if (!mountedRef.current || activeScopeKeyRef.current !== capturedScopeKey) {
        appendQueuedToDraft(target.command.text, target.command.attachments, capturedScopeKey, capturedTarget, capturedDraftScope);
        return;
      }
      let outcome: boolean | 'failed_optimistic' = false;
      let enqueueOutcome: RemoteEnqueueOutcome | undefined;
      try {
        if (canDirectNow) {
          outcome = await onDispatchPayload(payload, !goal && allowSteerNow);
        } else {
          ({ accepted: outcome, outcome: enqueueOutcome } = await runRemoteEnqueueWithOutcome(
            capturedTarget,
            () => queue.enqueue(payload),
          ));
        }
      } catch {
        outcome = false;
      }
      if (outcome === 'failed_optimistic' || (!canDirectNow && enqueueOutcome === 'indeterminate')) return;
      const stillSameScope = mountedRef.current && activeScopeKeyRef.current === capturedScopeKey;
      if (outcome) {
        if (stillSameScope) triggerTactileFeedback('confirm');
        return;
      }
      appendQueuedToDraft(target.command.text, target.command.attachments, capturedScopeKey, capturedTarget, capturedDraftScope);
      if (stillSameScope) {
        pushToast?.(
          isEn
            ? 'Retry failed. Restored message to the composer draft.'
            : '重试发送失败，已将消息和附件恢复到输入框草稿',
        );
      }
    } finally {
      retryingQueuedRef.current = false;
    }
  }, [appendQueuedToDraft, bufferedPayload, canEnqueuePrompt, canRetryQueueHeadNow, canSendGoalNow, canSteer, controlPending, desktopOccupied, draftScope, fifoRetryBlockedReason, headRetryBlockedReason, isEn, onDispatchPayload, pushToast, queue, queued.length, runningSend, selectedIndex, session.hubSessionId, session.runnerId, sessionScopeKey]);
  const handleCancelQueued = useCallback(
    () => { if (bufferedPayload) void queue.remove(bufferedPayload.id); },
    [bufferedPayload, queue],
  );
  const handlePromptDraftChange = useCallback((next: string) => {
    setPromptDraft(next);
    const suppressed = inFlightSubmittedDraftByScope.get(sessionScopeKey);
    if (suppressed !== undefined && next !== suppressed) {
      persistedDraftRef.current = next;
      writeSessionDraft(sessionScopeKey, next);
    }
  }, [sessionScopeKey]);
  const handleToast = useCallback((msg: string) => pushToast?.(msg), [pushToast]);

  return (
    <>
      {sharedDraft.conflict && (
        <div className="ah-queued-banner" role="status">
          <span className="ah-queued-text">{isEn ? 'Other draft' : '另一端的草稿'} · {sharedDraft.conflict.text || (isEn ? 'Cleared' : '已清空')}</span>
          <div className="ah-queued-actions">
            <button type="button" className="remote-card-mini-copy" onClick={sharedDraft.keepLocal}>{isEn ? 'Keep mine' : '保留本机'}</button>
            <button type="button" className="remote-card-mini-copy" onClick={sharedDraft.useRemote}>{isEn ? 'Use other' : '使用另一端'}</button>
          </div>
        </div>
      )}
      {!sharedDraft.conflict && syncDrafts && sharedDraft.status === 'unsupported' && (
        <div className="ah-queued-banner" role="status" data-draft-capability="unsupported">
          <span className="ah-queued-text">
            {isEn
              ? 'Gateway does not support shared drafts · Local only'
              : '当前网关不支持草稿同步，草稿仅保存在本机'}
          </span>
        </div>
      )}
      <ComposerQuotesTray quotes={quotes} onRemove={removeQuote} />
      <AgentHubComposer
        session={session}
        stageVisible={stageVisible}
        runnerLabel={runnerLabel}
        contextUsage={contextUsage}
        modelOptions={modelOptions}
        codexGoal={codexGoal}
        canSendGoalNow={canSendGoalNow}
        nativeCommands={nativeCommands}
        customCommands={customCommands}
        promptSnippets={promptSnippets}
        onOpenLibrary={onOpenLibrary}
        isMobile={isMobile}
        isEn={isEn}
        isRemoteRunning={isRemoteRunning}
        turnTransition={turnTransition}
        cmdBusy={cmdBusy}
        controlPending={controlPending}
        browserOnline={browserOnline}
        desktopOccupied={desktopOccupied}
        canDeliverNow={canDeliverNow}
        canEnqueuePrompt={canEnqueuePrompt}
        writeBlockedReason={writeBlockedReason}
        canSteer={canSteer}
        runningSend={runningSend}
        queueLength={queued.length}
        queueItemId={bufferedPayload?.id}
        sendingQueued={queue.busy || bufferedPayload?.state === 'sending'}
        queueMutating={queue.busy}
        queuedState={bufferedPayload?.state}
        queuedError={bufferedPayload?.error}
        queueHeadPaused={queueHeadPaused}
        retryDisabledReason={(retryBlockedByFifo || retryWriteBlocked) ? fifoRetryBlockedReason : undefined}
        queueIndex={selectedIndex}
        onQueueIndexChange={setQueueIndex}
        promptDraft={promptDraft}
        suggestedReplies={suggestedReplies}
        draftScopeKey={sessionScopeKey}
        promptSuggestion={!hasPendingOptimisticPrompt ? activePromptSuggestion : undefined}
        onDismissPromptSuggestion={onDismissPromptSuggestion}
        queuedPrompt={bufferedPayload?.command.text ?? ''}
        queuedAttachmentCount={bufferedPayload?.command.attachments?.length ?? 0}
        attachments={queue.attachments}
        quotes={quotes}
        hasQuotes={quotes.length > 0}
        setAttachments={queue.setAttachments}
        onPromptDraftChange={handlePromptDraftChange}
        onSubmitPrompt={handleComposerSubmit}
        onInterrupt={handleInterrupt}
        onRetryQueued={handleRetryQueued}
        onFlushQueuedNow={handleFlushQueuedNow}
        onEditQueued={handleEditQueued}
        onCancelQueued={handleCancelQueued}
        onToast={handleToast}
        isInputActiveRef={isInputActiveRef}
        folded={folded}
        hasSharedDraftConflict={Boolean(sharedDraft.conflict)}
        onExpandFolded={onExpandFolded}
      />
    </>
  );
});

/**
 * Osmat — Isolated AgentHub Remote Composer Dock (`AgentHubComposerDock.tsx`).
 * Keeps keystroke-frequency `promptDraft` and `useSharedDraft` state local so typing
 * never re-renders the `AgentHubMainStage` transcript timeline or message cards.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useRef, useState, type ComponentProps, type MutableRefObject } from 'react';
import { isCodexGoalCommand } from '../lib/agentSlashCommands';
import { useSlashCommands } from '../state/productCommandsApi';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import {
  exceedsRemoteCommandBudget,
  formatQuotedPrompt,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
} from '../lib/composerSubmitPreflight';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { OptimisticRemoteAttachment } from '../state/agentHubFsm';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { formatRemoteQueueError, isIndeterminateRemoteQueueError } from '../state/useRemotePromptQueue';
import { buildSessionDraftScopeKey, clearScopedSessionDraft, markSharedDraftDirty, readScopedSessionDraft, useSharedDraft, type DraftScopeIdentity } from '../state/useSharedDraft';
import type { QuotedSnippet } from '../types/product';
import { readSessionDraft, useDraftPersistence, writeSessionDraft } from '../utils/experienceContinuity';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { AgentHubComposer, type AgentHubComposerSubmitPayload } from './AgentHubComposer';
import { ComposerQuotesTray } from './ComposerAuxiliaryBars';

const MAX_REMOTE_QUOTE_SCOPES = 24;
const remoteQuotesByScope = new Map<string, QuotedSnippet[]>();

interface ActiveDockHandle {
  syncAcceptedSubmit: (originalDraft: string, submittedQuoteIds: ReadonlySet<string> | null) => void;
}

const activeDockByScope = new Map<string, ActiveDockHandle>();
const inFlightSubmitScopes = new Set<string>();

function readRemoteSessionQuotes(scopeKey: string): QuotedSnippet[] {
  return remoteQuotesByScope.get(scopeKey) ?? [];
}

function writeRemoteSessionQuotes(scopeKey: string, next: QuotedSnippet[]): void {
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
  agentHub: AgentHubGlobalStore;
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
  isMobile: boolean;
  isEn: boolean;
  isRemoteRunning: boolean;
  cmdBusy: boolean;
  controlPending: boolean;
  browserOnline: boolean;
  desktopOccupied?: boolean;
  canDeliverNow: boolean;
  canRetryQueueHeadNow?: boolean;
  canEnqueuePrompt?: boolean;
  writeBlockedReason?: string;
  canSteer: boolean;
  runningSend?: OsmatChatUiPrefs['runningSend'];
  syncDrafts: boolean;
  onDispatchPayload: (payload: AgentHubComposerSubmitPayload, steer?: boolean) => Promise<boolean>;
}

export const AgentHubComposerDock = memo(function AgentHubComposerDock({
  agentHub,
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
  isMobile,
  isEn,
  isRemoteRunning,
  cmdBusy,
  controlPending,
  browserOnline,
  desktopOccupied = false,
  canDeliverNow,
  canRetryQueueHeadNow = canDeliverNow,
  canEnqueuePrompt = !controlPending && !desktopOccupied,
  writeBlockedReason = '',
  canSteer,
  runningSend,
  syncDrafts,
  onDispatchPayload,
}: AgentHubComposerDockProps) {
  const [promptDraft, setPromptDraft] = useState<string>(() => readScopedSessionDraft(session, draftScope));
  const customCommands = useSlashCommands(session.workspacePath);
  const draftRef = useRef(promptDraft);
  draftRef.current = promptDraft;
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

  const queued = agentHub.queue?.items ?? [];
  const [queueIndex, setQueueIndex] = useState(0);
  const selectedIndex = Math.max(0, Math.min(queueIndex, queued.length - 1));
  const bufferedPayload = queued[selectedIndex];
  const queueHeadPaused = queued[0]?.state === 'failed';
  const bufferedText = bufferedPayload?.command.text ?? '';
  const bufferedGoal = canSendGoalNow && isCodexGoalCommand(bufferedText);
  const bufferedAllowSteerNow = !bufferedGoal && canSteer && !bufferedText.startsWith('/');
  const canRetryHeadDirectNow = selectedIndex === 0 && canRetryQueueHeadNow;
  const canRetryDirectNow = bufferedGoal || canRetryHeadDirectNow || bufferedAllowSteerNow;
  const retryBlockedByFifo = bufferedPayload?.state === 'failed' && !canRetryDirectNow && queued.length > 1;
  const fifoRetryBlockedReason = selectedIndex > 0
    ? (isEn
      ? 'Retry or clear earlier queued messages first so queued order is preserved.'
      : '请先处理前面的排队消息再重试，以保持队列发送顺序')
    : (isEn
      ? 'Wait for the current turn to finish before retrying so queued order is preserved.'
      : '请等待当前轮次结束后再重试，以保持队列发送顺序');
  const editingQueuedRef = useRef(false);
  const retryingQueuedRef = useRef(false);
  const lastItem = agentHub.activeItems.at(-1);
  const starting = agentHub.startingTurn || (!cmdBusy && session.executionState !== 'releasing_control' &&
    lastItem?.optimisticStatus === 'sent' && (!lastItem.turnId || session.executionState === 'connecting'));
  const turnTransition = agentHub.controlPhase === 'interrupting' ? 'stopping' : starting ? 'starting' : undefined;

  const activeDraftScopeKey = buildSessionDraftScopeKey(session, draftScope);
  const isInputActiveRef = useRef<() => boolean>(() => false);
  const sharedDraft = useSharedDraft(
    session, syncDrafts, promptDraft, setPromptDraft, draftScope, () => isInputActiveRef.current(),
  );
  const clearSharedDraft = sharedDraft.clear;
  useDraftPersistence(sessionScopeKey, promptDraft, draftRef);
  useEffect(() => {
    const handle: ActiveDockHandle = {
      syncAcceptedSubmit: (originalDraft, submittedQuoteIds) => {
        if (activeScopeKeyRef.current !== sessionScopeKey) return;
        if (submittedQuoteIds && submittedQuoteIds.size > 0) {
          const remaining = readRemoteSessionQuotes(sessionScopeKey).filter((q) => !submittedQuoteIds.has(q.id));
          quotesRef.current = remaining;
          setQuoteState({ scopeKey: sessionScopeKey, items: remaining });
        }
        if (draftRef.current === originalDraft) {
          draftRef.current = '';
          setPromptDraft('');
          clearScopedSessionDraft({ runnerId: session.runnerId, hubSessionId: session.hubSessionId }, draftScope, originalDraft);
          if (readSessionDraft(sessionScopeKey) === originalDraft) writeSessionDraft(sessionScopeKey, '');
          clearSharedDraft();
        }
      },
    };
    activeDockByScope.set(sessionScopeKey, handle);
    return () => {
      if (activeDockByScope.get(sessionScopeKey) === handle) {
        activeDockByScope.delete(sessionScopeKey);
      }
    };
  }, [clearSharedDraft, draftScope, session.hubSessionId, session.runnerId, sessionScopeKey]);
  useEffect(() => {
    if (!draftHandoffRef) return;
    draftHandoffRef.current = {
      flush: () => writeSessionDraft(sessionScopeKey, draftRef.current),
      markMigrated: () => {
        if (!readSessionDraft(sessionScopeKey)) {
          draftRef.current = '';
        }
      },
      clearIfMatches: (
        submittedText: string,
        expectedScopeKey: string,
        submittedAttachments?: readonly OptimisticRemoteAttachment[],
      ) => {
        if (!expectedScopeKey || expectedScopeKey !== activeDraftScopeKey) return;
        const expected = submittedText.trim();
        if (expected && draftRef.current.trim() === expected) {
          draftRef.current = '';
          setPromptDraft('');
          if (readSessionDraft(sessionScopeKey).trim() === expected) writeSessionDraft(sessionScopeKey, '');
          clearSharedDraft();
        }
        if (submittedAttachments?.length) {
          agentHub.queue.setAttachments((files) => removeMatchingAttachments(files, submittedAttachments));
        }
      },
      addQuote,
    };
    return () => { draftHandoffRef.current = null; };
  }, [activeDraftScopeKey, addQuote, agentHub.queue, clearSharedDraft, draftHandoffRef, sessionScopeKey]);

  const handleComposerSubmit = useCallback(
    async (payload: AgentHubComposerSubmitPayload, queue = true) => {
      const original = draftRef.current;
      const capturedScopeKey = sessionScopeKey;
      if (inFlightSubmitScopes.has(capturedScopeKey)) return;
      const currentQuotes = quotesRef.current;
      const rawIsGoal = (codexGoal || canSendGoalNow) && isCodexGoalCommand(payload.prompt);
      if (rawIsGoal && (currentQuotes.length > 0 || (payload.attachments?.length ?? 0) > 0)) {
        agentHub.pushToast?.(
          payload.attachments?.length && currentQuotes.length > 0
            ? (isEn ? 'Send images and quotes in a separate message.' : '图片和引用请单独发送')
            : currentQuotes.length > 0
              ? (isEn ? 'Send quotes in a separate message.' : '引用请单独发送')
              : (isEn ? 'Send images in a separate message.' : '图片请单独发送'),
        );
        return;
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
        agentHub.pushToast?.(isEn ? REMOTE_PAYLOAD_TOO_LARGE_EN : REMOTE_PAYLOAD_TOO_LARGE_ZH);
        return;
      }
      const nextPayload: AgentHubComposerSubmitPayload = mergedPrompt === payload.prompt
        ? payload
        : { ...payload, prompt: mergedPrompt };
      const goal = canSendGoalNow && isCodexGoalCommand(nextPayload.prompt);
      const allowSteerNow = !goal && canSteer && !queue && !nextPayload.prompt.startsWith('/');
      if (desktopOccupied || (!goal && !canDeliverNow && !allowSteerNow && !canEnqueuePrompt)) {
        if (writeBlockedReason) agentHub.pushToast?.(writeBlockedReason);
        return;
      }
      const defer = !goal && !canDeliverNow && !allowSteerNow;
      inFlightSubmitScopes.add(capturedScopeKey);
      let accepted = false;
      try {
        accepted = defer ? await agentHub.queue.enqueue(nextPayload) : await onDispatchPayload(nextPayload, !goal && canSteer);
      } finally {
        inFlightSubmitScopes.delete(capturedScopeKey);
      }
      if (!accepted) return;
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
      if (payload.attachments) agentHub.queue.setAttachments(files => files.filter(file => !payload.attachments?.includes(file)));
    },
    [agentHub, canDeliverNow, canEnqueuePrompt, canSendGoalNow, canSteer, codexGoal, desktopOccupied, draftScope, isEn, onDispatchPayload, session, sessionScopeKey, sharedDraft, writeBlockedReason],
  );

  const handleInterrupt = useCallback(() => {
    if (controlPending || session.executionState === 'releasing_control' || turnTransition === 'stopping') return;
    if (!session.controlConnected && turnTransition !== 'starting') return;
    void agentHub.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
  }, [agentHub, controlPending, session.controlConnected, session.executionState, turnTransition]);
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
    const isSameActiveScope = mountedRef.current && activeScopeKeyRef.current === targetScopeKey;
    if (!isSameActiveScope) {
      if (text) {
        const persisted = readSessionDraft(targetScopeKey);
        writeSessionDraft(targetScopeKey, persisted ? `${persisted}\n${text}` : text);
        markSharedDraftDirty(targetSession, targetDraftScope, syncDrafts);
      }
      if (attachments?.length) {
        agentHub.queue.setAttachments(files => [...files, ...attachments], targetSession);
      }
      return;
    }
    if (text) {
      const nextDraft = draftRef.current ? `${draftRef.current}\n${text}` : text;
      draftRef.current = nextDraft;
      setPromptDraft(nextDraft);
      writeSessionDraft(targetScopeKey, nextDraft);
    }
    if (attachments?.length) {
      agentHub.queue.setAttachments(files => [...files, ...attachments]);
    }
  }, [agentHub.queue, draftScope, session.hubSessionId, session.runnerId, sessionScopeKey, syncDrafts]);
  const handleFlushQueuedNow = useCallback(() => {
    if (bufferedPayload && canSteer && session.currentTurnId) void agentHub.queue.steer(bufferedPayload.id, session.currentTurnId);
  }, [agentHub.queue, bufferedPayload, canSteer, session.currentTurnId]);
  const handleEditQueued = useCallback(async () => {
    if (!bufferedPayload || editingQueuedRef.current) return;
    const target = bufferedPayload;
    const capturedScopeKey = sessionScopeKey;
    const capturedTarget = { runnerId: session.runnerId, hubSessionId: session.hubSessionId };
    const capturedDraftScope = draftScope;
    editingQueuedRef.current = true;
    try {
      if (!await agentHub.queue.remove(target.id)) return;
      appendQueuedToDraft(target.command.text, target.command.attachments, capturedScopeKey, capturedTarget, capturedDraftScope);
    } finally {
      editingQueuedRef.current = false;
    }
  }, [agentHub.queue, appendQueuedToDraft, bufferedPayload, draftScope, session.hubSessionId, session.runnerId, sessionScopeKey]);
  const handleRetryQueued = useCallback(async () => {
    if (!bufferedPayload || bufferedPayload.state !== 'failed' || retryingQueuedRef.current) return;
    const target = bufferedPayload;
    if (isIndeterminateRemoteQueueError(target.error)) {
      agentHub.pushToast?.(formatRemoteQueueError(target.error ?? 'indeterminate', isEn));
      return;
    }
    const payload: AgentHubComposerSubmitPayload = {
      prompt: target.command.text,
      attachments: target.command.attachments,
      ...(target.command.model ? { model: target.command.model } : {}),
      ...(target.command.effort ? { effort: target.command.effort } : {}),
      ...(target.command.permission_mode
        ? {
            permissionMode:
              target.command.permission_mode === 'bypassPermissions'
                ? 'bypassPermissions'
                : target.command.permission_mode === 'default'
                  ? 'strict'
                  : 'auto',
          }
        : {}),
    };
    const goal = canSendGoalNow && isCodexGoalCommand(payload.prompt);
    const allowSteerNow = !goal && canSteer && !payload.prompt.startsWith('/');
    const canDirectNow = goal || (selectedIndex === 0 && canRetryQueueHeadNow) || allowSteerNow;
    if (!canDirectNow && queued.length > 1) {
      agentHub.pushToast?.(fifoRetryBlockedReason);
      return;
    }
    if (desktopOccupied || controlPending || (!canDirectNow && !canEnqueuePrompt)) {
      if (writeBlockedReason) agentHub.pushToast?.(writeBlockedReason);
      return;
    }
    const capturedScopeKey = sessionScopeKey;
    const capturedTarget = { runnerId: session.runnerId, hubSessionId: session.hubSessionId };
    const capturedDraftScope = draftScope;
    retryingQueuedRef.current = true;
    try {
      const removed = await agentHub.queue.remove(target.id);
      if (!removed) return;
      if (!mountedRef.current || activeScopeKeyRef.current !== capturedScopeKey) {
        appendQueuedToDraft(target.command.text, target.command.attachments, capturedScopeKey, capturedTarget, capturedDraftScope);
        return;
      }
      let accepted = false;
      try {
        accepted = canDirectNow
          ? await onDispatchPayload(payload, !goal && allowSteerNow)
          : await agentHub.queue.enqueue(payload);
      } catch {
        accepted = false;
      }
      const stillSameScope = mountedRef.current && activeScopeKeyRef.current === capturedScopeKey;
      if (accepted) {
        if (stillSameScope) triggerTactileFeedback('confirm');
        return;
      }
      appendQueuedToDraft(target.command.text, target.command.attachments, capturedScopeKey, capturedTarget, capturedDraftScope);
      if (stillSameScope) {
        agentHub.pushToast?.(
          isEn
            ? 'Retry failed. Restored message to the composer draft.'
            : '重试发送失败，已将消息和附件恢复到输入框草稿',
        );
      }
    } finally {
      retryingQueuedRef.current = false;
    }
  }, [agentHub, appendQueuedToDraft, bufferedPayload, canEnqueuePrompt, canRetryQueueHeadNow, canSendGoalNow, canSteer, controlPending, desktopOccupied, draftScope, fifoRetryBlockedReason, isEn, onDispatchPayload, queued.length, selectedIndex, session.hubSessionId, session.runnerId, sessionScopeKey, writeBlockedReason]);
  const handleCancelQueued = useCallback(
    () => { if (bufferedPayload) void agentHub.queue.remove(bufferedPayload.id); },
    [agentHub.queue, bufferedPayload],
  );
  const handleToast = useCallback((msg: string) => agentHub.pushToast?.(msg), [agentHub]);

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
        sendingQueued={agentHub.queue.busy || bufferedPayload?.state === 'sending'}
        queueMutating={agentHub.queue.busy}
        queuedState={bufferedPayload?.state}
        queuedError={bufferedPayload?.error}
        queueHeadPaused={queueHeadPaused}
        retryDisabledReason={retryBlockedByFifo ? fifoRetryBlockedReason : undefined}
        queueIndex={selectedIndex}
        onQueueIndexChange={setQueueIndex}
        promptDraft={promptDraft}
        queuedPrompt={bufferedPayload?.command.text ?? ''}
        queuedAttachmentCount={bufferedPayload?.command.attachments?.length ?? 0}
        attachments={agentHub.queue.attachments}
        hasQuotes={quotes.length > 0}
        setAttachments={agentHub.queue.setAttachments}
        onPromptDraftChange={setPromptDraft}
        onSubmitPrompt={handleComposerSubmit}
        onInterrupt={handleInterrupt}
        onRetryQueued={handleRetryQueued}
        onFlushQueuedNow={handleFlushQueuedNow}
        onEditQueued={handleEditQueued}
        onCancelQueued={handleCancelQueued}
        onToast={handleToast}
        isInputActiveRef={isInputActiveRef}
      />
    </>
  );
});

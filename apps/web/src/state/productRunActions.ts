/**
 * Osmat v2.6.8 — Product Run Lifecycle, Multi-Turn Streaming, Detached Re-Attach & Retry/Edit Actions (`productRunActions.ts`).
 * Author: Tanner
 */
import { useCallback, useRef, useState } from 'react';
import { hasTodoWriteEntries, resolveBranchTodos, resolveSessionAssistantInstruction, truncateSessionTreeEntries } from '@osmat/protocol';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { firstPromptTitle } from '../lib/codexTranscript';
import { formatQuotedPrompt, shouldClearSubmittedDraft } from '../lib/composerSubmitPreflight';
import { readPromptSuggestionText, type NativePromptSuggestion } from '../lib/promptSuggestion';
import { resolveModelPriceFromCatalog } from '../lib/usageCost';
import { expandSlashCommandPrompt } from '@osmat/harness/slash-commands';
import type {
  PersistentChatSession, ResolvedHarnessMode, SessionTreeEntry, WireDocumentAttachment, WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, PendingRuntimeApproval, QueuedFollowUpItem,
} from '../types/product';
import { resolveRunModelAndEffort } from './composerPreferences';
import { clearSessionRunUsage, getComposerText, setComposerTextValue, setStreamingDeltaSnapshot } from './ephemeralStores';
import {
  createQueuedFollowUpItem, getSessionActiveBranchEntries, knownSessionEntryCount,
  resolveAttachmentScopeKey, resolveSubmittedUserParentId, settleSessionQueue,
} from './productSessionTree';
import { reconcileReplyAnchor, settlePostRunSession } from './productRunReconciliation';
import { fetchRunSnapshot } from './productSessionPagination';
import {
  branchProductSession, createProductSession, fetchProductJson, getActiveConnectionInfo,
  resolveHubApiUrl, resolveProductApprovalDetailed, sortSessionsList,
} from './productApiClient';
import {
  abortActiveProductRun, attachActiveProductRunStream, fetchActiveProductRuns, steerActiveProductRun,
  streamProductRun, syncAndroidSessionOverlay, truncateProductSessionEntries, type ActiveRunDescriptor,
} from './productSseClient';
import {
  buildCompiledPromptScopeKey, createRunStreamEventProcessor, mapHarnessToPermissionPolicy,
  tagCompiledPromptPreview, toResolvedMode, type StreamEventProcessorContext,
} from './productRunStreamProcessor';
import {
  findNativeApprovalById, markNativeApprovalFailed, markNativeApprovalSubmitting, nativeApprovalKey,
  clearAbortedRunApprovals, removeNativeApprovalById, removeNativeApprovalByRun, removeNativeApprovalBySession,
  replaceRunPendingApproval, stampApprovalSnapshotFence, toPendingRuntimeApproval,
  type ApprovalSnapshotTracker,
} from './nativeApprovalStore';
import {
  reconcileDetachedRunDisconnect, resyncSessionSnapshotOnReplayGap,
} from './productRunDisconnectReconciler';
import { useProductRunBranchActions, type SendPromptOptions } from './productRunBranchActions';
import { captureGatewayScopeGuard } from './productGatewaySwitch';
import {
  buildExpectedSteerRunConfig, selectActiveCompareGroupRuns,
  type ProductRunActionsDeps, type ReattachActiveSessionRunOptions, type SteerActiveRunOptions,
} from './productRunActionTypes';

export { tagCompiledPromptPreview };
export type { ProductRunActionsDeps, ReattachActiveSessionRunOptions, SendPromptOptions, SteerActiveRunOptions };

export function useProductRunActions(deps: ProductRunActionsDeps) {
  const liveEntriesRef = useRef<SessionTreeEntry[]>([]);
  const {
    connectionMode, settings, hostCapabilities, models, selectedWorkspacePath, selectedAgentId, selectedAssistantId,
    strengthProfile, selectedModelId, harnessMode, permissionPolicy, webSearchMode, executionPlane, effortLevel,
    generationParams, setDraftGenerationParams,
    quotesByScopeRef, imagesByScopeRef, documentsByScopeRef, clearQuotes, clearImageAttachments, clearDocumentAttachments,
    pendingApproval, pendingApprovals, setPendingApprovals, setActivePageState,
    setSessions, markSessionHistoryComplete, setStreamingRun, setLastRunAborted, setLastRunOutcome, setQueuedBySession, setCheckpoints,
    setCompiledPrompt, setActiveSessionId, enqueuePrompt, removeQueuedPrompt, pushToast, onOpenModelSettings, refreshAgentHub,
    refreshBootstrap, activeSessionIdRef, promptCompileSeqRef, sessionsRef, streamingRunRef, activeCompareRunRef, reattachCompareGroup, queuedBySessionRef,
    runAbortRef, manualAbortedRef, startingRunRef, runEpochRef, gatewayScopeSeqRef, activeRunSettledRef,
    deletedSessionIdsRef, sendPromptRef, commandsRef, captureRunPage,
  } = deps;

  const clearSessionApproval = useCallback((sessionId: string) => {
    setPendingApprovals((prev) => removeNativeApprovalBySession(prev, sessionId));
  }, [setPendingApprovals]);

  const suggestedRepliesRef = useRef(Boolean(deps.suggestedReplies));
  suggestedRepliesRef.current = Boolean(deps.suggestedReplies);
  const [promptSuggestion, setPromptSuggestion] = useState<NativePromptSuggestion>();
  const clearPromptSuggestion = useCallback(() => {
    setPromptSuggestion((prev) => (prev ? { ...prev, dismissed: true } : undefined));
  }, []);
  const fetchPromptSuggestion = useCallback((sessionId: string, runId: string, epoch: number, base?: string) => {
    if (!suggestedRepliesRef.current) return;
    const path = `/v1/runs/${encodeURIComponent(runId)}/prompt-suggestion?sessionId=${encodeURIComponent(sessionId)}`;
    void fetchProductJson(base ? `${base}${path}` : resolveHubApiUrl(path), { cache: 'no-store' }, 6_500).then(({ ok, data }) => {
      if (!ok || !suggestedRepliesRef.current || runEpochRef.current !== epoch || deletedSessionIdsRef.current.has(sessionId)) return;
      const suggestion = data?.suggestion as { sourceEntryId?: unknown; text?: unknown } | null | undefined;
      const text = readPromptSuggestionText(suggestion?.text);
      if (text && typeof suggestion?.sourceEntryId === 'string') {
        setPromptSuggestion({ sessionId, sourceEntryId: suggestion.sourceEntryId, text });
      }
    });
  }, [deletedSessionIdsRef, runEpochRef]);

  const clearRunApproval = useCallback((runIds: readonly string[], sessionId?: string) => {
    setPendingApprovals((prev) => removeNativeApprovalByRun(prev, runIds, sessionId));
  }, [setPendingApprovals]);

  const upsertApproval = useCallback((approval: PendingRuntimeApproval) => {
    setPendingApprovals((prev) => replaceRunPendingApproval(prev, approval.runId, approval));
  }, [setPendingApprovals]);

  // Active-run queries overlap; a snapshot older than the last applied one, or than a local decision, is stale.
  const fallbackApprovalSnapshotRef = useRef<ApprovalSnapshotTracker>({ issued: 0, settled: new Map() });
  const approvalSnapshotRef = deps.approvalSnapshotRef ?? fallbackApprovalSnapshotRef;
  const fallbackSubmittingApprovalIdsRef = useRef<Set<string>>(new Set());
  const submittingApprovalIdsRef = deps.submittingApprovalIdsRef ?? fallbackSubmittingApprovalIdsRef;

  const createStreamEventProcessor = useCallback(
    (ctx: StreamEventProcessorContext) =>
      createRunStreamEventProcessor(
        {
          activeSessionIdRef, promptCompileSeqRef, liveEntriesRef, sessionsRef, streamingRunRef, runEpochRef, manualAbortedRef,
          deletedSessionIdsRef, setSessions, setStreamingRun, setLastRunAborted,
          setCheckpoints, setCompiledPrompt, setPendingApprovals, approvalSnapshotRef, pushToast, onOpenModelSettings,
          resolveModelPrice: (modelId) => resolveModelPriceFromCatalog(models, modelId),
          onSteerApplied: (sid, runId, ids) => {
            for (const item of queuedBySessionRef.current[sid] ?? []) {
              if (item.steerRunId === runId && ids.includes(item.id)) removeQueuedPrompt(item.id);
            }
          },
        },
        ctx,
      ),
    [activeSessionIdRef, approvalSnapshotRef, deletedSessionIdsRef, manualAbortedRef, models, onOpenModelSettings, promptCompileSeqRef, pushToast, queuedBySessionRef, removeQueuedPrompt, runEpochRef, sessionsRef, setCheckpoints, setCompiledPrompt, setLastRunAborted, setPendingApprovals, setSessions, setStreamingRun, streamingRunRef],
  );

  const promoting = useRef<Promise<boolean> | null>(null);
  const dequeueAndSendNext = useCallback(async (sid: string, paused: boolean, myEpoch: number, oversizedId?: string) => {
    if (promoting.current) await promoting.current;
    if (myEpoch !== runEpochRef.current || streamingRunRef.current || activeCompareRunRef?.current) return;
    const { queues, next } = settleSessionQueue(queuedBySessionRef.current, sid, paused, oversizedId);
    queuedBySessionRef.current = queues;
    setQueuedBySession(queues);
    if (next) void sendPromptRef.current(next.text, next.sessionId, { images: next.images, documents: next.documents, queuedId: next.id });
  }, [activeCompareRunRef, queuedBySessionRef, runEpochRef, sendPromptRef, setQueuedBySession, streamingRunRef]);

  const resolveRun = useCallback((session?: PersistentChatSession, overrideId?: string) => resolveRunModelAndEffort({
    models, sessionModelId: overrideId?.trim() || session?.modelId, sessionEffort: session?.effort,
    selectedModelId, effortLevel, fallbackModelId: settings.defaultModelId,
  }), [models, selectedModelId, effortLevel, settings.defaultModelId]);
  const resolveDocumentModel = useCallback((session: PersistentChatSession, overrideId?: string) => {
    const { modelId } = resolveRun(session, overrideId);
    return models.find((model) => model.id === modelId);
  }, [models, resolveRun]);

  const sendPrompt = useCallback(async (
    overrideText?: string,
    targetSessionId?: string,
    opts?: SendPromptOptions,
  ): Promise<boolean> => {
    const initialSid = targetSessionId ?? activeSessionIdRef.current;
    const attachScope = resolveAttachmentScopeKey(initialSid);
    const scopedQuotes = !targetSessionId ? (quotesByScopeRef.current[attachScope] ?? []) : [];
    const scopedImages = !targetSessionId ? (imagesByScopeRef.current[attachScope] ?? []) : [];
    const scopedDocs = !targetSessionId ? (documentsByScopeRef?.current[attachScope] ?? []) : [];
    const useImages: WireImageAttachment[] = opts?.images
      ? opts.images
      : scopedImages.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64, name: img.name }));
    const useDocs: WireDocumentAttachment[] = opts?.documents
      ? opts.documents
      : scopedDocs.map((d) => ({ mediaType: d.mediaType, dataBase64: d.dataBase64, name: d.name, ...(d.extractedText ? { extractedText: d.extractedText } : {}) }));
    const submittedDraft = overrideText === undefined ? getComposerText() : '';
    const trimmedInput = (overrideText ?? submittedDraft).trim();
    const rawBody = opts?.alreadyExpanded || opts?.queuedId
      ? trimmedInput : expandSlashCommandPrompt(trimmedInput, commandsRef?.current ?? []).text;
    if (!rawBody && scopedQuotes.length === 0 && useImages.length === 0 && useDocs.length === 0) return false;
    const defaultAttachPrompt = useDocs.length > 0 && useImages.length === 0 ? '请分析附带的文档。' : useImages.length > 0 ? '请分析附带的图片。' : '';
    const fullPrompt = formatQuotedPrompt(rawBody, scopedQuotes) || defaultAttachPrompt;
    if (!fullPrompt || startingRunRef.current) return false;

    if (initialSid && deletedSessionIdsRef.current.has(initialSid)) return false;
    if (streamingRunRef.current && !initialSid) {
      pushToast(getActiveStoreMessages().toastAnotherRunActive);
      return false;
    }
    let sid = initialSid;
    const acceptSubmittedInputs = () => {
      const active = activeSessionIdRef.current;
      const ownsDraft = active === sid || (!initialSid && !active);
      if (overrideText === undefined && ownsDraft && shouldClearSubmittedDraft(getComposerText(), submittedDraft)) {
        setComposerTextValue('');
      }
      if (!targetSessionId && scopedQuotes.length > 0) clearQuotes(initialSid, scopedQuotes.map((q) => q.id));
      if (!targetSessionId && scopedImages.length > 0) clearImageAttachments(initialSid, scopedImages.map((i) => i.id));
      if (!targetSessionId && scopedDocs.length > 0) clearDocumentAttachments?.(initialSid, scopedDocs.map((d) => d.id));
      opts?.onAccepted?.();
    };
    if (streamingRunRef.current) {
      acceptSubmittedInputs();
      enqueuePrompt(fullPrompt, initialSid, useImages, useDocs);
      pushToast(getActiveStoreMessages().toastReplyQueuedNext);
      return true;
    }

    const autoTitle = firstPromptTitle(rawBody || fullPrompt) || '新建对话';
    startingRunRef.current = true;
    let myEpoch = 0;
    let runId = '';
    let retryBranch: PersistentChatSession | undefined;
    const truncateBefore = connectionMode === 'android-standalone' ? undefined : opts?.truncateBeforeEntryId;
    let fallbackMode: ResolvedHarnessMode = 'pi-sovereign';
    let userEntry!: SessionTreeEntry;
    let preRunEntryIds = new Set<string>();
    let preRunActiveLeafId: string | null = null;
    let abortCtrl!: AbortController;
    let resolveRunSettled!: () => void;
    let runSettledPromise!: Promise<void>;

    const entryEpoch = runEpochRef.current;
    try {
      if (sid && connectionMode === 'android-standalone' && opts?.truncateBeforeEntryId) {
        const current = () => runEpochRef.current === entryEpoch && !deletedSessionIdsRef.current.has(initialSid);
        const branch = await branchProductSession(sid, { beforeEntryId: opts.truncateBeforeEntryId }, null, current);
        if (!current()) return false;
        if (!branch) {
          pushToast(getActiveStoreMessages().toastBranchCreateFailed);
          return false;
        }
        setSessions((prev) => sortSessionsList([branch, ...prev.filter((s) => s.sessionId !== branch.sessionId)]));
        if (activeSessionIdRef.current !== initialSid || streamingRunRef.current) return false;
        retryBranch = branch;
        sid = branch.sessionId;
        setActiveSessionId(sid);
      } else if (!sid) {
        const pickedPersona = settings.assistantPersonas?.find((persona) => persona.id === selectedAssistantId);
        const created = await createProductSession({
          title: autoTitle, workspacePath: selectedWorkspacePath || undefined,
          agentId: selectedAgentId || 'osmat', strengthProfile,
          ...(pickedPersona ? { assistantId: pickedPersona.id, assistantInstruction: pickedPersona.systemInstruction } : {}),
          modelId: selectedModelId, effort: effortLevel, ...(generationParams ? { generationParams } : {}),
          harnessMode, ...(permissionPolicy ? { permissionPolicy } : {}), executionPlane,
        });
        if (runEpochRef.current !== entryEpoch) return false;
        if (!created) {
          pushToast('新建对话失败，请检查服务连接');
          return false;
        }
        sid = created.sessionId;
        deletedSessionIdsRef.current.delete(sid);
        setDraftGenerationParams?.(undefined);
        setSessions((prev) => sortSessionsList([created, ...prev.filter((s) => s.sessionId !== sid)]));
        if (activeSessionIdRef.current === initialSid) setActiveSessionId(sid);
      }
      if (deletedSessionIdsRef.current.has(sid)) return false;
      if (!targetSessionId && activeSessionIdRef.current === sid) setActivePageState('chat');
      if (streamingRunRef.current) {
        acceptSubmittedInputs();
        enqueuePrompt(fullPrompt, sid, useImages.length > 0 ? useImages : undefined, useDocs.length > 0 ? useDocs : undefined);
        pushToast(getActiveStoreMessages().toastReplyQueuedNext);
        return true;
      }

      let truncatedSessionTodos: PersistentChatSession['todos'] | undefined;
      if (truncateBefore) {
        const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
        if (connectionMode !== 'server-hub') {
          const truncated = await truncateProductSessionEntries(base, connectionMode, sid, { beforeEntryId: truncateBefore });
          if (runEpochRef.current !== entryEpoch) return false;
          if (truncated) truncatedSessionTodos = truncated.todos;
        }
        setSessions((prev) =>
          prev.map((s) => {
            if (s.sessionId !== sid) return s;
            const pruned = truncateSessionTreeEntries(s.entries, { beforeEntryId: truncateBefore });
            if (!pruned) return s;
            const nextTodos =
              truncatedSessionTodos ??
              (hasTodoWriteEntries(s.entries)
                ? resolveBranchTodos(pruned.entries, pruned.activeLeafId, [])
                : s.todos);
            return {
              ...s,
              entries: pruned.entries,
              entryCount: knownSessionEntryCount(s) - (s.entries.length - pruned.entries.length),
              activeLeafId: pruned.activeLeafId,
              todos: nextTodos,
            };
          }),
        );
      }

      if (opts?.truncateBeforeEntryId || opts?.branchParentId !== undefined) {
        clearSessionRunUsage(sid);
      }
      myEpoch = ++runEpochRef.current;
      setPromptSuggestion(undefined);
      runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const nowIso = new Date().toISOString();
      const curSession = retryBranch ?? sessionsRef.current.find((s) => s.sessionId === sid);
      const baseEntries = curSession?.entries ?? [];
      preRunEntryIds = new Set(baseEntries.map((e) => e.id));
      preRunActiveLeafId = curSession?.activeLeafId ?? baseEntries.at(-1)?.id ?? null;
      const rawBranch = curSession ? getSessionActiveBranchEntries(baseEntries, curSession.activeLeafId) : [];
      const activeBranchEntries = (() => {
        if (!truncateBefore) return rawBranch;
        const bCut = rawBranch.findIndex((e) => e.id === truncateBefore);
        if (bCut >= 0) return rawBranch.slice(0, bCut);
        const pruned = truncateSessionTreeEntries(baseEntries, { beforeEntryId: truncateBefore });
        return pruned ? getSessionActiveBranchEntries(pruned.entries, pruned.activeLeafId) : rawBranch;
      })();
      fallbackMode = toResolvedMode(harnessMode, strengthProfile);
      userEntry = {
        id: `${runId}_user`,
        parentId: resolveSubmittedUserParentId(curSession, activeBranchEntries, opts),
        timestamp: nowIso,
        kind: 'user',
        harnessMode: fallbackMode,
        content: fullPrompt,
        ...(useImages.length > 0 ? { images: useImages } : {}),
        ...(useDocs.length > 0 ? { documents: useDocs } : {}),
      };
      setSessions((prev) =>
        sortSessionsList(
          prev.map((s) =>
            s.sessionId === sid
              ? {
                  ...s,
                  title: !s.title || s.title === 'New Session' || s.title === '新建对话' ? autoTitle : s.title,
                  activeLeafId: userEntry.id,
                  updatedAt: nowIso,
                  entries: [...s.entries, userEntry],
                }
              : s,
          ),
        ),
      );

      abortCtrl = new AbortController();
      runAbortRef.current = abortCtrl;
      manualAbortedRef.current = false;
      setLastRunAborted(false);
      setLastRunOutcome?.(undefined);
      runSettledPromise = new Promise<void>((r) => { resolveRunSettled = r; });
      activeRunSettledRef.current = runSettledPromise;
      const initialRunTodos = (() => {
        if (!truncateBefore) return curSession?.todos ?? [];
        if (truncatedSessionTodos) return truncatedSessionTodos;
        if (!curSession) return [];
        const pruned = truncateSessionTreeEntries(baseEntries, { beforeEntryId: truncateBefore });
        if (!pruned) return curSession.todos;
        return hasTodoWriteEntries(baseEntries)
          ? resolveBranchTodos(pruned.entries, pruned.activeLeafId, [])
          : curSession.todos;
      })();
      const initRun: ActiveStreamingRun = {
        runId, sessionId: sid, startedAtMs: Date.now(), thinkingText: '', assistantText: '',
        submittedEntryId: opts?.queuedId ? undefined : userEntry.id,
        submissionToken: opts?.queuedId ? undefined : runId,
        activeTools: [], todos: initialRunTodos,
      };
      streamingRunRef.current = initRun;
      setStreamingDeltaSnapshot({ runId, sessionId: sid, thinkingText: '', assistantText: '' });
      setStreamingRun(initRun);
    } catch (err) {
      if (runEpochRef.current !== entryEpoch) return false;
      pushToast(getActiveStoreMessages().toastCreateSessionFailed(err instanceof Error && err.message ? err.message : undefined));
      return false;
    } finally {
      startingRunRef.current = false;
    }

    const targetSession = retryBranch ?? sessionsRef.current.find((s) => s.sessionId === sid);
    const { modelId: runModelId, effort: runEffort } = resolveRun(targetSession, opts?.modelId);
    const runAgentId = targetSession?.agentId || selectedAgentId || 'osmat';
    const runWsPath = targetSession?.workspacePath || selectedWorkspacePath || undefined;
    const runProfile = targetSession?.strengthProfile ?? strengthProfile;
    const runHarness = targetSession?.harnessMode ?? harnessMode;
    const runPlane = targetSession?.executionPlane ?? executionPlane;
    const effectivePolicy = targetSession ? (targetSession.permissionPolicy ?? null) : permissionPolicy;
    const runPermissionPolicy = effectivePolicy === 'plan' ? 'plan' : mapHarnessToPermissionPolicy(runHarness);

    const promptScopeKey = buildCompiledPromptScopeKey({
      sessionId: sid,
      modelId: runModelId,
      strengthProfile: runProfile,
      harnessMode: runHarness,
      permissionPolicy: runPermissionPolicy,
      executionPlane: runPlane,
      workspacePath: runWsPath,
    });
    const processor = createStreamEventProcessor({
      sid, initialRunId: runId, myEpoch, initialModel: runModelId, initialMode: fallbackMode,
      initialEntries: [userEntry], promptScopeKey,
    });

    let sawTerminal = false;
    let oversizedId: string | undefined;
    let streamError: unknown = null;
    try {
      await streamProductRun({
        connectionMode, streamUrl: resolveHubApiUrl('/v1/runs/stream'), runId, sessionId: sid,
        prompt: fullPrompt, ...(useImages.length > 0 ? { images: useImages } : {}), ...(useDocs.length > 0 ? { documents: useDocs } : {}),
        modelId: runModelId, ...(opts?.persistModel !== undefined ? { persistModel: opts.persistModel } : {}),
        agentId: runAgentId, workspacePath: runWsPath, strengthProfile: runProfile, assistantId: targetSession?.assistantId,
        assistantInstruction: resolveSessionAssistantInstruction(targetSession, settings.assistantPersonas) || undefined,
        harnessMode: runHarness, permissionPolicy: runPermissionPolicy, webSearchMode, executionPlane: runPlane, effort: runEffort,
        generationParams: targetSession?.generationParams ?? generationParams,
        ...(truncateBefore ? { truncateBeforeEntryId: truncateBefore } : {}),
        ...(opts?.branchParentId !== undefined ? { branchParentId: opts.branchParentId } : {}),
        settings, hostCapabilities, models, signal: abortCtrl.signal,
        onResponseAccepted: () => {
          if (myEpoch === runEpochRef.current) acceptSubmittedInputs();
        },
        onReplayGap: async (info) => {
          await resyncSessionSnapshotOnReplayGap({
            connectionMode, captureRunPage,
            resolveBaseUrl: () => getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, ''),
            sessionId: sid, runIds: [processor.getState().effectiveRunId, runId],
            myEpoch, runEpochRef, deletedSessionIdsRef, signal: abortCtrl.signal, setSessions,
            pausePendingDelta: processor.pausePendingDelta, resyncFromSnapshot: processor.resyncFromSnapshot,
            finishedCheck: info.finished ? { preRunEntryIds, preRunActiveLeafId, userEntry, adoptedUserEntryId: processor.getState().adoptedUserEntryId } : undefined,
            approvalSnapshotRef, upsertApproval, clearRunApproval,
          });
          if (info.finished && myEpoch === runEpochRef.current && !abortCtrl.signal.aborted) sawTerminal = true;
        },
        onEvent: event => {
          if (myEpoch !== runEpochRef.current) return;
          if (!sawTerminal && event.type === 'run_done' && event.turnsExecuted > 0) {
            fetchPromptSuggestion(sid, event.runId || processor.getState().effectiveRunId, myEpoch);
          }
          if (event.type === 'run_done' || event.type === 'run_error') sawTerminal = true;
          if (event.type === 'run_error' && event.statusCode === 413) oversizedId = opts?.queuedId;
          if (opts?.queuedId && (event.type === 'run_start' || event.type === 'run_done')) {
            removeQueuedPrompt(opts.queuedId);
          }
          processor.handleEvent(event);
        },
      });
    } catch (err) {
      streamError = err;
    } finally {
      const { effectiveRunId, sawRunError: processorSawRunError, adoptedUserEntryId: preReconcileUserEntryId } = processor.getState();
      const { keepActiveState, abortedAfterProbe, canonicalSession, snapshotStatus, sawRunError: reconciledSawRunError } = await reconcileDetachedRunDisconnect({
        connectionMode, captureRunPage,
        resolveBaseUrl: () => getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, ''),
        sessionId: sid, runIds: [effectiveRunId, runId],
        myEpoch, runEpochRef, manualAbortedRef, deletedSessionIdsRef, signal: abortCtrl.signal,
        sawTerminal, sawRunError: processorSawRunError, streamError, processor, streamingRunRef, runAbortRef, setStreamingRun,
        setLastRunAborted, setLastRunOutcome, approvalSnapshotRef, upsertApproval, clearRunApproval, pushToast,
        snapshotCheck: { preRunEntryIds, preRunActiveLeafId, userEntry, adoptedUserEntryId: preReconcileUserEntryId },
      });
      if (opts?.queuedId && snapshotStatus === 'completed') removeQueuedPrompt(opts.queuedId);
      const { liveEntries, accTodos, mutatedStateTools, sawRunError, adoptedUserEntryId } = processor.getState();
      const effectiveSawRunError = reconciledSawRunError || sawRunError;
      try {
        if (myEpoch === runEpochRef.current && !keepActiveState && !deletedSessionIdsRef.current.has(sid)) {
          await settlePostRunSession({
            connectionMode, sessionId: sid, myEpoch, runEpochRef, deletedSessionIdsRef, captureRunPage,
            liveEntries, accTodos, autoTitle, mutatedStateTools, sawRunError: effectiveSawRunError, userEntry,
            adoptedUserEntryId, preRunEntryIds, runAgentId, prefetchedCanonical: canonicalSession,
            setSessions, markSessionHistoryComplete, refreshAgentHub, refreshBootstrap,
          });
        }
      } finally {
        resolveRunSettled();
        if (activeRunSettledRef.current === runSettledPromise) activeRunSettledRef.current = null;
      }
      if (myEpoch === runEpochRef.current) {
        const paused = keepActiveState || abortedAfterProbe || effectiveSawRunError || (!!opts?.queuedId && queuedBySessionRef.current[sid]?.[0]?.id === opts.queuedId);
        await dequeueAndSendNext(sid, paused, myEpoch, oversizedId);
      }
    }
    return true;
  }, [
    quotesByScopeRef, imagesByScopeRef, documentsByScopeRef, clearQuotes, clearImageAttachments, clearDocumentAttachments,
    resolveRun, dequeueAndSendNext, enqueuePrompt, pushToast, selectedWorkspacePath, selectedAgentId, selectedAssistantId, strengthProfile, webSearchMode,
    selectedModelId, harnessMode, permissionPolicy, executionPlane, effortLevel, generationParams, setDraftGenerationParams, connectionMode, settings, hostCapabilities, models,
    setActiveSessionId, setActivePageState, setSessions, markSessionHistoryComplete, setStreamingRun, setLastRunAborted, setLastRunOutcome,
    clearRunApproval, upsertApproval, refreshAgentHub, refreshBootstrap, createStreamEventProcessor,
    activeSessionIdRef, sessionsRef, streamingRunRef, runAbortRef, manualAbortedRef, startingRunRef, runEpochRef,
    fetchPromptSuggestion, activeRunSettledRef, deletedSessionIdsRef, approvalSnapshotRef, captureRunPage,
  ]);

  const reattachActiveSessionRun = useCallback(async (sessionId: string, opts?: ReattachActiveSessionRunOptions): Promise<boolean> => {
    const cleanId = sessionId.trim();
    if (!cleanId || (connectionMode !== 'server-hub' && connectionMode !== 'android-standalone')) return false;
    if (deletedSessionIdsRef.current.has(cleanId)) return false;
    if (streamingRunRef.current?.sessionId === cleanId || activeCompareRunRef?.current?.sessionId === cleanId) return false;
    const anotherRunBusy = Boolean(streamingRunRef.current || startingRunRef.current || activeCompareRunRef?.current);
    const entryEpoch = runEpochRef.current;
    const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
    const prefetchedRuns = opts?.prefetchedRuns;
    const skipApprovalReconcile = Boolean(prefetchedRuns && opts?.approvalsAlreadyReconciled);
    const snapshots = approvalSnapshotRef.current;
    const snapshotId = skipApprovalReconcile ? 0 : ++snapshots.issued;
    let activeRuns: readonly ActiveRunDescriptor[];
    if (prefetchedRuns) {
      activeRuns = prefetchedRuns;
    } else {
      try {
        activeRuns = await fetchActiveProductRuns(base, cleanId, true);
      } catch {
        return false;
      }
      if (runEpochRef.current !== entryEpoch || deletedSessionIdsRef.current.has(cleanId)) return false;
    }
    if (!skipApprovalReconcile) {
      if (snapshotId < (snapshots.settled.get(cleanId) ?? 0)) return false;
      snapshots.settled.set(cleanId, snapshotId);
    }
    const live = activeRuns.find((r) => r.sessionId === cleanId && !r.finished);
    if (!live) {
      if (!skipApprovalReconcile) clearSessionApproval(cleanId);
      if (promoting.current) await promoting.current;
      if (
        runEpochRef.current !== entryEpoch
        || deletedSessionIdsRef.current.has(cleanId)
        || streamingRunRef.current?.sessionId === cleanId
        || activeCompareRunRef?.current?.sessionId === cleanId
      ) return false;
      if (queuedBySessionRef.current[cleanId]?.some(item => item.steerRunId && !item.paused)) {
        const { queues } = settleSessionQueue(queuedBySessionRef.current, cleanId, true);
        queuedBySessionRef.current = queues;
        setQueuedBySession(queues);
      }
      return false;
    }
    if (!skipApprovalReconcile) {
      if (live.pendingApproval) {
        const nextApproval = toPendingRuntimeApproval(live.runId, cleanId, live.pendingApproval);
        const approvalKey = nativeApprovalKey(nextApproval);
        if (approvalKey && snapshotId >= (snapshots.settled.get(approvalKey) ?? 0)) {
          snapshots.settled.set(approvalKey, snapshotId);
          setPendingApprovals((prev) => replaceRunPendingApproval(prev, live.runId, nextApproval));
        }
      } else {
        clearRunApproval([live.runId], cleanId);
      }
    }
    if (anotherRunBusy || streamingRunRef.current || startingRunRef.current || activeCompareRunRef?.current) return false;
    if (activeSessionIdRef.current !== cleanId) return false;

    const myEpoch = ++runEpochRef.current;
    setPromptSuggestion(undefined);
    const compareRuns = reattachCompareGroup ? selectActiveCompareGroupRuns(activeRuns, cleanId) : [];
    if (compareRuns.length > 0) return reattachCompareGroup!({ sessionId: cleanId, baseUrl: base, runs: compareRuns, myEpoch });
    const abortCtrl = new AbortController();
    runAbortRef.current = abortCtrl;
    manualAbortedRef.current = false;
    setLastRunAborted(false);
    setLastRunOutcome?.(undefined);
    let resolveRunSettled!: () => void;
    const runSettledPromise = new Promise<void>((r) => { resolveRunSettled = r; });
    activeRunSettledRef.current = runSettledPromise;

    const curSession = sessionsRef.current.find((s) => s.sessionId === cleanId);
    const preReattachEntryIds = new Set((curSession?.entries ?? []).map((e) => e.id));
    const preReattachActiveLeafId = curSession?.activeLeafId ?? curSession?.entries.at(-1)?.id ?? null;
    const initRun: ActiveStreamingRun = {
      runId: live.runId,
      sessionId: cleanId,
      startedAtMs: Date.parse(live.startedAt) || Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: curSession?.todos ?? [],
    };
    streamingRunRef.current = initRun;
    setStreamingDeltaSnapshot({ runId: live.runId, sessionId: cleanId, thinkingText: '', assistantText: '' });
    setStreamingRun(initRun);

    const reattachModelId = curSession?.modelId || selectedModelId;
    const reattachProfile = curSession?.strengthProfile ?? strengthProfile;
    const reattachHarness = curSession?.harnessMode ?? harnessMode;
    const reattachPlane = curSession?.executionPlane ?? executionPlane;
    const reattachWsPath = curSession?.workspacePath || selectedWorkspacePath || undefined;
    const processor = createStreamEventProcessor({
      sid: cleanId,
      initialRunId: live.runId,
      myEpoch,
      initialModel: reattachModelId,
      initialMode: toResolvedMode(reattachHarness, reattachProfile),
      initialEntries: [],
      promptScopeKey: buildCompiledPromptScopeKey({
        sessionId: cleanId,
        modelId: reattachModelId,
        strengthProfile: reattachProfile,
        harnessMode: reattachHarness,
        permissionPolicy: permissionPolicy === 'plan' ? 'plan' : mapHarnessToPermissionPolicy(reattachHarness),
        executionPlane: reattachPlane,
        workspacePath: reattachWsPath,
      }),
    });
    let sawTerminal = false;
    let streamError: unknown = null;
    try {
      const eventsUrl = `${base}/v1/runs/${encodeURIComponent(live.runId)}/events?after=0`;
      const reachedTerminal = await attachActiveProductRunStream({
        eventsUrl,
        sessionId: cleanId,
        modelId: curSession?.modelId || selectedModelId,
        signal: abortCtrl.signal,
        onReplayGap: info => resyncSessionSnapshotOnReplayGap({
          connectionMode, baseUrl: base, sessionId: cleanId, runIds: [live.runId], captureRunPage,
          myEpoch, runEpochRef, deletedSessionIdsRef, signal: abortCtrl.signal, setSessions,
          pausePendingDelta: processor.pausePendingDelta, resyncFromSnapshot: processor.resyncFromSnapshot,
          finishedCheck: info.finished ? { preRunEntryIds: preReattachEntryIds, preRunActiveLeafId: preReattachActiveLeafId, adoptedUserEntryId: processor.getState().adoptedUserEntryId } : undefined,
          approvalSnapshotRef, upsertApproval, clearRunApproval,
        }),
        onEvent: (ev) => {
          if (!sawTerminal && ev.type === 'run_done' && ev.turnsExecuted > 0 && myEpoch === runEpochRef.current) {
            fetchPromptSuggestion(cleanId, live.runId, myEpoch, base);
          }
          if (ev.type === 'run_done' || ev.type === 'run_error') sawTerminal = true;
          processor.handleEvent(ev);
        },
      });
      if (reachedTerminal) sawTerminal = true;
    } catch (err) {
      streamError = err;
    } finally {
      const { sawRunError: processorSawRunError, adoptedUserEntryId } = processor.getState();
      const { keepActiveState, abortedAfterProbe, canonicalSession, sawRunError: reconciledSawRunError } = await reconcileDetachedRunDisconnect({
        connectionMode, baseUrl: base, sessionId: cleanId, runIds: [live.runId], captureRunPage,
        myEpoch, runEpochRef, manualAbortedRef, deletedSessionIdsRef, signal: abortCtrl.signal,
        sawTerminal, sawRunError: processorSawRunError, streamError, processor, streamingRunRef, runAbortRef, setStreamingRun,
        setLastRunAborted, setLastRunOutcome, approvalSnapshotRef, upsertApproval, clearRunApproval, pushToast,
        snapshotCheck: { preRunEntryIds: preReattachEntryIds, preRunActiveLeafId: preReattachActiveLeafId, adoptedUserEntryId },
      });
      try {
        if (myEpoch === runEpochRef.current && !keepActiveState && !deletedSessionIdsRef.current.has(cleanId)) {
          const canonical = canonicalSession !== undefined ? canonicalSession : await fetchRunSnapshot({
            sessionId: cleanId, myEpoch, runEpochRef, deletedSessionIdsRef, captureRunPage,
          });
          if (myEpoch === runEpochRef.current) {
            if (!deletedSessionIdsRef.current.has(cleanId) && canonical && canonical.entries.length > 0) {
              if (connectionMode === 'android-standalone') syncAndroidSessionOverlay(canonical);
              reconcileReplyAnchor(processor.getState().liveEntries, canonical);
              setSessions((prev) => sortSessionsList(
                prev.some((s) => s.sessionId === cleanId) ? prev.map((s) => (s.sessionId === cleanId ? canonical : s)) : [canonical, ...prev],
              ));
              if (!captureRunPage && !canonical.entries[0]?.parentId) {
                markSessionHistoryComplete?.(cleanId, canonical.entries.length);
              }
            }
            if (processor.getState().mutatedStateTools) void refreshBootstrap();
          }
        }
      } finally {
        resolveRunSettled();
        if (activeRunSettledRef.current === runSettledPromise) activeRunSettledRef.current = null;
      }
      if (myEpoch === runEpochRef.current) {
        const effectiveSawRunError = reconciledSawRunError || processor.getState().sawRunError;
        await dequeueAndSendNext(cleanId, keepActiveState || abortedAfterProbe || effectiveSawRunError, myEpoch);
      }
    }
    return true;
  }, [
    activeCompareRunRef, activeSessionIdRef, approvalSnapshotRef, clearRunApproval, clearSessionApproval, connectionMode, createStreamEventProcessor, deletedSessionIdsRef, dequeueAndSendNext, executionPlane, harnessMode, pushToast,
    fetchPromptSuggestion, reattachCompareGroup, refreshBootstrap, runAbortRef, runEpochRef, selectedModelId, selectedWorkspacePath, sessionsRef, setLastRunAborted, setLastRunOutcome, setPendingApprovals, setSessions, markSessionHistoryComplete,
    queuedBySessionRef, setQueuedBySession, setStreamingRun, startingRunRef, streamingRunRef, strengthProfile, upsertApproval, activeRunSettledRef, manualAbortedRef, captureRunPage,
  ]);

  const steerActiveRun = useCallback(async (
    text: string,
    images?: WireImageAttachment[],
    optsOrQueuedId?: string | SteerActiveRunOptions,
  ): Promise<boolean> => {
    const opts = typeof optsOrQueuedId === 'string' ? { queuedId: optsOrQueuedId } : optsOrQueuedId;
    const queuedId = opts?.queuedId;
    const cur = streamingRunRef.current;
    const queuedItem = queuedId && cur
      ? (queuedBySessionRef.current[cur.sessionId] ?? []).find((entry) => entry.id === queuedId)
      : undefined;
    const docs = opts?.documents ?? queuedItem?.documents;
    const clean = text.trim() || (docs?.length && !images?.length ? '请分析附带的文档。' : images?.length ? '请分析附带的图片。' : '');
    if (!clean || promoting.current) return false;
    if (!cur) {
      const targetSid = opts?.targetSessionId ?? activeSessionIdRef.current;
      if (queuedId || !targetSid) return false;
      return sendPromptRef.current(clean, targetSid, {
        alreadyExpanded: true,
        ...(images?.length ? { images } : {}), ...(docs?.length ? { documents: docs } : {}), onAccepted: opts?.onAccepted,
      });
    }
    const sid = cur.sessionId;
    if (opts?.targetSessionId && opts.targetSessionId !== sid) return false;
    const items = queuedBySessionRef.current[sid] ?? [];
    const item = queuedId ? queuedItem : createQueuedFollowUpItem(sid, clean, images, docs);
    if (!item || (item.steerRunId && !item.paused)) return false;
    // Register before POST: the stream receipt can arrive before the HTTP response.
    const pending = { ...item, paused: false, steerRunId: cur.runId };
    const updateQueue = (next: QueuedFollowUpItem[]) => {
      queuedBySessionRef.current = { ...queuedBySessionRef.current, [sid]: next };
      setQueuedBySession(queuedBySessionRef.current);
    };
    updateQueue(queuedId ? items.map(entry => entry === item ? pending : entry) : [...items, pending]);
    const epoch = runEpochRef.current;
    const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
    const expectedConfig = buildExpectedSteerRunConfig({
      models, targetSession: sessionsRef.current.find((s) => s.sessionId === sid),
      selectedModelId, effortLevel, fallbackModelId: settings.defaultModelId,
      strengthProfile, harnessMode, permissionPolicy,
    });
    let rejectedError: string | undefined;
    const work = (async (): Promise<boolean> => {
      const outcome = await steerActiveProductRun(base, connectionMode, cur.runId, clean, images, item.id, docs, {
        expectedConfig,
        onRejected: (errorCode) => { rejectedError = errorCode; },
      });
      if (epoch !== runEpochRef.current || deletedSessionIdsRef.current.has(sid)) return false;
      const matchesPending = (entry: QueuedFollowUpItem) => entry.id === pending.id && entry.steerRunId === cur.runId;
      const current = queuedBySessionRef.current[sid] ?? [];
      if (outcome === 'payload_too_large') {
        updateQueue(queuedId
          ? current.map(entry => matchesPending(entry) ? { ...item, paused: 'payload_too_large' } : entry)
          : current.filter(entry => !matchesPending(entry)));
        pushToast(getActiveStoreMessages().toastPayloadTooLarge);
        return false;
      }
      if (outcome !== false || !current.some(matchesPending)) {
        opts?.onAccepted?.();
        return true;
      }
      // An explicit rejection can fall back to the normal queue.
      updateQueue(current.map(entry => matchesPending(entry) ? item : entry));
      if (!queuedId) opts?.onAccepted?.();
      const messages = getActiveStoreMessages();
      pushToast(rejectedError === 'steer_config_mismatch' ? messages.toastSteerConfigChangedQueued : messages.toastSteerKeptInQueue);
      return !queuedId;
    })();
    promoting.current = work;
    try {
      return await work;
    } finally {
      if (promoting.current === work) promoting.current = null;
    }
  }, [
    activeSessionIdRef, connectionMode, deletedSessionIdsRef, effortLevel, harnessMode, models,
    permissionPolicy, pushToast, queuedBySessionRef, runEpochRef, selectedModelId, sendPromptRef,
    sessionsRef, setQueuedBySession, settings.defaultModelId, streamingRunRef, strengthProfile,
  ]);

  const abortRun = useCallback(async () => {
    const cur = streamingRunRef.current;
    const settling = activeRunSettledRef.current;
    manualAbortedRef.current = true;
    setLastRunAborted(true);
    setLastRunOutcome?.('aborted');
    clearAbortedRunApprovals(approvalSnapshotRef.current, setPendingApprovals, cur?.sessionId ?? activeSessionIdRef.current, cur?.runId);
    runAbortRef.current?.abort();
    if (cur) {
      const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
      const confirmed = await abortActiveProductRun(base, connectionMode, cur.runId);
      const m = getActiveStoreMessages();
      pushToast(confirmed ? m.toastGenerationStopped : m.toastGenerationStopUnconfirmed);
    }
    await settling;
  }, [activeRunSettledRef, activeSessionIdRef, approvalSnapshotRef, connectionMode, manualAbortedRef, pushToast, runAbortRef, setLastRunAborted, setLastRunOutcome, setPendingApprovals, streamingRunRef]);

  const resolvePendingApproval = useCallback(async (approved: boolean, allowInSession = false, targetApprovalId?: string) => {
    const cur = findNativeApprovalById(pendingApprovals, targetApprovalId, pendingApproval);
    if (!cur || cur.submitting) return;
    const key = nativeApprovalKey(cur);
    if (!key || submittingApprovalIdsRef.current.has(key)) return;
    const gatewayScope = captureGatewayScopeGuard(gatewayScopeSeqRef);
    submittingApprovalIdsRef.current.add(key);
    const submitting = !approved ? 'decline' : allowInSession ? 'session' : 'allow';
    setPendingApprovals((prev) => markNativeApprovalSubmitting(prev, key, submitting));
    try {
      const res = await resolveProductApprovalDetailed(
        cur.approvalId ?? cur.id,
        approved,
        allowInSession,
        { sessionId: cur.sessionId, runId: cur.runId },
      ).catch(() => ({ ok: false, status: 0 }));
      if (!gatewayScope.isCurrent()) return;
      const sessionDeleted = Boolean(cur.sessionId && deletedSessionIdsRef.current.has(cur.sessionId));
      const clear = sessionDeleted || res.ok || res.status === 404 || res.status === 409;
      if (clear) stampApprovalSnapshotFence(approvalSnapshotRef.current, { keys: [key] });
      setPendingApprovals((prev) => (clear ? removeNativeApprovalById(prev, key) : markNativeApprovalFailed(prev, key)));
    } finally {
      if (gatewayScope.isCurrent()) submittingApprovalIdsRef.current.delete(key);
    }
  }, [approvalSnapshotRef, deletedSessionIdsRef, gatewayScopeSeqRef, pendingApproval, pendingApprovals, setPendingApprovals, submittingApprovalIdsRef]);

  const { regenerateFromEntry, editUserEntryAndRerun, retryLastTurn } = useProductRunBranchActions({
    connectionMode, activeSessionIdRef, sessionsRef, streamingRunRef, startingRunRef,
    sendPromptRef, pushToast, runEpochRef, resolveDocumentModel,
  });

  return {
    liveEntriesRef,
    promptSuggestion,
    clearPromptSuggestion,
    sendPrompt,
    reattachActiveSessionRun,
    steerActiveRun,
    abortRun,
    resolvePendingApproval,
    regenerateFromEntry,
    editUserEntryAndRerun,
    retryLastTurn,
  };
}

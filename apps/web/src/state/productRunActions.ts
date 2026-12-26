/**
 * Osmat v2.6.8 — Product Run Lifecycle, Multi-Turn Streaming, Detached Re-Attach & Retry/Edit Actions (`productRunActions.ts`).
 * Author: Tanner
 */
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { hasTodoWriteEntries, resolveBranchTodos, supportedReasoningEffort, truncateSessionTreeEntries } from '@osmat/protocol';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { firstPromptTitle } from '../lib/codexTranscript';
import { formatQuotedPrompt, shouldClearSubmittedDraft } from '../lib/composerSubmitPreflight';
import { expandSlashCommandPrompt } from '@osmat/harness';
import type {
  CompiledSystemPrompt, ExecutionPlane, FileCheckpointRecord, HarnessMode, ModelDescriptor,
  ModelStrengthProfile, PersistentChatSession, ProductHostCapabilities,
  ResolvedHarnessMode, SessionTreeEntry, WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, ComposerImageAttachment, ConnectionRuntimeMode, MainPageId,
  PendingRuntimeApproval, ProductEffortLevel, ProductSettingsState, QueuedFollowUpItem,
  QuotedSnippet,
} from '../types/product';
import { getComposerText, setComposerTextValue, setStreamingDeltaSnapshot } from './ephemeralStores';
import {
  getSessionActiveBranchEntries, knownSessionEntryCount, mergeSessionEntriesPreservingLive,
  resolveAttachmentScopeKey, resolveSubmittedUserParentId, settleSessionQueue,
} from './productSessionTree';
import {
  createProductSession, fetchProductSession, getActiveConnectionInfo, persistLocalSessionTurn,
  resolveHubApiUrl, resolveProductApprovalDetailed, sortSessionsList,
} from './productApiClient';
import {
  abortActiveProductRun, attachActiveProductRunStream, fetchActiveProductRuns,
  steerActiveProductRun, streamProductRun, syncAndroidSessionOverlay, truncateProductSessionEntries,
  type ActiveRunDescriptor,
} from './productSseClient';
import {
  buildCompiledPromptScopeKey, createRunStreamEventProcessor, mapHarnessToPermissionPolicy,
  tagCompiledPromptPreview, toResolvedMode,
  type StreamEventProcessorContext,
} from './productRunStreamProcessor';
import {
  findNativeApprovalById, markNativeApprovalFailed, markNativeApprovalSubmitting, nativeApprovalKey,
  removeNativeApprovalById, removeNativeApprovalByRun, removeNativeApprovalBySession,
  replaceRunPendingApproval, toPendingRuntimeApproval,
  type ApprovalSnapshotTracker, type NativeApprovalMap,
} from './nativeApprovalStore';
import {
  reconcileDetachedRunDisconnect, resyncSessionSnapshotOnReplayGap,
} from './productRunDisconnectReconciler';

export { tagCompiledPromptPreview };

export interface SendPromptOptions {
  queuedId?: string;
  images?: WireImageAttachment[];
  truncateBeforeEntryId?: string;
  branchParentId?: string | null;
  onAccepted?: () => void;
}

export interface SteerActiveRunOptions {
  queuedId?: string;
  targetSessionId?: string;
  onAccepted?: () => void;
}

export interface ProductRunActionsDeps {
  connectionMode: ConnectionRuntimeMode;
  settings: ProductSettingsState;
  hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[];
  selectedWorkspacePath: string;
  selectedAgentId: string;
  strengthProfile: ModelStrengthProfile;
  selectedModelId: string;
  harnessMode: HarnessMode;
  executionPlane: ExecutionPlane;
  effortLevel: ProductEffortLevel;
  quotesByScopeRef: MutableRefObject<Record<string, QuotedSnippet[]>>;
  imagesByScopeRef: MutableRefObject<Record<string, ComposerImageAttachment[]>>;
  clearQuotes: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  clearImageAttachments: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  pendingApproval: PendingRuntimeApproval | null;
  pendingApprovals: PendingRuntimeApproval[];
  setPendingApprovals: Dispatch<SetStateAction<NativeApprovalMap>>;
  approvalSnapshotRef?: MutableRefObject<ApprovalSnapshotTracker>;
  submittingApprovalIdsRef?: MutableRefObject<Set<string>>;
  setActivePageState: Dispatch<SetStateAction<MainPageId>>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  setLastRunAborted: Dispatch<SetStateAction<boolean>>;
  setQueuedBySession: Dispatch<SetStateAction<Record<string, QueuedFollowUpItem[]>>>;
  setCheckpoints: Dispatch<SetStateAction<FileCheckpointRecord[]>>;
  setCompiledPrompt: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  setActiveSessionId: (id: string) => void;
  enqueuePrompt: (text: string, targetSessionId?: string, images?: WireImageAttachment[]) => void;
  removeQueuedPrompt: (id: string) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  onOpenModelSettings?: () => void;
  refreshAgentHub: (force?: boolean) => Promise<void>;
  refreshBootstrap: () => Promise<void>;
  activeSessionIdRef: MutableRefObject<string>;
  promptCompileSeqRef?: MutableRefObject<number>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  queuedBySessionRef: MutableRefObject<Record<string, QueuedFollowUpItem[]>>;
  runAbortRef: MutableRefObject<AbortController | null>;
  manualAbortedRef: MutableRefObject<boolean>;
  startingRunRef: MutableRefObject<boolean>;
  runEpochRef: MutableRefObject<number>;
  activeRunSettledRef: MutableRefObject<Promise<void> | null>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  sendPromptRef: MutableRefObject<
    (overrideText?: string, targetSessionId?: string, opts?: SendPromptOptions) => Promise<boolean>
  >;
  commandsRef?: MutableRefObject<ReadonlyArray<{ id: string; body: string }>>;
}

function dispatchPromptAndWaitForAcceptance(
  sendPromptFn: ProductRunActionsDeps['sendPromptRef']['current'],
  text: string,
  sid: string,
  opts: Omit<SendPromptOptions, 'onAccepted'>,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      resolve(accepted);
    };
    try {
      Promise.resolve(
        sendPromptFn(text, sid, {
          ...opts,
          onAccepted: () => finish(true),
        }),
      ).then(
        (result) => finish(result === true),
        () => finish(false),
      );
    } catch {
      finish(false);
    }
  });
}

export function useProductRunActions(deps: ProductRunActionsDeps) {
  const liveEntriesRef = useRef<SessionTreeEntry[]>([]);
  const {
    connectionMode, settings, hostCapabilities, models, selectedWorkspacePath, selectedAgentId,
    strengthProfile, selectedModelId, harnessMode, executionPlane, effortLevel,
    quotesByScopeRef, imagesByScopeRef, clearQuotes, clearImageAttachments,
    pendingApproval, pendingApprovals, setPendingApprovals, setActivePageState,
    setSessions, setStreamingRun, setLastRunAborted, setQueuedBySession, setCheckpoints,
    setCompiledPrompt, setActiveSessionId, enqueuePrompt, removeQueuedPrompt, pushToast, onOpenModelSettings, refreshAgentHub,
    refreshBootstrap, activeSessionIdRef, promptCompileSeqRef, sessionsRef, streamingRunRef, queuedBySessionRef,
    runAbortRef, manualAbortedRef, startingRunRef, runEpochRef, activeRunSettledRef,
    deletedSessionIdsRef, sendPromptRef, commandsRef,
  } = deps;

  const clearSessionApproval = useCallback((sessionId: string) => {
    setPendingApprovals((prev) => removeNativeApprovalBySession(prev, sessionId));
  }, [setPendingApprovals]);

  const clearRunApproval = useCallback((runIds: readonly string[], sessionId?: string) => {
    setPendingApprovals((prev) => removeNativeApprovalByRun(prev, runIds, sessionId));
  }, [setPendingApprovals]);

  const upsertApproval = useCallback((approval: PendingRuntimeApproval) => {
    setPendingApprovals((prev) => replaceRunPendingApproval(prev, approval.runId, approval));
  }, [setPendingApprovals]);

  const createStreamEventProcessor = useCallback(
    (ctx: StreamEventProcessorContext) =>
      createRunStreamEventProcessor(
        {
          activeSessionIdRef, promptCompileSeqRef, liveEntriesRef, sessionsRef, streamingRunRef, runEpochRef, manualAbortedRef,
          deletedSessionIdsRef, setSessions, setStreamingRun, setLastRunAborted,
          setCheckpoints, setCompiledPrompt, setPendingApprovals, pushToast, onOpenModelSettings,
        },
        ctx,
      ),
    [activeSessionIdRef, deletedSessionIdsRef, manualAbortedRef, onOpenModelSettings, promptCompileSeqRef, pushToast, runEpochRef, sessionsRef, setCheckpoints, setCompiledPrompt, setLastRunAborted, setPendingApprovals, setSessions, setStreamingRun, streamingRunRef],
  );

  // Active-run queries overlap; a snapshot older than the last applied one, or than a local decision, is stale.
  const fallbackApprovalSnapshotRef = useRef<ApprovalSnapshotTracker>({ issued: 0, settled: new Map() });
  const approvalSnapshotRef = deps.approvalSnapshotRef ?? fallbackApprovalSnapshotRef;
  const fallbackSubmittingApprovalIdsRef = useRef<Set<string>>(new Set());
  const submittingApprovalIdsRef = deps.submittingApprovalIdsRef ?? fallbackSubmittingApprovalIdsRef;

  const promoting = useRef<Promise<boolean> | null>(null);
  const dequeueAndSendNext = useCallback(async (sid: string, paused: boolean, myEpoch: number) => {
    if (promoting.current) await promoting.current;
    if (myEpoch !== runEpochRef.current || streamingRunRef.current) return;
    const { queues, next } = settleSessionQueue(queuedBySessionRef.current, sid, paused);
    queuedBySessionRef.current = queues;
    setQueuedBySession(queues);
    if (next) void sendPromptRef.current(next.text, next.sessionId, { images: next.images, queuedId: next.id });
  }, [queuedBySessionRef, runEpochRef, sendPromptRef, streamingRunRef]);

  const sendPrompt = useCallback(async (
    overrideText?: string,
    targetSessionId?: string,
    opts?: SendPromptOptions,
  ): Promise<boolean> => {
    const initialSid = targetSessionId ?? activeSessionIdRef.current;
    const attachScope = resolveAttachmentScopeKey(initialSid);
    const scopedQuotes = !targetSessionId ? (quotesByScopeRef.current[attachScope] ?? []) : [];
    const scopedImages = !targetSessionId ? (imagesByScopeRef.current[attachScope] ?? []) : [];
    const useImages: WireImageAttachment[] = opts?.images
      ? opts.images
      : scopedImages.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64, name: img.name }));
    const submittedDraft = overrideText === undefined ? getComposerText() : '';
    const trimmedInput = (overrideText ?? submittedDraft).trim();
    const rawBody = trimmedInput ? expandSlashCommandPrompt(trimmedInput, commandsRef?.current ?? []).text : '';
    if (!rawBody && scopedQuotes.length === 0 && useImages.length === 0) return false;
    const fullPrompt = formatQuotedPrompt(rawBody, scopedQuotes) || (useImages.length > 0 ? '请分析附带的图片。' : '');
    if (!fullPrompt || startingRunRef.current) return false;

    if (initialSid && deletedSessionIdsRef.current.has(initialSid)) return false;
    if (streamingRunRef.current && !initialSid) {
      pushToast(getActiveStoreMessages().toastAnotherRunActive);
      return false;
    }
    const acceptSubmittedInputs = () => {
      if (overrideText === undefined && shouldClearSubmittedDraft(getComposerText(), submittedDraft)) {
        setComposerTextValue('');
      }
      if (!targetSessionId && scopedQuotes.length > 0) clearQuotes(initialSid, scopedQuotes.map((q) => q.id));
      if (!targetSessionId && scopedImages.length > 0) clearImageAttachments(initialSid, scopedImages.map((i) => i.id));
      opts?.onAccepted?.();
    };
    if (streamingRunRef.current) {
      acceptSubmittedInputs();
      enqueuePrompt(fullPrompt, initialSid, useImages);
      pushToast(getActiveStoreMessages().toastReplyQueuedNext);
      return true;
    }

    const autoTitle = firstPromptTitle(rawBody || fullPrompt) || '新建对话';
    startingRunRef.current = true;
    let sid = initialSid;
    let myEpoch = 0;
    let runId = '';
    let backendAlreadyTruncated = false;
    let fallbackMode: ResolvedHarnessMode = 'pi-sovereign';
    let userEntry!: SessionTreeEntry;
    let abortCtrl!: AbortController;
    let resolveRunSettled!: () => void;
    let runSettledPromise!: Promise<void>;

    const entryEpoch = runEpochRef.current;
    try {
      if (!sid) {
        const created = await createProductSession({
          title: autoTitle, workspacePath: selectedWorkspacePath || undefined,
          agentId: selectedAgentId || 'osmat', strengthProfile,
          modelId: selectedModelId, effort: effortLevel, harnessMode, executionPlane,
        });
        if (runEpochRef.current !== entryEpoch) return false;
        if (!created) {
          pushToast('新建对话失败，请检查服务连接');
          return false;
        }
        sid = created.sessionId;
        deletedSessionIdsRef.current.delete(sid);
        setSessions((prev) => sortSessionsList([created, ...prev.filter((s) => s.sessionId !== sid)]));
        setActiveSessionId(sid);
      }
      if (deletedSessionIdsRef.current.has(sid)) return false;
      acceptSubmittedInputs();
      if (!targetSessionId) setActivePageState('chat');
      if (streamingRunRef.current) {
        enqueuePrompt(fullPrompt, sid, useImages.length > 0 ? useImages : undefined);
        pushToast(getActiveStoreMessages().toastReplyQueuedNext);
        return true;
      }

      let truncatedSessionTodos: PersistentChatSession['todos'] | undefined;
      if (opts?.truncateBeforeEntryId) {
        const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
        if (connectionMode !== 'server-hub') {
          const truncated = await truncateProductSessionEntries(base, connectionMode, sid, { beforeEntryId: opts.truncateBeforeEntryId });
          if (runEpochRef.current !== entryEpoch) return false;
          backendAlreadyTruncated = connectionMode === 'android-standalone' && truncated !== null;
          if (truncated) truncatedSessionTodos = truncated.todos;
        }
        setSessions((prev) =>
          prev.map((s) => {
            if (s.sessionId !== sid) return s;
            const pruned = truncateSessionTreeEntries(s.entries, { beforeEntryId: opts.truncateBeforeEntryId });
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

      myEpoch = ++runEpochRef.current;
      runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const nowIso = new Date().toISOString();
      const curSession = sessionsRef.current.find((s) => s.sessionId === sid);
      const baseEntries = curSession?.entries ?? [];
      const rawBranch = curSession ? getSessionActiveBranchEntries(baseEntries, curSession.activeLeafId) : [];
      const activeBranchEntries = (() => {
        if (!opts?.truncateBeforeEntryId) return rawBranch;
        const bCut = rawBranch.findIndex((e) => e.id === opts.truncateBeforeEntryId);
        if (bCut >= 0) return rawBranch.slice(0, bCut);
        const pruned = truncateSessionTreeEntries(baseEntries, { beforeEntryId: opts.truncateBeforeEntryId });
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
      runSettledPromise = new Promise<void>((r) => { resolveRunSettled = r; });
      activeRunSettledRef.current = runSettledPromise;
      const initialRunTodos = (() => {
        if (!opts?.truncateBeforeEntryId) return curSession?.todos ?? [];
        if (truncatedSessionTodos) return truncatedSessionTodos;
        if (!curSession) return [];
        const pruned = truncateSessionTreeEntries(baseEntries, { beforeEntryId: opts.truncateBeforeEntryId });
        if (!pruned) return curSession.todos;
        return hasTodoWriteEntries(baseEntries)
          ? resolveBranchTodos(pruned.entries, pruned.activeLeafId, [])
          : curSession.todos;
      })();
      const initRun: ActiveStreamingRun = {
        runId, sessionId: sid, startedAtMs: Date.now(), thinkingText: '', assistantText: '',
        submittedEntryId: opts?.queuedId ? undefined : userEntry.id,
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

    const targetSession = sessionsRef.current.find((s) => s.sessionId === sid);
    const runModelId = targetSession?.modelId || selectedModelId;
    const runEffort = supportedReasoningEffort(targetSession?.effort ?? effortLevel, models.find(model => model.id === runModelId)?.supportedEfforts);
    const runAgentId = targetSession?.agentId || selectedAgentId || 'osmat';
    const runWsPath = targetSession?.workspacePath || selectedWorkspacePath || undefined;
    const runProfile = targetSession?.strengthProfile ?? strengthProfile;
    const runHarness = targetSession?.harnessMode ?? harnessMode;
    const runPlane = targetSession?.executionPlane ?? executionPlane;
    const permissionPolicy = mapHarnessToPermissionPolicy(runHarness);

    const promptScopeKey = buildCompiledPromptScopeKey({
      sessionId: sid,
      modelId: runModelId,
      strengthProfile: runProfile,
      harnessMode: runHarness,
      executionPlane: runPlane,
      workspacePath: runWsPath,
    });
    const processor = createStreamEventProcessor({
      sid, initialRunId: runId, myEpoch, initialModel: runModelId, initialMode: fallbackMode,
      initialEntries: [userEntry], promptScopeKey,
    });

    let sawTerminal = false;
    let streamError: unknown = null;
    try {
      await streamProductRun({
        connectionMode, streamUrl: resolveHubApiUrl('/v1/runs/stream'), runId, sessionId: sid,
        prompt: fullPrompt, ...(useImages.length > 0 ? { images: useImages } : {}),
        modelId: runModelId, agentId: runAgentId, workspacePath: runWsPath, strengthProfile: runProfile,
        harnessMode: runHarness, permissionPolicy, executionPlane: runPlane, effort: runEffort,
        ...(!backendAlreadyTruncated && opts?.truncateBeforeEntryId ? { truncateBeforeEntryId: opts.truncateBeforeEntryId } : {}),
        ...(opts?.branchParentId !== undefined ? { branchParentId: opts.branchParentId } : {}),
        settings, hostCapabilities, models, signal: abortCtrl.signal,
        onReplayGap: () => resyncSessionSnapshotOnReplayGap({
          connectionMode, sessionId: sid, myEpoch, runEpochRef, deletedSessionIdsRef,
          signal: abortCtrl.signal, setSessions, cancelPendingDelta: processor.cancelPendingDelta,
          reconcileSnapshot: processor.reconcileCanonicalSnapshot,
        }),
        onEvent: event => {
          if (myEpoch !== runEpochRef.current) return;
          if (event.type === 'run_done' || event.type === 'run_error') sawTerminal = true;
          if (opts?.queuedId && (event.type === 'run_start' || event.type === 'run_done')) {
            removeQueuedPrompt(opts.queuedId);
          }
          processor.handleEvent(event);
        },
      });
    } catch (err) {
      streamError = err;
    } finally {
      const { effectiveRunId } = processor.getState();
      const { keepActiveState, abortedAfterProbe } = await reconcileDetachedRunDisconnect({
        connectionMode,
        resolveBaseUrl: () => getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, ''),
        sessionId: sid, runIds: [effectiveRunId, runId],
        myEpoch, runEpochRef, manualAbortedRef, deletedSessionIdsRef, signal: abortCtrl.signal,
        sawTerminal, streamError, processor, streamingRunRef, runAbortRef, setStreamingRun,
        setLastRunAborted, approvalSnapshotRef, upsertApproval, clearRunApproval, pushToast,
      });
      const { liveEntries, accTodos, mutatedStateTools, sawRunError } = processor.getState();
      try {
        if (myEpoch === runEpochRef.current && !keepActiveState && !deletedSessionIdsRef.current.has(sid)) {
          if (connectionMode === 'server-hub') {
            const canonical = await fetchProductSession(sid);
            if (myEpoch === runEpochRef.current) {
              if (!deletedSessionIdsRef.current.has(sid) && canonical) {
                const keepLive = sawRunError && !canonical.entries.some((e) => e.id === userEntry.id);
                const nextSess = keepLive
                  ? { ...canonical, entries: mergeSessionEntriesPreservingLive(canonical.entries, liveEntries), activeLeafId: liveEntries.at(-1)?.id ?? userEntry.id }
                  : canonical;
                if (nextSess.entries.length > 0) {
                  setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sid ? nextSess : s))));
                }
              }
              if (runAgentId !== 'osmat') void refreshAgentHub(false);
              if (mutatedStateTools) void refreshBootstrap();
            }
          } else if (connectionMode === 'android-standalone') {
            persistLocalSessionTurn(sid, liveEntries, accTodos, autoTitle);
            const canonical = await fetchProductSession(sid);
            if (myEpoch === runEpochRef.current) {
              if (!deletedSessionIdsRef.current.has(sid) && canonical && canonical.entries.length > 0) {
                syncAndroidSessionOverlay(canonical);
                setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sid ? canonical : s))));
              }
              if (mutatedStateTools) void refreshBootstrap();
            }
          } else {
            const saved = persistLocalSessionTurn(sid, liveEntries, accTodos, autoTitle);
            if (myEpoch === runEpochRef.current && !deletedSessionIdsRef.current.has(sid) && saved) {
              setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sid ? saved : s))));
            }
          }
        }
      } finally {
        resolveRunSettled();
        if (activeRunSettledRef.current === runSettledPromise) activeRunSettledRef.current = null;
      }
      if (myEpoch === runEpochRef.current) {
        const paused = keepActiveState || abortedAfterProbe || sawRunError || !!opts?.queuedId && queuedBySessionRef.current[sid]?.[0]?.id === opts.queuedId;
        await dequeueAndSendNext(sid, paused, myEpoch);
      }
    }
    return true;
  }, [
    quotesByScopeRef, imagesByScopeRef, clearQuotes, clearImageAttachments, dequeueAndSendNext, enqueuePrompt, pushToast, selectedWorkspacePath,
    selectedAgentId, strengthProfile, selectedModelId, harnessMode, executionPlane, effortLevel,
    connectionMode, settings, hostCapabilities, models, setActiveSessionId, setActivePageState,
    setSessions, setStreamingRun, setLastRunAborted, clearRunApproval, upsertApproval,
    refreshAgentHub, refreshBootstrap, createStreamEventProcessor, activeSessionIdRef, sessionsRef,
    streamingRunRef, runAbortRef, manualAbortedRef, startingRunRef, runEpochRef,
    activeRunSettledRef, deletedSessionIdsRef, approvalSnapshotRef,
  ]);

  const reattachActiveSessionRun = useCallback(async (sessionId: string): Promise<boolean> => {
    const cleanId = sessionId.trim();
    if (!cleanId || (connectionMode !== 'server-hub' && connectionMode !== 'android-standalone')) return false;
    if (deletedSessionIdsRef.current.has(cleanId)) return false;
    if (streamingRunRef.current?.sessionId === cleanId) return false;
    const anotherRunBusy = Boolean(streamingRunRef.current || startingRunRef.current);
    const entryEpoch = runEpochRef.current;
    const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
    const snapshots = approvalSnapshotRef.current;
    const snapshotId = ++snapshots.issued;
    let activeRuns: ActiveRunDescriptor[];
    try {
      activeRuns = await fetchActiveProductRuns(base, cleanId, true);
    } catch {
      return false;
    }
    if (runEpochRef.current !== entryEpoch || deletedSessionIdsRef.current.has(cleanId)) return false;
    if (snapshotId < (snapshots.settled.get(cleanId) ?? 0)) return false;
    snapshots.settled.set(cleanId, snapshotId);
    const live = activeRuns.find((r) => r.sessionId === cleanId && !r.finished);
    if (!live) {
      clearSessionApproval(cleanId);
      return false;
    }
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
    if (anotherRunBusy || streamingRunRef.current || startingRunRef.current) return false;
    if (activeSessionIdRef.current !== cleanId) return false;

    const myEpoch = ++runEpochRef.current;
    const abortCtrl = new AbortController();
    runAbortRef.current = abortCtrl;
    manualAbortedRef.current = false;
    setLastRunAborted(false);
    let resolveRunSettled!: () => void;
    const runSettledPromise = new Promise<void>((r) => { resolveRunSettled = r; });
    activeRunSettledRef.current = runSettledPromise;

    const curSession = sessionsRef.current.find((s) => s.sessionId === cleanId);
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
        executionPlane: reattachPlane,
        workspacePath: reattachWsPath,
      }),
    });
    let sawTerminal = false;
    try {
      const eventsUrl = `${base}/v1/runs/${encodeURIComponent(live.runId)}/events?after=0`;
      const reachedTerminal = await attachActiveProductRunStream({
        eventsUrl,
        sessionId: cleanId,
        modelId: curSession?.modelId || selectedModelId,
        signal: abortCtrl.signal,
        onReplayGap: () => resyncSessionSnapshotOnReplayGap({
          connectionMode, sessionId: cleanId, myEpoch, runEpochRef, deletedSessionIdsRef,
          signal: abortCtrl.signal, setSessions, cancelPendingDelta: processor.cancelPendingDelta,
          reconcileSnapshot: processor.reconcileCanonicalSnapshot,
        }),
        onEvent: (ev) => {
          if (ev.type === 'run_done' || ev.type === 'run_error') sawTerminal = true;
          processor.handleEvent(ev);
        },
      });
      if (reachedTerminal) sawTerminal = true;
    } catch {
      // Non-terminal transport failure; reconcile against server active runs below.
    } finally {
      const { keepActiveState, abortedAfterProbe } = await reconcileDetachedRunDisconnect({
        connectionMode, baseUrl: base, sessionId: cleanId, runIds: [live.runId],
        myEpoch, runEpochRef, manualAbortedRef, deletedSessionIdsRef, signal: abortCtrl.signal,
        sawTerminal, processor, streamingRunRef, runAbortRef, setStreamingRun,
        approvalSnapshotRef, upsertApproval, clearRunApproval, pushToast,
      });
      try {
        if (myEpoch === runEpochRef.current && !keepActiveState && !deletedSessionIdsRef.current.has(cleanId)) {
          const canonical = await fetchProductSession(cleanId);
          if (myEpoch === runEpochRef.current) {
            if (!deletedSessionIdsRef.current.has(cleanId) && canonical && canonical.entries.length > 0) {
              if (connectionMode === 'android-standalone') syncAndroidSessionOverlay(canonical);
              setSessions((prev) => sortSessionsList(
                prev.some((s) => s.sessionId === cleanId) ? prev.map((s) => (s.sessionId === cleanId ? canonical : s)) : [canonical, ...prev],
              ));
            }
            if (processor.getState().mutatedStateTools) void refreshBootstrap();
          }
        }
      } finally {
        resolveRunSettled();
        if (activeRunSettledRef.current === runSettledPromise) activeRunSettledRef.current = null;
      }
      if (myEpoch === runEpochRef.current) {
        await dequeueAndSendNext(cleanId, keepActiveState || abortedAfterProbe || processor.getState().sawRunError, myEpoch);
      }
    }
    return true;
  }, [
    activeSessionIdRef, approvalSnapshotRef, clearRunApproval, clearSessionApproval, connectionMode, createStreamEventProcessor, deletedSessionIdsRef, dequeueAndSendNext, executionPlane, harnessMode, pushToast,
    refreshBootstrap, runAbortRef, runEpochRef, selectedModelId, selectedWorkspacePath, sessionsRef, setLastRunAborted, setPendingApprovals, setSessions,
    setStreamingRun, startingRunRef, streamingRunRef, strengthProfile, upsertApproval, activeRunSettledRef, manualAbortedRef,
  ]);

  const steerActiveRun = useCallback(async (
    text: string,
    images?: WireImageAttachment[],
    optsOrQueuedId?: string | SteerActiveRunOptions,
  ): Promise<boolean> => {
    const opts = typeof optsOrQueuedId === 'string' ? { queuedId: optsOrQueuedId } : optsOrQueuedId;
    const queuedId = opts?.queuedId;
    const clean = text.trim() || (images?.length ? '请分析附带的图片。' : '');
    if (!clean || promoting.current) return false;
    const cur = streamingRunRef.current;
    if (!cur) {
      const targetSid = opts?.targetSessionId ?? activeSessionIdRef.current;
      if (queuedId || !targetSid) return false;
      return sendPromptRef.current(clean, targetSid, {
        ...(images?.length ? { images } : {}),
        onAccepted: opts?.onAccepted,
      });
    }
    const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
    const work = (async (): Promise<boolean> => {
      const ok = await steerActiveProductRun(base, connectionMode, cur.runId, clean, images).catch(() => false);
      if (ok) {
        if (queuedId) removeQueuedPrompt(queuedId);
        opts?.onAccepted?.();
        return true;
      }
      if (!queuedId) {
        enqueuePrompt(clean, cur.sessionId, images);
        opts?.onAccepted?.();
      }
      pushToast(getActiveStoreMessages().toastSteerKeptInQueue);
      return !queuedId;
    })();
    promoting.current = work;
    try {
      return await work;
    } finally {
      if (promoting.current === work) promoting.current = null;
    }
  }, [activeSessionIdRef, connectionMode, enqueuePrompt, pushToast, removeQueuedPrompt, sendPromptRef, streamingRunRef]);

  const abortRun = useCallback(async () => {
    const cur = streamingRunRef.current;
    const settling = activeRunSettledRef.current;
    manualAbortedRef.current = true;
    setLastRunAborted(true);
    if (cur) clearRunApproval([cur.runId], cur.sessionId);
    else if (activeSessionIdRef.current) clearSessionApproval(activeSessionIdRef.current);
    runAbortRef.current?.abort();
    if (cur) {
      const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
      const confirmed = await abortActiveProductRun(base, connectionMode, cur.runId);
      const m = getActiveStoreMessages();
      pushToast(confirmed ? m.toastGenerationStopped : m.toastGenerationStopUnconfirmed);
    }
    await settling;
  }, [activeRunSettledRef, activeSessionIdRef, clearRunApproval, clearSessionApproval, connectionMode, manualAbortedRef, pushToast, runAbortRef, setLastRunAborted, streamingRunRef]);

  const resolvePendingApproval = useCallback(async (approved: boolean, allowInSession = false, targetApprovalId?: string) => {
    const cur = findNativeApprovalById(pendingApprovals, targetApprovalId, pendingApproval);
    if (!cur || cur.submitting) return;
    const key = nativeApprovalKey(cur);
    if (!key || submittingApprovalIdsRef.current.has(key)) return;
    const entryEpoch = runEpochRef.current;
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
      if (runEpochRef.current !== entryEpoch) return;
      const clear = res.ok || res.status === 404 || res.status === 409;
      if (clear) approvalSnapshotRef.current.settled.set(key, ++approvalSnapshotRef.current.issued);
      setPendingApprovals((prev) => (clear ? removeNativeApprovalById(prev, key) : markNativeApprovalFailed(prev, key)));
    } finally {
      if (runEpochRef.current === entryEpoch) submittingApprovalIdsRef.current.delete(key);
    }
  }, [approvalSnapshotRef, pendingApproval, pendingApprovals, runEpochRef, setPendingApprovals, submittingApprovalIdsRef]);

  const regenerateFromEntry = useCallback(async (assistantEntryId: string): Promise<boolean> => {
    const sid = activeSessionIdRef.current;
    if (!sid) return false;
    if (streamingRunRef.current || startingRunRef.current) {
      pushToast(getActiveStoreMessages().toastRunAlreadyActive);
      return false;
    }
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!sess) return false;
    const branch = getSessionActiveBranchEntries(sess.entries, sess.activeLeafId);
    const idx = branch.findIndex((e) => e.id === assistantEntryId);
    if (idx === -1) return false;
    let userEntry: SessionTreeEntry | null = null;
    for (let i = idx; i >= 0; i -= 1) {
      if (branch[i]?.kind === 'user') { userEntry = branch[i]!; break; }
    }
    if (!userEntry) return false;
    const branchOpts = connectionMode === 'server-hub'
      ? { branchParentId: userEntry.parentId ?? null }
      : { truncateBeforeEntryId: userEntry.id };
    return dispatchPromptAndWaitForAcceptance(sendPromptRef.current, userEntry.content ?? '', sid, {
      ...(userEntry.images && userEntry.images.length > 0 ? { images: userEntry.images } : {}),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, pushToast, sendPromptRef, sessionsRef, startingRunRef, streamingRunRef]);

  const editUserEntryAndRerun = useCallback(async (userEntryId: string, nextText: string): Promise<boolean> => {
    const clean = nextText.trim();
    const sid = activeSessionIdRef.current;
    if (!clean || !sid) return false;
    if (streamingRunRef.current || startingRunRef.current) {
      pushToast(getActiveStoreMessages().toastRunAlreadyActive);
      return false;
    }
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    const target = sess?.entries.find((e) => e.id === userEntryId && e.kind === 'user');
    if (!target) return false;
    const branchOpts = connectionMode === 'server-hub'
      ? { branchParentId: target.parentId ?? null }
      : { truncateBeforeEntryId: target.id };
    return dispatchPromptAndWaitForAcceptance(sendPromptRef.current, clean, sid, {
      ...(target.images && target.images.length > 0 ? { images: target.images } : {}),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, pushToast, sendPromptRef, sessionsRef, startingRunRef, streamingRunRef]);

  const retryLastTurn = useCallback(async (): Promise<boolean> => {
    const sid = activeSessionIdRef.current;
    if (!sid) return false;
    if (streamingRunRef.current || startingRunRef.current) {
      pushToast(getActiveStoreMessages().toastRunAlreadyActive);
      return false;
    }
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!sess) return false;
    const branch = getSessionActiveBranchEntries(sess.entries, sess.activeLeafId);
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const e = branch[i];
      if (e?.kind === 'user') {
        const branchOpts = connectionMode === 'server-hub'
          ? { branchParentId: e.parentId ?? null }
          : { truncateBeforeEntryId: e.id };
        return dispatchPromptAndWaitForAcceptance(sendPromptRef.current, e.content ?? '', sid, {
          ...(e.images && e.images.length > 0 ? { images: e.images } : {}),
          ...branchOpts,
        });
      }
    }
    return false;
  }, [activeSessionIdRef, connectionMode, pushToast, sendPromptRef, sessionsRef, startingRunRef, streamingRunRef]);

  return {
    liveEntriesRef,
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

/**
 * Session lifecycle CRUD, branch, and export actions for Osmat product store (`useProductSessionActions.ts`).
 * Extracted from `useProductStore.ts` to keep store modules cohesive and within the 800-line gate.
 * Author: Tanner
 */
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { firstPromptTitle } from '../lib/codexTranscript';
import type { SessionExportAction } from '../lib/sessionExport';
import type {
  ExecutionPlane, HarnessMode, ModelGenerationParams, ModelStrengthProfile, PermissionPolicy, PersistentChatSession,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, ComposerDocumentAttachment, ComposerImageAttachment, ConnectionRuntimeMode, MainPageId,
  ProductEffortLevel, QueuedFollowUpItem, QuotedSnippet,
} from '../types/product';
import {
  applyLocalSessionPatch, clearSessionQueueInRecord, migrateScopedItemsInRecord, WELCOME_ATTACHMENT_SCOPE, type LocalSessionPatch,
} from './productSessionTree';
import {
  createProductSession, deleteProductSession, exportProductSessionMarkdown,
  getActiveConnectionInfo, resolveHubApiUrl,
  sortSessionsList, updateProductSession,
} from './productApiClient';
import { runGuardedBranchFromEntry, runGuardedSessionFork, type ForkSessionOptions } from './productBranchSwitcher';
import { captureGatewayScopeGuard } from './productGatewaySwitch';
import { applyConfirmedSessionPatch, isServerTimestampNotOlder, type SessionPatchSequence } from './sessionPatchMerge';
import { abortActiveProductRun } from './productSseClient';
import type { SendPromptOptions } from './productRunActions';
import { clearSessionRunUsage, setStreamingDeltaSnapshot } from './ephemeralStores';

export interface UseProductSessionActionsParams {
  connectionMode: ConnectionRuntimeMode;
  selectedWorkspacePath: string;
  selectedAgentId: string;
  selectedAssistantId?: string;
  assistantPersonas?: ReadonlyArray<import('@osmat/protocol').AssistantPersona>;
  strengthProfile: ModelStrengthProfile;
  selectedModelId: string;
  effortLevel: ProductEffortLevel;
  generationParams?: ModelGenerationParams;
  harnessMode: HarnessMode;
  permissionPolicy?: PermissionPolicy | null;
  executionPlane: ExecutionPlane;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  activeSessionIdRef: MutableRefObject<string>;
  pendingRestoreSessionIdRef: MutableRefObject<string | null>;
  selectSessionSeqRef: MutableRefObject<number>;
  gatewayScopeSeqRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  quotesByScopeRef: MutableRefObject<Record<string, QuotedSnippet[]>>;
  imagesByScopeRef: MutableRefObject<Record<string, ComposerImageAttachment[]>>;
  documentsByScopeRef?: MutableRefObject<Record<string, ComposerDocumentAttachment[]>>;
  queuedBySessionRef: MutableRefObject<Record<string, QueuedFollowUpItem[]>>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  runAbortRef: MutableRefObject<AbortController | null>;
  manualAbortedRef: MutableRefObject<boolean>;
  runEpochRef: MutableRefObject<number>;
  activeRunSettledRef: MutableRefObject<Promise<void> | null>;
  sendPromptRef: MutableRefObject<
    (overrideText?: string, targetSessionId?: string, opts?: SendPromptOptions) => Promise<boolean>
  >;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setActiveSessionId: (id: string) => void;
  setPendingRestoreSessionId: (id: string | null) => void;
  setActivePageState: Dispatch<SetStateAction<MainPageId>>;
  setDrawerOpen: (open: boolean) => void;
  setQuotesByScope: Dispatch<SetStateAction<Record<string, QuotedSnippet[]>>>;
  setImagesByScope: Dispatch<SetStateAction<Record<string, ComposerImageAttachment[]>>>;
  setDocumentsByScope?: Dispatch<SetStateAction<Record<string, ComposerDocumentAttachment[]>>>;
  setDraftGenerationParams?: Dispatch<SetStateAction<ModelGenerationParams | undefined>>;
  setQueuedBySession: Dispatch<SetStateAction<Record<string, QueuedFollowUpItem[]>>>;
  clearSessionApproval: (sessionId: string) => void;
  setLastRunAborted: Dispatch<SetStateAction<boolean>>;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  clearQuotes: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  clearImageAttachments: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  clearDocumentAttachments?: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
}

interface GroupAssignFlight {
  count: number;
  confirmedGroupId: string | null;
  tail: Promise<void>;
}

interface GroupAssignTracker {
  seqByScopeKey: Map<string, number>;
  inFlightByScopeKey: Map<string, GroupAssignFlight>;
}

const groupAssignTrackers = new WeakMap<MutableRefObject<PersistentChatSession[]>, GroupAssignTracker>();

function getGroupAssignTracker(sessionsRef: MutableRefObject<PersistentChatSession[]>): GroupAssignTracker {
  let tracker = groupAssignTrackers.get(sessionsRef);
  if (!tracker) {
    tracker = { seqByScopeKey: new Map(), inFlightByScopeKey: new Map() };
    groupAssignTrackers.set(sessionsRef, tracker);
  }
  return tracker;
}

type SessionConfigPatch = Pick<LocalSessionPatch,
  'modelId' | 'effort' | 'agentId' | 'strengthProfile' | 'harnessMode' | 'executionPlane' |
  'generationParams' | 'permissionPolicy' | 'assistantId' | 'assistantInstruction'
>;

export function useActiveSessionConfig({
  activeSessionIdRef, gatewayScopeSeqRef, sessionPatchSeqRef, setSessions,
}: Pick<UseProductSessionActionsParams, 'activeSessionIdRef' | 'gatewayScopeSeqRef' | 'setSessions'> & {
  sessionPatchSeqRef: MutableRefObject<SessionPatchSequence>;
}) {
  return useCallback((patch: SessionConfigPatch) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    const scope = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const token = sessionPatchSeqRef.current.next(sessionId);
    setSessions((previous) => previous.map((session) =>
      session.sessionId === sessionId ? applyLocalSessionPatch(session, patch, session.updatedAt)! : session));
    void updateProductSession(sessionId, patch, { summary: true })
      .then((updated) => {
        if (!updated || !scope.isCurrent() || !sessionPatchSeqRef.current.isCurrent(sessionId, token)) return;
        setSessions((previous) => applyConfirmedSessionPatch(previous, sessionId, updated));
      })
      .catch(() => {});
  }, [activeSessionIdRef, gatewayScopeSeqRef, sessionPatchSeqRef, setSessions]);
}

export function useProductSessionActions(params: UseProductSessionActionsParams) {
  const {
    connectionMode, selectedWorkspacePath, selectedAgentId, selectedAssistantId, assistantPersonas, generationParams, strengthProfile,
    selectedModelId, effortLevel, harnessMode, permissionPolicy, executionPlane,
    sessionsRef, activeSessionIdRef, pendingRestoreSessionIdRef, selectSessionSeqRef,
    gatewayScopeSeqRef, deletedSessionIdsRef, quotesByScopeRef, imagesByScopeRef, documentsByScopeRef,
    queuedBySessionRef, streamingRunRef, runAbortRef, manualAbortedRef, runEpochRef,
    activeRunSettledRef, sendPromptRef, setSessions, setActiveSessionId,
    setPendingRestoreSessionId, setActivePageState, setDrawerOpen, setQuotesByScope,
    setImagesByScope, setDocumentsByScope, setDraftGenerationParams, setQueuedBySession, clearSessionApproval, setLastRunAborted,
    setStreamingRun, clearQuotes, clearImageAttachments, clearDocumentAttachments, pushToast,
  } = params;

  const createNewSession = useCallback(async (opts?: {
    title?: string; workspacePath?: string; agentId?: string; assistantId?: string; assistantInstruction?: string; strengthProfile?: ModelStrengthProfile;
    modelId?: string; generationParams?: ModelGenerationParams; harnessMode?: HarnessMode;
    permissionPolicy?: PermissionPolicy | null; executionPlane?: ExecutionPlane; initialPrompt?: string;
  }) => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const nextGenParams = opts?.generationParams ?? generationParams;
    const nextPermPolicy = opts?.permissionPolicy !== undefined ? opts.permissionPolicy : permissionPolicy;
    const effectiveAssistantId = opts?.assistantId ?? (selectedAssistantId || undefined);
    const pickedPersona = effectiveAssistantId ? assistantPersonas?.find((persona) => persona.id === effectiveAssistantId) : undefined;
    const effectiveAssistantInstruction = opts?.assistantInstruction ?? pickedPersona?.systemInstruction;
    const created = await createProductSession({
      title: opts?.title ?? (firstPromptTitle(opts?.initialPrompt ?? '') || '新建对话'),
      workspacePath: opts?.workspacePath ?? (selectedWorkspacePath || undefined),
      agentId: opts?.agentId ?? (selectedAgentId || 'osmat'),
      ...(effectiveAssistantId ? { assistantId: effectiveAssistantId } : {}),
      ...(effectiveAssistantInstruction ? { assistantInstruction: effectiveAssistantInstruction } : {}),
      strengthProfile: opts?.strengthProfile ?? strengthProfile,
      effort: effortLevel,
      ...(nextGenParams ? { generationParams: nextGenParams } : {}),
      modelId: opts?.modelId ?? selectedModelId,
      harnessMode: opts?.harnessMode ?? harnessMode,
      ...(nextPermPolicy ? { permissionPolicy: nextPermPolicy } : {}),
      executionPlane: opts?.executionPlane ?? executionPlane,
    });
    if (!scopeGuard.isCurrent()) return null;
    if (!created) {
      pushToast('新建对话失败，请检查服务连接');
      return null;
    }
    deletedSessionIdsRef.current.delete(created.sessionId);
    if (!activeSessionIdRef.current) {
      if (quotesByScopeRef.current[WELCOME_ATTACHMENT_SCOPE]?.length) {
        setQuotesByScope((prev) => migrateScopedItemsInRecord(prev, WELCOME_ATTACHMENT_SCOPE, created.sessionId));
      }
      if (imagesByScopeRef.current[WELCOME_ATTACHMENT_SCOPE]?.length) {
        setImagesByScope((prev) => migrateScopedItemsInRecord(prev, WELCOME_ATTACHMENT_SCOPE, created.sessionId));
      }
      if (documentsByScopeRef?.current[WELCOME_ATTACHMENT_SCOPE]?.length) {
        setDocumentsByScope?.((prev) => migrateScopedItemsInRecord(prev, WELCOME_ATTACHMENT_SCOPE, created.sessionId));
      }
      setDraftGenerationParams?.(undefined);
    }
    setSessions((prev) => sortSessionsList([created, ...prev.filter((s) => s.sessionId !== created.sessionId)]));
    setActiveSessionId(created.sessionId); setActivePageState('chat'); setDrawerOpen(false);
    if (opts?.initialPrompt?.trim()) void sendPromptRef.current(opts.initialPrompt.trim(), created.sessionId);
    return created.sessionId;
  }, [
    selectedWorkspacePath, selectedAgentId, selectedAssistantId, assistantPersonas, generationParams, strengthProfile, selectedModelId, effortLevel,
    harnessMode, permissionPolicy, executionPlane, gatewayScopeSeqRef, deletedSessionIdsRef, activeSessionIdRef,
    quotesByScopeRef, imagesByScopeRef, documentsByScopeRef, setQuotesByScope, setImagesByScope,
    setDocumentsByScope, setDraftGenerationParams, setSessions,
    setActiveSessionId, setActivePageState, setDrawerOpen, sendPromptRef, pushToast,
  ]);

  const renameSession = useCallback(async (id: string, title: string) => {
    const clean = title.trim(); if (!clean) return;
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const prevTitle = sessionsRef.current.find((s) => s.sessionId === id)?.title;
    setSessions((prev) => prev.map((s) => (s.sessionId === id ? { ...s, title: clean } : s)));
    const updated = await updateProductSession(id, { title: clean }).catch(() => null);
    if (!scopeGuard.isCurrent()) return;
    if (!updated) {
      if (prevTitle !== undefined) setSessions((prev) => prev.map((s) => (s.sessionId === id ? { ...s, title: prevTitle } : s)));
      pushToast(getActiveStoreMessages().toastRenameSessionFailed);
      return;
    }
    setSessions((prev) => applyConfirmedSessionPatch(prev, id, updated));
  }, [gatewayScopeSeqRef, sessionsRef, setSessions, pushToast]);

  const togglePinSession = useCallback(async (id: string) => {
    const target = sessionsRef.current.find((s) => s.sessionId === id); if (!target) return;
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const prevPinned = Boolean(target.pinned);
    const pinned = !prevPinned;
    setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === id ? { ...s, pinned } : s))));
    const updated = await updateProductSession(id, { pinned }).catch(() => null);
    if (!scopeGuard.isCurrent()) return;
    if (!updated) {
      setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === id ? { ...s, pinned: prevPinned } : s))));
      pushToast(getActiveStoreMessages().toastPinSessionFailed);
      return;
    }
    setSessions((prev) => applyConfirmedSessionPatch(prev, id, updated, { sort: true }));
  }, [gatewayScopeSeqRef, sessionsRef, setSessions, pushToast]);

  const archiveSession = useCallback(async (id: string, archived = true, fromMirror = false) => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const updated = await updateProductSession(id, { archived }).catch(() => null);
    if (!scopeGuard.isCurrent()) return false;
    if (!updated) {
      const m = getActiveStoreMessages();
      if (!fromMirror) pushToast(archived ? m.toastArchiveSessionFailed : m.toastRestoreSessionFailed);
      return false;
    }
    setSessions((prev) => applyConfirmedSessionPatch(prev, id, updated, { fields: { archived }, sort: true }));
    if (fromMirror) return true;
    if (archived && activeSessionIdRef.current === id) {
      setDraftGenerationParams?.(undefined);
      setActiveSessionId('');
    }
    else if (archived && pendingRestoreSessionIdRef.current === id) setPendingRestoreSessionId(null);
    const m = getActiveStoreMessages();
    if (archived) {
      pushToast(m.toastSessionArchived, m.toastUndoAction, () => {
        if (!scopeGuard.isCurrent()) return;
        void archiveSession(id, false);
      });
    } else {
      pushToast(m.toastSessionRestored);
    }
    return true;
  }, [gatewayScopeSeqRef, activeSessionIdRef, pendingRestoreSessionIdRef, setSessions, pushToast, setActiveSessionId, setDraftGenerationParams, setPendingRestoreSessionId]);

  const assignSessionGroup = useCallback(async (id: string, groupId: string | null, opts?: { silent?: boolean }): Promise<boolean> => {
    const target = sessionsRef.current.find((s) => s.sessionId === id);
    if (!target) return false;
    const nextGroupId = typeof groupId === 'string' && groupId.trim() ? groupId.trim() : null;
    const prevGroupId = typeof target.groupId === 'string' && target.groupId.trim() ? target.groupId.trim() : null;
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const scopeKey = `${gatewayScopeSeqRef.current}:${id}`;
    const tracker = getGroupAssignTracker(sessionsRef);
    const existingFlight = tracker.inFlightByScopeKey.get(scopeKey);
    if (!existingFlight && nextGroupId === prevGroupId) return true;
    const opSeq = (tracker.seqByScopeKey.get(scopeKey) ?? 0) + 1;
    tracker.seqByScopeKey.set(scopeKey, opSeq);
    const prevTail = existingFlight?.tail ?? null;
    const flight: GroupAssignFlight = existingFlight ?? {
      count: 0,
      confirmedGroupId: prevGroupId,
      tail: Promise.resolve(),
    };
    flight.count += 1;
    tracker.inFlightByScopeKey.set(scopeKey, flight);
    const applyGroup = (s: PersistentChatSession, gid: string | null): PersistentChatSession => {
      if (gid) return { ...s, groupId: gid };
      const copy = { ...s };
      delete copy.groupId;
      return copy;
    };
    setSessions((prev) => prev.map((s) => (s.sessionId === id ? applyGroup(s, nextGroupId) : s)));
    const releaseFlight = () => {
      flight.count -= 1;
      if (flight.count <= 0) {
        tracker.inFlightByScopeKey.delete(scopeKey);
        tracker.seqByScopeKey.delete(scopeKey);
      }
    };
    const runOp = async (): Promise<boolean> => {
      if (prevTail) {
        await prevTail;
        if (!scopeGuard.isCurrent()) {
          releaseFlight();
          return false;
        }
      }
      const updated = await updateProductSession(id, { groupId: nextGroupId }).catch(() => null);
      const isCurrentScope = scopeGuard.isCurrent();
      const isLatestOp = tracker.seqByScopeKey.get(scopeKey) === opSeq;
      if (updated && isCurrentScope) {
        flight.confirmedGroupId = typeof updated.groupId === 'string' && updated.groupId.trim()
          ? updated.groupId.trim()
          : null;
      }
      releaseFlight();
      if (!isCurrentScope) return false;
      if (!updated) {
        if (isLatestOp) {
          setSessions((prev) => prev.map((s) => (s.sessionId === id ? applyGroup(s, flight.confirmedGroupId) : s)));
          if (!opts?.silent) pushToast(getActiveStoreMessages().toastSettingsSaveFailed);
        }
        return false;
      }
      if (isLatestOp) {
        // A bootstrap refresh can replace the optimistic group while this PATCH is in flight.
        const groupId = flight.confirmedGroupId;
        setSessions((prev) => prev.map((s) =>
          s.sessionId === id && isServerTimestampNotOlder(s.updatedAt, updated.updatedAt)
            ? applyGroup({ ...s, updatedAt: updated.updatedAt }, groupId)
            : s,
        ));
      }
      return true;
    };
    const resultPromise = runOp();
    flight.tail = resultPromise.then(() => undefined);
    return resultPromise;
  }, [gatewayScopeSeqRef, sessionsRef, setSessions, pushToast]);

  const deleteSession = useCallback(async (id: string, opts?: { silent?: boolean }): Promise<boolean> => {
    const silent = Boolean(opts?.silent);
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const snapshot = sessionsRef.current.find((s) => s.sessionId === id);
    const wasActive = activeSessionIdRef.current === id;
    deletedSessionIdsRef.current.add(id);
    clearSessionRunUsage(id);
    const nextQ = clearSessionQueueInRecord(queuedBySessionRef.current, id);
    queuedBySessionRef.current = nextQ;
    setQueuedBySession(nextQ);
    clearQuotes(id);
    clearImageAttachments(id);
    clearDocumentAttachments?.(id);
    clearSessionApproval(id);
    setSessions((prev) => prev.filter((s) => s.sessionId !== id));
    if (wasActive) {
      setDraftGenerationParams?.(undefined);
      setActiveSessionId('');
    }
    else if (pendingRestoreSessionIdRef.current === id) setPendingRestoreSessionId(null);
    if (streamingRunRef.current?.sessionId === id) {
      const cur = streamingRunRef.current;
      const settling = activeRunSettledRef.current;
      runEpochRef.current += 1; manualAbortedRef.current = true; setLastRunAborted(true);
      runAbortRef.current?.abort(); streamingRunRef.current = null; runAbortRef.current = null;
      setStreamingDeltaSnapshot(null); setStreamingRun(null);
      const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
      await abortActiveProductRun(base, connectionMode, cur.runId);
      if (settling) await settling;
      if (!scopeGuard.isCurrent()) return false;
    }
    const ok = await deleteProductSession(id).catch(() => false);
    if (!scopeGuard.isCurrent()) return false;
    if (!ok) {
      deletedSessionIdsRef.current.delete(id);
      if (snapshot) setSessions((prev) => sortSessionsList([snapshot, ...prev.filter((s) => s.sessionId !== id)]));
      if (wasActive && !activeSessionIdRef.current) setActiveSessionId(id);
      if (!silent) pushToast(getActiveStoreMessages().toastDeleteSessionFailed);
      return false;
    }
    if (!silent) pushToast(getActiveStoreMessages().toastSessionDeleted);
    return true;
  }, [
    connectionMode, gatewayScopeSeqRef, sessionsRef, activeSessionIdRef, pendingRestoreSessionIdRef,
    deletedSessionIdsRef, queuedBySessionRef, streamingRunRef, activeRunSettledRef,
    runEpochRef, manualAbortedRef, runAbortRef, setQueuedBySession, clearQuotes,
    clearImageAttachments, clearDocumentAttachments, clearSessionApproval, setSessions, setActiveSessionId,
    setDraftGenerationParams, setPendingRestoreSessionId, setLastRunAborted, setStreamingRun, pushToast,
  ]);

  const branchFromEntry = useCallback(async (sessionId: string, entryId: string) => {
    await runGuardedBranchFromEntry({
      sessionId, entryId, sessionsRef, activeSessionIdRef, selectSessionSeqRef, gatewayScopeSeqRef,
      setSessions, setActiveSessionId, setActivePageState, pushToast,
    });
  }, [sessionsRef, activeSessionIdRef, selectSessionSeqRef, gatewayScopeSeqRef, setSessions, setActiveSessionId, setActivePageState, pushToast]);

  const forkSession = useCallback(async (opts: ForkSessionOptions): Promise<PersistentChatSession | null> => {
    return runGuardedSessionFork({
      ...opts,
      allowInactiveActivation: true,
      sessionsRef, activeSessionIdRef, selectSessionSeqRef, gatewayScopeSeqRef,
      setSessions, setActiveSessionId, setActivePageState, pushToast,
    });
  }, [sessionsRef, activeSessionIdRef, selectSessionSeqRef, gatewayScopeSeqRef, setSessions, setActiveSessionId, setActivePageState, pushToast]);

  const exportSessionMarkdown = useCallback(async (sessionId: string) => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const out = await exportProductSessionMarkdown(sessionId, sessionsRef.current.find((s) => s.sessionId === sessionId));
    if (!scopeGuard.isCurrent()) return;
    if (!out) { pushToast(getActiveStoreMessages().toastExportSessionNotFound); return; }
    if (typeof document !== 'undefined') {
      const url = URL.createObjectURL(new Blob([out.markdown], { type: 'text/markdown;charset=utf-8' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: out.filename });
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    }
    pushToast(getActiveStoreMessages().toastSessionExported(out.filename));
  }, [gatewayScopeSeqRef, sessionsRef, pushToast]);

  const exportSession = useCallback(async (sessionId: string, action: SessionExportAction) => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const hasLocalRecord = sessionsRef.current.some((s) => s.sessionId === sessionId);
    const {
      deliverSessionExport,
      formatLocalSessionExport,
      getSessionExportFailureToast,
      resolveFullLocalSession,
    } = await import('../lib/sessionExport');
    if (!scopeGuard.isCurrent()) return;
    const full = await resolveFullLocalSession(sessionId, sessionsRef.current);
    if (!scopeGuard.isCurrent()) return;
    const m = getActiveStoreMessages();
    if (!full) {
      pushToast(hasLocalRecord ? m.toastExportSessionLoadFailed : m.toastExportSessionNotFound);
      return;
    }
    const formatted = formatLocalSessionExport(full);
    const delivered = await deliverSessionExport(action, formatted);
    if (!scopeGuard.isCurrent()) return;
    if (action === 'copy-markdown') {
      pushToast(delivered.ok ? m.toastSessionCopiedMarkdown : m.toastSessionCopyFailed);
      return;
    }
    if (!delivered.ok) {
      pushToast(getSessionExportFailureToast(action));
      return;
    }
    if (delivered.filename) pushToast(m.toastSessionExported(delivered.filename));
  }, [gatewayScopeSeqRef, sessionsRef, pushToast]);

  const applySessionPatch = useCallback(
    (
      id: string,
      updated: PersistentChatSession,
      fields?: Partial<Omit<PersistentChatSession, 'sessionId' | 'entries'>>,
    ) => {
      setSessions((prev) => applyConfirmedSessionPatch(prev, id, updated, fields ? { fields } : undefined));
    },
    [setSessions],
  );

  return {
    createNewSession,
    renameSession,
    applySessionPatch,
    togglePinSession,
    archiveSession,
    assignSessionGroup,
    deleteSession,
    branchFromEntry,
    forkSession,
    exportSessionMarkdown,
    exportSession,
  };
}

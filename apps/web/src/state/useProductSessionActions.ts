/**
 * Session lifecycle CRUD, branch, and export actions for Osmat product store (`useProductSessionActions.ts`).
 * Extracted from `useProductStore.ts` to keep store modules cohesive and within the 800-line gate.
 * Author: Tanner
 */
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { firstPromptTitle } from '../lib/codexTranscript';
import {
  deliverSessionExport,
  formatLocalSessionExport,
  resolveFullLocalSession,
  type SessionExportAction,
} from '../lib/sessionExport';
import type {
  ExecutionPlane, HarnessMode, ModelStrengthProfile, PersistentChatSession,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, ComposerImageAttachment, ConnectionRuntimeMode, MainPageId,
  ProductEffortLevel, QueuedFollowUpItem, QuotedSnippet,
} from '../types/product';
import {
  clearSessionQueueInRecord, migrateScopedItemsInRecord, WELCOME_ATTACHMENT_SCOPE,
} from './productSessionTree';
import {
  createProductSession, deleteProductSession, exportProductSessionMarkdown,
  getActiveConnectionInfo, resolveHubApiUrl,
  sortSessionsList, updateProductSession,
} from './productApiClient';
import { runGuardedBranchFromEntry } from './productBranchSwitcher';
import { captureGatewayScopeGuard } from './productGatewaySwitch';
import { applyConfirmedSessionPatch } from './sessionPatchMerge';
import { abortActiveProductRun } from './productSseClient';
import type { SendPromptOptions } from './productRunActions';
import { clearSessionRunUsage, setStreamingDeltaSnapshot } from './ephemeralStores';

export interface UseProductSessionActionsParams {
  connectionMode: ConnectionRuntimeMode;
  selectedWorkspacePath: string;
  selectedAgentId: string;
  strengthProfile: ModelStrengthProfile;
  selectedModelId: string;
  effortLevel: ProductEffortLevel;
  harnessMode: HarnessMode;
  executionPlane: ExecutionPlane;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  activeSessionIdRef: MutableRefObject<string>;
  pendingRestoreSessionIdRef: MutableRefObject<string | null>;
  selectSessionSeqRef: MutableRefObject<number>;
  gatewayScopeSeqRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  quotesByScopeRef: MutableRefObject<Record<string, QuotedSnippet[]>>;
  imagesByScopeRef: MutableRefObject<Record<string, ComposerImageAttachment[]>>;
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
  setQueuedBySession: Dispatch<SetStateAction<Record<string, QueuedFollowUpItem[]>>>;
  clearSessionApproval: (sessionId: string) => void;
  setLastRunAborted: Dispatch<SetStateAction<boolean>>;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  clearQuotes: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  clearImageAttachments: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
}

export function useProductSessionActions(params: UseProductSessionActionsParams) {
  const {
    connectionMode, selectedWorkspacePath, selectedAgentId, strengthProfile,
    selectedModelId, effortLevel, harnessMode, executionPlane,
    sessionsRef, activeSessionIdRef, pendingRestoreSessionIdRef, selectSessionSeqRef,
    gatewayScopeSeqRef, deletedSessionIdsRef, quotesByScopeRef, imagesByScopeRef,
    queuedBySessionRef, streamingRunRef, runAbortRef, manualAbortedRef, runEpochRef,
    activeRunSettledRef, sendPromptRef, setSessions, setActiveSessionId,
    setPendingRestoreSessionId, setActivePageState, setDrawerOpen, setQuotesByScope,
    setImagesByScope, setQueuedBySession, clearSessionApproval, setLastRunAborted,
    setStreamingRun, clearQuotes, clearImageAttachments, pushToast,
  } = params;

  const createNewSession = useCallback(async (opts?: {
    title?: string; workspacePath?: string; agentId?: string; strengthProfile?: ModelStrengthProfile;
    modelId?: string; harnessMode?: HarnessMode; executionPlane?: ExecutionPlane; initialPrompt?: string;
  }) => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const created = await createProductSession({
      title: opts?.title ?? (firstPromptTitle(opts?.initialPrompt ?? '') || '新建对话'),
      workspacePath: opts?.workspacePath ?? (selectedWorkspacePath || undefined),
      agentId: opts?.agentId ?? (selectedAgentId || 'osmat'),
      strengthProfile: opts?.strengthProfile ?? strengthProfile,
      effort: effortLevel,
      modelId: opts?.modelId ?? selectedModelId,
      harnessMode: opts?.harnessMode ?? harnessMode,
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
    }
    setSessions((prev) => sortSessionsList([created, ...prev.filter((s) => s.sessionId !== created.sessionId)]));
    setActiveSessionId(created.sessionId); setActivePageState('chat'); setDrawerOpen(false);
    if (opts?.initialPrompt?.trim()) void sendPromptRef.current(opts.initialPrompt.trim(), created.sessionId);
    return created.sessionId;
  }, [
    selectedWorkspacePath, selectedAgentId, strengthProfile, selectedModelId, effortLevel,
    harnessMode, executionPlane, gatewayScopeSeqRef, deletedSessionIdsRef, activeSessionIdRef,
    quotesByScopeRef, imagesByScopeRef, setQuotesByScope, setImagesByScope, setSessions,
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
    if (archived && activeSessionIdRef.current === id) setActiveSessionId('');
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
  }, [gatewayScopeSeqRef, activeSessionIdRef, pendingRestoreSessionIdRef, setSessions, pushToast, setActiveSessionId, setPendingRestoreSessionId]);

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
    clearSessionApproval(id);
    setSessions((prev) => prev.filter((s) => s.sessionId !== id));
    if (wasActive) setActiveSessionId('');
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
    clearImageAttachments, clearSessionApproval, setSessions, setActiveSessionId,
    setPendingRestoreSessionId, setLastRunAborted, setStreamingRun, pushToast,
  ]);

  const branchFromEntry = useCallback(async (sessionId: string, entryId: string) => {
    await runGuardedBranchFromEntry({
      sessionId, entryId, sessionsRef, activeSessionIdRef, selectSessionSeqRef, gatewayScopeSeqRef,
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
    if (delivered.ok && delivered.filename) pushToast(m.toastSessionExported(delivered.filename));
  }, [gatewayScopeSeqRef, sessionsRef, pushToast]);

  return {
    createNewSession,
    renameSession,
    togglePinSession,
    archiveSession,
    deleteSession,
    branchFromEntry,
    exportSessionMarkdown,
    exportSession,
  };
}

/**
 * Osmat — Multi-Agent Parallel Collaboration, Conflict Radar & Worktree Merge Panel (`ContextCollabPanel.tsx`).
 * - Dual-track dispatch status (`scoped_shared` fast track vs `isolated_worktree` slot)
 * - Real-time cross-worktree overlap conflict radar
 * - 1-click isolated Worktree slot creation (with `.worktreeinclude` & Windows NTFS Junction `node_modules`)
 * - Sequential Rebase & Merge queue with native `<details>` Diff preview and native `<dialog>` discard confirm
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  RepoCollabOverview,
  WorktreeConflictIntent,
  WorktreeMergeResult,
  WorktreeSlotDiffPayload,
  WorktreeSlotRecord,
} from '@osmat/protocol';
import '../i18n/registerCollabWorkspaceMessages';
import { useI18n, type MessageCatalog } from '../i18n/messages';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import {
  IconCheck,
  IconClose,
  IconLayers,
  IconRefresh,
  IconShieldKey,
  IconTopology,
} from './Icons';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

async function collabFetchJson<T>(
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const url = resolveHubApiUrl(path);
  const res = await fetchWithAndroidLoopbackAuth(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => null)) as T | null;
  return { ok: res.ok, status: res.status, data };
}

function formatMutationError(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function modeLabel(mode: string, t: MessageCatalog): string {
  if (mode === 'isolated_worktree') return t.collabModeIsolated;
  if (mode === 'readonly') return t.collabModeReadonly;
  return t.collabModeScoped;
}

function slotStatusLabel(status: WorktreeSlotRecord['status'], t: MessageCatalog): string {
  if (status === 'creating') return t.collabStatusCreating;
  if (status === 'conflict') return t.collabStatusConflict;
  if (status === 'merging') return t.collabStatusMerging;
  if (status === 'merged') return t.collabStatusMerged;
  if (status === 'removed') return t.collabStatusRemoved;
  if (status === 'error') return t.collabStatusError;
  return t.collabStatusActive;
}

function slotPillTone(status: WorktreeSlotRecord['status'], hasConflict: boolean): string {
  if (hasConflict || status === 'error') return ' is-danger';
  if (status === 'creating' || status === 'merging') return ' is-warn';
  if (status === 'merged' || status === 'removed') return '';
  return ' is-ok';
}

export function ContextCollabPanel({
  store,
  active = true,
  refresh = 0,
}: {
  store: OsmatProductStore;
  active?: boolean;
  refresh?: number;
}) {
  const { t } = useI18n();
  const workspacePath = (
    store.selectedWorkspacePath ||
    store.activeSession?.workspacePath ||
    store.hostCapabilities.workspaceRoot ||
    ''
  ).trim();

  const [overview, setOverview] = useState<RepoCollabOverview | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string>('');
  const [taskTitle, setTaskTitle] = useState<string>('');
  const [intentSummary, setIntentSummary] = useState<string>('');
  const [linkNodeModules, setLinkNodeModules] = useState<boolean>(true);
  const [creating, setCreating] = useState<boolean>(false);
  const [mergingId, setMergingId] = useState<string | null>(null);
  const [decisionDraft, setDecisionDraft] = useState<string>('');
  const [slotDiffs, setSlotDiffs] = useState<Record<string, WorktreeSlotDiffPayload | 'loading' | { error: string }>>({});
  const [liveConflictIntents, setLiveConflictIntents] = useState<Record<string, WorktreeConflictIntent[]>>({});
  const [pendingDiscardSlot, setPendingDiscardSlot] = useState<WorktreeSlotRecord | null>(null);
  const [actionError, setActionError] = useState<string>('');

  const discardDialogRef = useRef<HTMLDialogElement | null>(null);
  const discardTitleId = useId();
  const reqSeqRef = useRef<number>(0);
  const loadedWorkspaceRef = useRef<string>(workspacePath);
  const prevRefreshRef = useRef<number>(refresh);

  const refreshOverview = useCallback(async (opts?: { clearActionError?: boolean; signal?: AbortSignal }) => {
    if (store.connectionMode !== 'server-hub') {
      setOverview(null);
      setLoading(false);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    if (opts?.clearActionError) {
      setActionError('');
      setLoadError('');
    }
    try {
      const qs = workspacePath ? `?workspacePath=${encodeURIComponent(workspacePath)}` : '';
      const res = await collabFetchJson<{ ok: boolean; overview?: RepoCollabOverview; error?: string }>(
        `/v1/collab/overview${qs}`,
        { method: 'GET', signal: opts?.signal },
      );
      if (opts?.signal?.aborted || seq !== reqSeqRef.current) return;
      if (res.ok && res.data?.overview) {
        loadedWorkspaceRef.current = workspacePath;
        setOverview(res.data.overview);
        setLoadError('');
      } else {
        if (loadedWorkspaceRef.current !== workspacePath) setOverview(null);
        setLoadError(res.data?.error || t.collabLoadFailed);
      }
    } catch (err) {
      if (opts?.signal?.aborted || seq !== reqSeqRef.current) return;
      if (loadedWorkspaceRef.current !== workspacePath) setOverview(null);
      setLoadError(formatMutationError(err, t.collabRequestFailed));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [store.connectionMode, workspacePath, t]);

  useEffect(() => {
    reqSeqRef.current += 1;
    setOverview(null);
    setSlotDiffs({});
    setLiveConflictIntents({});
    setLoadError('');
    setActionError('');
    setLoading(false);
  }, [workspacePath, store.connectionMode]);

  useEffect(() => {
    if (!active || store.connectionMode !== 'server-hub') return;
    const ctrl = new AbortController();
    const manualRefresh = refresh !== prevRefreshRef.current;
    prevRefreshRef.current = refresh;
    void refreshOverview({ signal: ctrl.signal, clearActionError: manualRefresh });
    const timer = globalThis.setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        void refreshOverview({ signal: ctrl.signal });
      }
    }, 3_000);
    return () => {
      globalThis.clearInterval(timer);
      ctrl.abort();
    };
  }, [active, refresh, refreshOverview, store.connectionMode]);

  const handleCreateSlot = async () => {
    const cleanTitle = taskTitle.trim();
    if (!cleanTitle || creating) return;
    setCreating(true);
    setActionError('');
    try {
      const res = await collabFetchJson<{ ok: boolean; slot?: WorktreeSlotRecord; error?: string; message?: string }>(
        '/v1/collab/slots',
        {
          method: 'POST',
          body: JSON.stringify({
            workspacePath: workspacePath || undefined,
            taskTitle: cleanTitle,
            intentSummary: intentSummary.trim() || cleanTitle,
            agentId: store.selectedAgentId || 'osmat',
            linkNodeModules,
          }),
        },
      );
      if (res.ok && res.data?.slot) {
        setTaskTitle('');
        setIntentSummary('');
        store.pushToast(t.collabSlotCreated(res.data.slot.branchName));
        await refreshOverview();
      } else {
        setActionError(res.data?.message || res.data?.error || t.collabSlotCreateFailed);
      }
    } catch (err) {
      setActionError(formatMutationError(err, t.collabRequestFailed));
    } finally {
      setCreating(false);
    }
  };

  const handleOpenSlotChat = async (slot: WorktreeSlotRecord) => {
    await store.selectWorkspacePath(slot.worktreePath);
    const createdId = await store.createNewSession({
      title: slot.taskTitle,
      workspacePath: slot.worktreePath,
    });
    if (createdId) store.pushToast(t.collabSwitchedToSlot(slot.taskTitle));
  };

  const handleMergeSlot = async (slot: WorktreeSlotRecord) => {
    if (mergingId) return;
    setMergingId(slot.slotId);
    setActionError('');
    try {
      const res = await collabFetchJson<WorktreeMergeResult>(
        `/v1/collab/slots/${encodeURIComponent(slot.slotId)}/merge`,
        {
          method: 'POST',
          body: JSON.stringify({ autoCommitSlot: true, cleanupAfterMerge: true, recordDecision: true }),
        },
      );
      if (res.ok && res.data?.ok) {
        setLiveConflictIntents((prev) => {
          if (!(slot.slotId in prev)) return prev;
          const next = { ...prev };
          delete next[slot.slotId];
          return next;
        });
        store.pushToast(
          res.data.mergedCommit
            ? t.collabMergedAndCleaned(res.data.baseBranch ?? 'main', res.data.mergedCommit)
            : t.collabSlotNoChangesCleaned,
        );
        await refreshOverview();
        await store.refreshWorkspaceGit?.(slot.mainRepoPath);
      } else {
        const nextIntents = res.data?.conflictIntents;
        if (nextIntents && nextIntents.length > 0) {
          setLiveConflictIntents((prev) => ({ ...prev, [slot.slotId]: nextIntents }));
        }
        setActionError(res.data?.error || t.collabMergeFailed);
        await refreshOverview();
      }
    } catch (err) {
      setActionError(formatMutationError(err, t.collabRequestFailed));
    } finally {
      setMergingId(null);
    }
  };

  const requestDiscardSlot = (slot: WorktreeSlotRecord) => {
    setPendingDiscardSlot(slot);
    window.requestAnimationFrame(() => {
      const dlg = discardDialogRef.current;
      if (dlg && !dlg.open) dlg.showModal();
    });
  };

  const handleDiscardDialogClose = async () => {
    const dlg = discardDialogRef.current;
    const choice = dlg?.returnValue ?? '';
    if (dlg) dlg.returnValue = '';
    const target = pendingDiscardSlot;
    setPendingDiscardSlot(null);
    if (choice !== 'discard' || !target) return;

    setActionError('');
    try {
      const res = await collabFetchJson<{ ok: boolean; error?: string; message?: string }>(
        `/v1/collab/slots/${encodeURIComponent(target.slotId)}`,
        { method: 'DELETE' },
      );
      if (res.ok && res.data?.ok !== false) {
        setLiveConflictIntents((prev) => {
          if (!(target.slotId in prev)) return prev;
          const next = { ...prev };
          delete next[target.slotId];
          return next;
        });
        store.pushToast(t.collabSlotCleaned(target.taskTitle));
        await refreshOverview();
      } else {
        setActionError(res.data?.error || res.data?.message || t.collabSlotCleanFailed);
      }
    } catch (err) {
      setActionError(formatMutationError(err, t.collabRequestFailed));
    }
  };

  const loadSlotDiff = async (slotId: string) => {
    if (slotDiffs[slotId] === 'loading') return;
    setSlotDiffs((prev) => ({ ...prev, [slotId]: 'loading' }));
    try {
      const res = await collabFetchJson<{ ok: boolean; diff?: WorktreeSlotDiffPayload; error?: string; message?: string }>(
        `/v1/collab/slots/${encodeURIComponent(slotId)}/diff`,
        { method: 'GET' },
      );
      if (res.ok && res.data?.diff) {
        setSlotDiffs((prev) => ({ ...prev, [slotId]: res.data!.diff! }));
      } else {
        setSlotDiffs((prev) => ({
          ...prev,
          [slotId]: { error: res.data?.message || res.data?.error || t.collabRequestFailed },
        }));
      }
    } catch (err) {
      setSlotDiffs((prev) => ({
        ...prev,
        [slotId]: { error: formatMutationError(err, t.collabRequestFailed) },
      }));
    }
  };

  const handleAddDecision = async () => {
    const clean = decisionDraft.trim();
    if (!clean) return;
    setActionError('');
    try {
      const res = await collabFetchJson<{ ok: boolean; error?: string; message?: string }>('/v1/collab/decisions', {
        method: 'POST',
        body: JSON.stringify({
          workspacePath: workspacePath || undefined,
          summary: clean,
          doNotRevert: true,
        }),
      });
      if (res.ok && res.data?.ok !== false) {
        setDecisionDraft('');
        store.pushToast(t.collabDecisionRecorded);
        await refreshOverview();
      } else {
        setActionError(res.data?.error || res.data?.message || t.collabDecisionRecordFailed);
      }
    } catch (err) {
      setActionError(formatMutationError(err, t.collabRequestFailed));
    }
  };

  const handleRemoveDecision = async (decisionId: string) => {
    setActionError('');
    try {
      const res = await collabFetchJson<{ ok: boolean; error?: string; message?: string }>(
        `/v1/collab/decisions/${encodeURIComponent(decisionId)}`,
        { method: 'DELETE' },
      );
      if (res.ok && res.data?.ok !== false) {
        await refreshOverview();
      } else {
        setActionError(res.data?.error || res.data?.message || t.collabDecisionRemoveFailed);
      }
    } catch (err) {
      setActionError(formatMutationError(err, t.collabRequestFailed));
    }
  };

  if (store.connectionMode !== 'server-hub') {
    return (
      <div className="ctx-empty-box">
        <strong>{t.collabServerHubOnlyTitle}</strong>
        <p>{t.collabServerHubOnlyDesc}</p>
      </div>
    );
  }

  const overlaps = overview?.overlaps ?? [];
  const slots = overview?.slots ?? [];
  const leases = overview?.leases ?? [];
  const decisions = overview?.decisions ?? [];

  const visibleError = actionError || loadError;

  const headerTitle = overview
    ? (overview.isGitRepo ? t.collabBranchLabel(overview.baseBranch ?? 'HEAD') : t.collabNonGitDir)
    : (loadError ? t.collabLoadFailed : t.collabLoading);

  return (
    <div className="ctx-panel-stack ctx-collab-stack">
      <div className="ctx-card ctx-collab-status-card">
        <div className="ctx-card-row">
          <span className="ctx-collab-head-title">
            <IconTopology size={14} />
            <strong>{headerTitle}</strong>
          </span>
          <button
            type="button"
            className="ctx-host-refresh-btn"
            aria-label={t.collabRefreshAria}
            disabled={loading}
            onClick={() => void refreshOverview({ clearActionError: true })}
          >
            <IconRefresh size={13} />
          </button>
        </div>

        <div className="ctx-collab-pills">
          <span className={`ctx-collab-pill${overview?.recommendation.recommendedMode === 'isolated_worktree' ? ' is-warn' : ' is-ok'}`}>
            <IconShieldKey size={11} />
            <span>{t.collabRecommendedPrefix}{modeLabel(overview?.recommendation.recommendedMode ?? 'scoped_shared', t)}</span>
          </span>
          <span className="ctx-collab-pill tabular">{t.collabSlotsCount(slots.length)}</span>
          <span className="ctx-collab-pill tabular">{t.collabLeasesCount(leases.length)}</span>
          {overlaps.length > 0 ? (
            <span className="ctx-collab-pill is-danger tabular">{t.collabOverlapsCount(overlaps.length)}</span>
          ) : null}
        </div>

        {overview?.recommendation.reason ? (
          <p className="ctx-collab-note">{overview.recommendation.reason}</p>
        ) : null}
      </div>

      {visibleError ? (
        <div className="ctx-collab-alert is-danger" role="alert">
          <div className="ctx-card-row">
            <strong>{t.collabAlertTitle}</strong>
            <button
              type="button"
              className="remote-search-clear"
              aria-label={t.collabDismissAlertAria}
              onClick={() => {
                setActionError('');
                setLoadError('');
              }}
            >
              <IconClose size={12} />
            </button>
          </div>
          <p>{visibleError}</p>
        </div>
      ) : null}

      {overlaps.length > 0 ? (
        <section className="ctx-collab-alert is-danger" aria-label={t.collabOverlapRegionAria}>
          <div className="ctx-card-row">
            <strong>{t.collabOverlapDetected(overlaps.length)}</strong>
            <span className="ctx-collab-pill is-danger">{t.collabOverlapConfirmHint}</span>
          </div>
          <div className="ctx-collab-overlap-list">
            {overlaps.map((ov) => (
              <div key={ov.relPath} className="ctx-collab-overlap-item">
                <code className="ctx-collab-path">{ov.relPath}</code>
                <div className="ctx-collab-holder-list">
                  {ov.holders.map((h) => (
                    <span key={`${h.kind}:${h.id}`} className="ctx-collab-holder-tag">
                      {h.label}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {overview?.isGitRepo ? (
        <section className="ctx-card ctx-collab-form" aria-label={t.collabCreateFormAria}>
          <div className="ctx-section-head">
            <span className="ctx-section-title">{t.collabCreateFormTitle}</span>
          </div>
          <input
            type="text"
            className="ctx-collab-input"
            placeholder={t.collabTaskTitlePlaceholder}
            aria-label={t.collabTaskTitleAria}
            value={taskTitle}
            onChange={(e) => setTaskTitle(e.target.value)}
            maxLength={120}
          />
          <input
            type="text"
            className="ctx-collab-input"
            placeholder={t.collabIntentPlaceholder}
            aria-label={t.collabIntentAria}
            value={intentSummary}
            onChange={(e) => setIntentSummary(e.target.value)}
            maxLength={240}
          />
          <div className="ctx-collab-form-foot">
            <label className="ctx-collab-check">
              <input
                type="checkbox"
                checked={linkNodeModules}
                onChange={(e) => setLinkNodeModules(e.target.checked)}
              />
              <span>{t.collabReuseNodeModules}</span>
            </label>
            <button
              type="button"
              className="remote-card-mini-copy ctx-collab-primary-btn"
              disabled={!taskTitle.trim() || creating}
              onClick={() => void handleCreateSlot()}
            >
              <span>{creating ? t.collabCreatingSlot : t.collabCreateSlotBtn}</span>
            </button>
          </div>
        </section>
      ) : null}

      {slots.length > 0 ? (
        <section className="ctx-collab-group" aria-label={t.collabSlotsGroupAria}>
          <div className="ctx-section-head">
            <span className="ctx-section-title">{t.collabSlotsGroupTitle}</span>
            <span className="ctx-muted-meta tabular">{slots.length}</span>
          </div>
          {slots.map((slot) => {
            const diffState = slotDiffs[slot.slotId];
            const conflictIntents =
              slot.conflictIntents && slot.conflictIntents.length > 0
                ? slot.conflictIntents
                : (liveConflictIntents[slot.slotId] ?? []);
            const hasConflict =
              slot.status === 'conflict' ||
              Boolean(slot.conflictFiles && slot.conflictFiles.length > 0) ||
              conflictIntents.length > 0;
            const isError = slot.status === 'error';
            const lastError = slot.lastError?.trim() ?? '';
            const canRetryCleanup = slot.status === 'merged' && Boolean(lastError);
            const nonRunnable =
              slot.status === 'error' ||
              slot.status === 'merged' ||
              slot.status === 'creating' ||
              slot.status === 'removed';
            const disableMerge = (nonRunnable && !canRetryCleanup) || mergingId !== null || slot.status === 'merging';
            const disableDiscard = mergingId === slot.slotId || slot.status === 'merging';
            return (
              <div key={slot.slotId} className={`ctx-card ctx-collab-slot-card${hasConflict ? ' is-conflict' : ''}${isError ? ' is-error' : ''}`}>
                <div className="ctx-card-row">
                  <strong className="ctx-collab-slot-title">{slot.taskTitle}</strong>
                  <span className={`ctx-collab-pill${slotPillTone(slot.status, hasConflict)}`}>
                    {slotStatusLabel(slot.status, t)}
                  </span>
                </div>
                <div className="ctx-collab-slot-meta tabular">
                  <code>{slot.branchName}</code>
                  <span>+{slot.additions} / -{slot.deletions}</span>
                  {slot.linkedNodeModules ? <span>Junction</span> : null}
                  <span>+{slot.portOffset}</span>
                </div>
                {slot.changedFiles.length > 0 ? (
                  <div className="ctx-collab-files-summary">
                    {slot.changedFiles.slice(0, 4).map((f) => (
                      <code key={f} className="ctx-collab-file-chip">{f}</code>
                    ))}
                    {slot.changedFiles.length > 4 ? (
                      <span className="ctx-muted-meta">{t.collabMoreFiles(slot.changedFiles.length - 4)}</span>
                    ) : null}
                  </div>
                ) : (
                  <span className="ctx-muted-meta">{t.collabNoFileChanges}</span>
                )}
                {slot.conflictFiles && slot.conflictFiles.length > 0 ? (
                  <p className="ctx-collab-conflict-line">{t.collabConflictFilesPrefix}{slot.conflictFiles.join(', ')}</p>
                ) : null}
                {lastError ? (
                  <p className="ctx-collab-conflict-line">{lastError}</p>
                ) : null}
                {conflictIntents.length > 0 ? (
                  <details className="ctx-collab-details ctx-collab-intent-details" open>
                    <summary className="ctx-collab-summary">
                      <IconShieldKey size={12} />
                      <span>{t.collabViewConflictIntents(conflictIntents.length)}</span>
                    </summary>
                    <div className="ctx-collab-details-body ctx-collab-intent-body">
                      {conflictIntents.map((item) => (
                        <div key={item.relPath} className="ctx-collab-intent-group">
                          <code className="ctx-collab-file-chip">{item.relPath}</code>
                          <ul className="ctx-collab-intent-list">
                            {item.summaries.map((summary) => (
                              <li key={summary}>{summary}</li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  </details>
                ) : null}
                {hasConflict ? (
                  <p className="ctx-collab-recovery-hint">
                    {t.collabRecoveryHintPrefix}<code>git merge {slot.baseBranch || 'main'}</code>{t.collabRecoveryHintSuffix}
                  </p>
                ) : null}

                <div className="ctx-collab-slot-actions">
                  <button
                    type="button"
                    className="remote-card-mini-copy"
                    disabled={nonRunnable}
                    onClick={() => void handleOpenSlotChat(slot)}
                  >
                    <span>{t.collabOpenSlotChat}</span>
                  </button>
                  <button
                    type="button"
                    className="remote-card-mini-copy ctx-collab-primary-btn"
                    disabled={disableMerge}
                    onClick={() => void handleMergeSlot(slot)}
                  >
                    <IconCheck size={12} />
                    <span>{mergingId === slot.slotId || slot.status === 'merging' ? t.collabMergingBtn : t.collabSequentialMerge}</span>
                  </button>
                  <button
                    type="button"
                    className="remote-card-mini-copy is-danger"
                    disabled={disableDiscard}
                    onClick={() => requestDiscardSlot(slot)}
                  >
                    <span>{t.collabDiscardBtn}</span>
                  </button>
                </div>

                <details
                  className="ctx-collab-details"
                  onToggle={(e) => {
                    if ((e.currentTarget as HTMLDetailsElement).open && (!diffState || (typeof diffState === 'object' && 'error' in diffState))) {
                      void loadSlotDiff(slot.slotId);
                    }
                  }}
                >
                  <summary className="ctx-collab-summary">
                    <IconLayers size={12} />
                    <span>{t.collabViewDiff(slot.changedFiles.length)}</span>
                  </summary>
                  <div className="ctx-collab-details-body">
                    {diffState === 'loading' ? (
                      <span className="ctx-muted-meta">{t.collabDiffLoading}</span>
                    ) : diffState && 'error' in diffState ? (
                      <p className="ctx-collab-conflict-line">{diffState.error}</p>
                    ) : diffState && diffState.patch ? (
                      <ScrollableCodeRegion className="ctx-diff-pre" aria-label={t.collabDiffPreviewAria}>{diffState.patch.slice(0, 12_000)}</ScrollableCodeRegion>
                    ) : (
                      <span className="ctx-muted-meta">{t.collabDiffEmpty}</span>
                    )}
                  </div>
                </details>
              </div>
            );
          })}
        </section>
      ) : null}

      <section className="ctx-card ctx-collab-decisions" aria-label={t.collabDecisionsRegionAria}>
        <div className="ctx-section-head">
          <span className="ctx-section-title">{t.collabDecisionsTitle}</span>
          <span className="ctx-muted-meta tabular">{decisions.length}</span>
        </div>
        <div className="ctx-collab-decision-row">
          <input
            type="text"
            className="ctx-collab-input"
            placeholder={t.collabDecisionPlaceholder}
            aria-label={t.collabDecisionAria}
            value={decisionDraft}
            onChange={(e) => setDecisionDraft(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter' && decisionDraft.trim()) {
                e.preventDefault();
                void handleAddDecision();
              }
            }}
          />
          <button
            type="button"
            className="remote-card-mini-copy"
            disabled={!decisionDraft.trim()}
            onClick={() => void handleAddDecision()}
          >
            <span>{t.collabDecisionAddBtn}</span>
          </button>
        </div>
        {decisions.length > 0 ? (
          <div className="ctx-collab-decision-list">
            {decisions.slice(0, 8).map((dec) => (
              <div key={dec.decisionId} className="ctx-collab-decision-item">
                <span>{dec.summary}</span>
                <button
                  type="button"
                  className="remote-search-clear"
                  aria-label={t.collabDecisionRemoveAria}
                  onClick={() => void handleRemoveDecision(dec.decisionId)}
                >
                  <IconClose size={11} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <span className="ctx-muted-meta">{t.collabDecisionsEmpty}</span>
        )}
      </section>

      <dialog
        ref={discardDialogRef}
        className="ctx-collab-dialog"
        aria-labelledby={discardTitleId}
        onClose={() => void handleDiscardDialogClose()}
      >
        <h2 id={discardTitleId} className="ctx-collab-dialog-title">
          {t.collabDiscardDialogTitle}
        </h2>
        <p className="ctx-collab-dialog-body">
          {t.collabDiscardDialogPrefix}<code>{pendingDiscardSlot?.branchName ?? ''}</code>{t.collabDiscardDialogSuffix}
        </p>
        <form method="dialog" className="ctx-collab-dialog-actions">
          <button type="submit" value="cancel" className="remote-card-mini-copy" autoFocus>
            {t.collabKeepSlotBtn}
          </button>
          <button type="submit" value="discard" className="remote-card-mini-copy is-danger">
            {t.collabConfirmDiscardBtn}
          </button>
        </form>
      </dialog>
    </div>
  );
}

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
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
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
  const res = await fetch(
    url,
    withAndroidLoopbackAuth(url, {
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    }),
  );
  const data = (await res.json().catch(() => null)) as T | null;
  return { ok: res.ok, status: res.status, data };
}

function modeLabel(mode: string): string {
  if (mode === 'isolated_worktree') return '隔离 Worktree';
  if (mode === 'readonly') return '只读模式';
  return '同目录领地锁';
}

function slotStatusLabel(status: WorktreeSlotRecord['status']): string {
  if (status === 'conflict') return '合并冲突';
  if (status === 'merging') return '合并中';
  if (status === 'merged') return '已合并';
  if (status === 'error') return '异常';
  return '运行中';
}

export function ContextCollabPanel({ store }: { store: OsmatProductStore }) {
  const workspacePath = (
    store.selectedWorkspacePath ||
    store.activeSession?.workspacePath ||
    store.hostCapabilities.workspaceRoot ||
    ''
  ).trim();

  const [overview, setOverview] = useState<RepoCollabOverview | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [taskTitle, setTaskTitle] = useState<string>('');
  const [intentSummary, setIntentSummary] = useState<string>('');
  const [linkNodeModules, setLinkNodeModules] = useState<boolean>(true);
  const [creating, setCreating] = useState<boolean>(false);
  const [mergingId, setMergingId] = useState<string | null>(null);
  const [decisionDraft, setDecisionDraft] = useState<string>('');
  const [slotDiffs, setSlotDiffs] = useState<Record<string, WorktreeSlotDiffPayload | 'loading'>>({});
  const [liveConflictIntents, setLiveConflictIntents] = useState<Record<string, WorktreeConflictIntent[]>>({});
  const [pendingDiscardSlot, setPendingDiscardSlot] = useState<WorktreeSlotRecord | null>(null);

  const discardDialogRef = useRef<HTMLDialogElement | null>(null);
  const discardTitleId = useId();
  const reqSeqRef = useRef<number>(0);

  const refreshOverview = useCallback(async (opts?: { preserveError?: boolean }) => {
    if (store.connectionMode !== 'server-hub') {
      setOverview(null);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    if (!opts?.preserveError) setErrorMsg('');
    try {
      const qs = workspacePath ? `?workspacePath=${encodeURIComponent(workspacePath)}` : '';
      const res = await collabFetchJson<{ ok: boolean; overview?: RepoCollabOverview; error?: string }>(
        `/v1/collab/overview${qs}`,
        { method: 'GET' },
      );
      if (seq !== reqSeqRef.current) return;
      if (res.ok && res.data?.overview) {
        setOverview(res.data.overview);
      } else {
        setErrorMsg(res.data?.error || '无法加载并行协作状态');
      }
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : '请求失败');
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [store.connectionMode, workspacePath]);

  useEffect(() => {
    void refreshOverview();
  }, [refreshOverview]);

  const handleCreateSlot = async () => {
    const cleanTitle = taskTitle.trim();
    if (!cleanTitle || creating) return;
    setCreating(true);
    setErrorMsg('');
    try {
      const res = await collabFetchJson<{ ok: boolean; slot?: WorktreeSlotRecord; message?: string }>(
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
        store.pushToast(`已创建隔离槽位 ${res.data.slot.branchName}`);
        await refreshOverview();
      } else {
        setErrorMsg(res.data?.message || '创建隔离 Worktree 槽位失败');
      }
    } finally {
      setCreating(false);
    }
  };

  const handleOpenSlotChat = async (slot: WorktreeSlotRecord) => {
    await store.selectWorkspacePath(slot.worktreePath);
    await store.createNewSession({
      title: slot.taskTitle,
      workspacePath: slot.worktreePath,
    });
    store.pushToast(`已切入隔离槽位：${slot.taskTitle}`);
  };

  const handleMergeSlot = async (slot: WorktreeSlotRecord) => {
    if (mergingId) return;
    setMergingId(slot.slotId);
    setErrorMsg('');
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
            ? `已顺序合并至 ${res.data.baseBranch ?? 'main'} (${res.data.mergedCommit}) 并清理槽位`
            : '槽位无新增改动，已自动清理',
        );
        await refreshOverview();
        await store.refreshWorkspaceGit?.(slot.mainRepoPath);
      } else {
        const nextIntents = res.data?.conflictIntents;
        if (nextIntents && nextIntents.length > 0) {
          setLiveConflictIntents((prev) => ({ ...prev, [slot.slotId]: nextIntents }));
        }
        setErrorMsg(res.data?.error || '顺序合并失败，请先查看冲突文件');
        await refreshOverview({ preserveError: true });
      }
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

    const res = await collabFetchJson<{ ok: boolean; error?: string }>(
      `/v1/collab/slots/${encodeURIComponent(target.slotId)}`,
      { method: 'DELETE' },
    );
    if (res.ok) {
      setLiveConflictIntents((prev) => {
        if (!(target.slotId in prev)) return prev;
        const next = { ...prev };
        delete next[target.slotId];
        return next;
      });
      store.pushToast(`已清理槽位 ${target.taskTitle}`);
      await refreshOverview();
    } else {
      setErrorMsg(res.data?.error || '清理槽位失败');
    }
  };

  const loadSlotDiff = async (slotId: string) => {
    if (slotDiffs[slotId] === 'loading') return;
    setSlotDiffs((prev) => ({ ...prev, [slotId]: 'loading' }));
    const res = await collabFetchJson<{ ok: boolean; diff?: WorktreeSlotDiffPayload }>(
      `/v1/collab/slots/${encodeURIComponent(slotId)}/diff`,
      { method: 'GET' },
    );
    if (res.ok && res.data?.diff) {
      setSlotDiffs((prev) => ({ ...prev, [slotId]: res.data!.diff! }));
    } else {
      setSlotDiffs((prev) => {
        const next = { ...prev };
        delete next[slotId];
        return next;
      });
    }
  };

  const handleAddDecision = async () => {
    const clean = decisionDraft.trim();
    if (!clean) return;
    const res = await collabFetchJson<{ ok: boolean }>('/v1/collab/decisions', {
      method: 'POST',
      body: JSON.stringify({
        workspacePath: workspacePath || undefined,
        summary: clean,
        doNotRevert: true,
      }),
    });
    if (res.ok) {
      setDecisionDraft('');
      store.pushToast('已登记防回滚决策，后续并行任务将自动遵守');
      await refreshOverview();
    }
  };

  const handleRemoveDecision = async (decisionId: string) => {
    const res = await collabFetchJson<{ ok: boolean }>(
      `/v1/collab/decisions/${encodeURIComponent(decisionId)}`,
      { method: 'DELETE' },
    );
    if (res.ok) await refreshOverview();
  };

  if (store.connectionMode !== 'server-hub') {
    return (
      <div className="ctx-empty-box">
        <strong>并行协作仅在本地桌面或自建服务端模式可用</strong>
        <p>连接本机 Osmat Hub 后即可启用双轨 Intent-CAS 防撞锁与隔离 Git Worktree 合并台。</p>
      </div>
    );
  }

  const overlaps = overview?.overlaps ?? [];
  const slots = overview?.slots ?? [];
  const leases = overview?.leases ?? [];
  const decisions = overview?.decisions ?? [];

  return (
    <div className="ctx-panel-stack ctx-collab-stack">
      <div className="ctx-card ctx-collab-status-card">
        <div className="ctx-card-row">
          <span className="ctx-collab-head-title">
            <IconTopology size={14} />
            <strong>{overview?.isGitRepo ? `分支 ${overview.baseBranch ?? 'HEAD'}` : '非 Git 目录'}</strong>
          </span>
          <button
            type="button"
            className="ctx-host-refresh-btn"
            aria-label="刷新协作状态"
            disabled={loading}
            onClick={() => void refreshOverview()}
          >
            <IconRefresh size={13} />
          </button>
        </div>

        <div className="ctx-collab-pills">
          <span className={`ctx-collab-pill${overview?.recommendation.recommendedMode === 'isolated_worktree' ? ' is-warn' : ' is-ok'}`}>
            <IconShieldKey size={11} />
            <span>推荐：{modeLabel(overview?.recommendation.recommendedMode ?? 'scoped_shared')}</span>
          </span>
          <span className="ctx-collab-pill tabular">槽位 {slots.length}</span>
          <span className="ctx-collab-pill tabular">租约 {leases.length}</span>
          {overlaps.length > 0 ? (
            <span className="ctx-collab-pill is-danger tabular">撞车 {overlaps.length}</span>
          ) : null}
        </div>

        {overview?.recommendation.reason ? (
          <p className="ctx-collab-note">{overview.recommendation.reason}</p>
        ) : null}
      </div>

      {errorMsg ? (
        <div className="ctx-collab-alert is-danger" role="alert">
          <div className="ctx-card-row">
            <strong>协作操作提示</strong>
            <button type="button" className="remote-search-clear" aria-label="关闭提示" onClick={() => setErrorMsg('')}>
              <IconClose size={12} />
            </button>
          </div>
          <p>{errorMsg}</p>
        </div>
      ) : null}

      {overlaps.length > 0 ? (
        <section className="ctx-collab-alert is-danger" aria-label="跨工作树文件重叠预警">
          <div className="ctx-card-row">
            <strong>检测到 {overlaps.length} 处文件重叠</strong>
            <span className="ctx-collab-pill is-danger">合并前请确认</span>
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
        <section className="ctx-card ctx-collab-form" aria-label="新建隔离 Worktree 槽位">
          <div className="ctx-section-head">
            <span className="ctx-section-title">新建隔离任务槽（Worktree）</span>
          </div>
          <input
            type="text"
            className="ctx-collab-input"
            placeholder="任务名称，如：重构登录态刷新"
            aria-label="任务名称"
            value={taskTitle}
            onChange={(e) => setTaskTitle(e.target.value)}
            maxLength={120}
          />
          <input
            type="text"
            className="ctx-collab-input"
            placeholder="改动意图（可选，防其他 Agent 误回滚）"
            aria-label="改动意图（可选）"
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
              <span>复用主仓依赖</span>
            </label>
            <button
              type="button"
              className="remote-card-mini-copy ctx-collab-primary-btn"
              disabled={!taskTitle.trim() || creating}
              onClick={() => void handleCreateSlot()}
            >
              <span>{creating ? '建槽中…' : '创建隔离槽位'}</span>
            </button>
          </div>
        </section>
      ) : null}

      {slots.length > 0 ? (
        <section className="ctx-collab-group" aria-label="活跃隔离槽位与合并队列">
          <div className="ctx-section-head">
            <span className="ctx-section-title">隔离槽位与顺序合并台</span>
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
            return (
              <div key={slot.slotId} className={`ctx-card ctx-collab-slot-card${hasConflict ? ' is-conflict' : ''}`}>
                <div className="ctx-card-row">
                  <strong className="ctx-collab-slot-title">{slot.taskTitle}</strong>
                  <span className={`ctx-collab-pill${hasConflict ? ' is-danger' : ' is-ok'}`}>
                    {slotStatusLabel(slot.status)}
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
                      <span className="ctx-muted-meta">+{slot.changedFiles.length - 4} 文件</span>
                    ) : null}
                  </div>
                ) : (
                  <span className="ctx-muted-meta">尚未产生文件改动</span>
                )}
                {slot.conflictFiles && slot.conflictFiles.length > 0 ? (
                  <p className="ctx-collab-conflict-line">冲突文件：{slot.conflictFiles.join(', ')}</p>
                ) : null}
                {conflictIntents.length > 0 ? (
                  <details className="ctx-collab-details ctx-collab-intent-details" open>
                    <summary className="ctx-collab-summary">
                      <IconShieldKey size={12} />
                      <span>查看冲突意图 ({conflictIntents.length})</span>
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
                    在槽位内执行 <code>git merge {slot.baseBranch || 'main'}</code> 解决冲突后，再次点击顺序合并
                  </p>
                ) : null}

                <div className="ctx-collab-slot-actions">
                  <button
                    type="button"
                    className="remote-card-mini-copy"
                    onClick={() => void handleOpenSlotChat(slot)}
                  >
                    <span>切入对话</span>
                  </button>
                  <button
                    type="button"
                    className="remote-card-mini-copy ctx-collab-primary-btn"
                    disabled={mergingId !== null}
                    onClick={() => void handleMergeSlot(slot)}
                  >
                    <IconCheck size={12} />
                    <span>{mergingId === slot.slotId ? '合并中…' : '顺序合并'}</span>
                  </button>
                  <button
                    type="button"
                    className="remote-card-mini-copy is-danger"
                    disabled={mergingId === slot.slotId}
                    onClick={() => requestDiscardSlot(slot)}
                  >
                    <span>放弃</span>
                  </button>
                </div>

                <details
                  className="ctx-collab-details"
                  onToggle={(e) => {
                    if ((e.currentTarget as HTMLDetailsElement).open && !diffState) {
                      void loadSlotDiff(slot.slotId);
                    }
                  }}
                >
                  <summary className="ctx-collab-summary">
                    <IconLayers size={12} />
                    <span>查看 Diff 对比 ({slot.changedFiles.length})</span>
                  </summary>
                  <div className="ctx-collab-details-body">
                    {diffState === 'loading' ? (
                      <span className="ctx-muted-meta">正在计算补丁…</span>
                    ) : diffState && diffState.patch ? (
                      <ScrollableCodeRegion className="ctx-diff-pre" aria-label="协作槽位差异预览">{diffState.patch.slice(0, 12_000)}</ScrollableCodeRegion>
                    ) : (
                      <span className="ctx-muted-meta">暂无可展示的文本补丁</span>
                    )}
                  </div>
                </details>
              </div>
            );
          })}
        </section>
      ) : null}

      <section className="ctx-card ctx-collab-decisions" aria-label="防回滚架构决策账本">
        <div className="ctx-section-head">
          <span className="ctx-section-title">防回滚决策（doNotRevert）</span>
          <span className="ctx-muted-meta tabular">{decisions.length}</span>
        </div>
        <div className="ctx-collab-decision-row">
          <input
            type="text"
            className="ctx-collab-input"
            placeholder="登记不许其他 Agent 改回的约定…"
            aria-label="防回滚决策内容"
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
            <span>登记</span>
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
                  aria-label="移除决策"
                  onClick={() => void handleRemoveDecision(dec.decisionId)}
                >
                  <IconClose size={11} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <span className="ctx-muted-meta">合并槽位后会自动沉淀防回滚决策并注入后续会话。</span>
        )}
      </section>

      <dialog
        ref={discardDialogRef}
        className="ctx-collab-dialog"
        aria-labelledby={discardTitleId}
        onClose={() => void handleDiscardDialogClose()}
      >
        <h2 id={discardTitleId} className="ctx-collab-dialog-title">
          确认放弃隔离槽位？
        </h2>
        <p className="ctx-collab-dialog-body">
          将删除临时工作树并清理分支 <code>{pendingDiscardSlot?.branchName ?? ''}</code>，槽位内未合并改动不可恢复（主仓库文件与主依赖不受影响）。
        </p>
        <form method="dialog" className="ctx-collab-dialog-actions">
          <button type="submit" value="cancel" className="remote-card-mini-copy" autoFocus>
            保留槽位
          </button>
          <button type="submit" value="discard" className="remote-card-mini-copy is-danger">
            确认放弃并清理
          </button>
        </form>
      </dialog>
    </div>
  );
}

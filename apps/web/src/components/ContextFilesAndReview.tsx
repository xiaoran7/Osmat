/**
 * Osmat v2.7.6 — Right Context Sidebar Panels: Universal Multi-Agent & Git Diff Review + Workspace File Browser.
 * Supports:
 * - ALL AgentHub agents' diffs extracted from the active session (Claude, Codex, Antigravity, Gemini, OpenCode, Cursor, Qwen, Kimi, Grok, ACP, Osmat)
 * - Osmat native Myers multi-hunk FileCheckpoints (with 1-click rollback) + tool diffs
 * - Live local Git working-tree diff (`/v1/workspaces/diff`) for both Osmat & local AgentHub sessions
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import {
  extractNativeFallbackToolDiffs,
  resolveReviewGitTarget,
} from '../lib/reviewPanelHelpers';
import {
  extractSessionDiffsFromItems,
  parseAllUnifiedDiffs,
  type ParsedDiffStats,
} from '../lib/universalDiffParser';
import {
  fetchWorkspaceGitDiff,
  type WorkspaceGitDiffPayload,
} from '../lib/workspaceGitDiffClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import {
  IconLayers,
  IconRefresh,
} from './Icons';
import {
  CheckpointRollbackButton,
  useCheckpointRollbackController,
} from './CheckpointRollbackControl';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import { useCheckpointDiffs } from '../state/useCheckpointDiffs';

function statusBadgeLabel(status: string, isEn: boolean): string {
  switch (status) {
    case 'added':
      return isEn ? 'Added' : '新增';
    case 'deleted':
      return isEn ? 'Deleted' : '删除';
    case 'renamed':
      return isEn ? 'Renamed' : '重命名';
    case 'untracked':
      return isEn ? 'New' : '未跟踪';
    default:
      return isEn ? 'Modified' : '修改';
  }
}

const EMPTY_DIFFS: readonly ParsedDiffStats[] = [];

export interface ContextReviewPanelProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  active?: boolean;
  remoteSessionDiffs?: ReadonlyArray<ParsedDiffStats>;
  nativeFallbackToolDiffs?: ReadonlyArray<ParsedDiffStats>;
}

function resolveActiveRunnerForReview(
  agentHub: AgentHubGlobalStore | undefined,
): AgentHubGlobalStore['activeRunner'] {
  const session = agentHub?.activeSession ?? null;
  if (!session || !agentHub) return null;
  return agentHub.activeRunner ?? agentHub.runners.find((r) => r.id === session.runnerId) ?? null;
}

function areContextReviewPanelPropsEqual(
  prev: ContextReviewPanelProps,
  next: ContextReviewPanelProps,
): boolean {
  const prevActive = prev.active ?? true;
  const nextActive = next.active ?? true;
  if (!prevActive && !nextActive) return true;
  if (prevActive !== nextActive) return false;
  if (prev.remoteSessionDiffs !== next.remoteSessionDiffs) return false;
  if (prev.nativeFallbackToolDiffs !== next.nativeFallbackToolDiffs) return false;
  if (
    prev.store !== next.store &&
    (prev.store.connectionMode !== next.store.connectionMode ||
      prev.store.selectedWorkspacePath !== next.store.selectedWorkspacePath ||
      prev.store.activeSession !== next.store.activeSession ||
      prev.store.checkpoints !== next.store.checkpoints ||
      prev.store.hostCapabilities.workspaceRoot !== next.store.hostCapabilities.workspaceRoot ||
      prev.store.rollbackCheckpoint !== next.store.rollbackCheckpoint)
  ) {
    return false;
  }
  if (prev.agentHub === next.agentHub) return true;
  const prevSession = prev.agentHub?.activeSession ?? null;
  const nextSession = next.agentHub?.activeSession ?? null;
  if (Boolean(prevSession) !== Boolean(nextSession)) return false;
  if (prevSession && nextSession) {
    if (
      prevSession.runnerId !== nextSession.runnerId ||
      prevSession.hubSessionId !== nextSession.hubSessionId ||
      prevSession.workspacePath !== nextSession.workspacePath
    ) {
      return false;
    }
    const prevRunner = resolveActiveRunnerForReview(prev.agentHub);
    const nextRunner = resolveActiveRunnerForReview(next.agentHub);
    if ((prevRunner?.localDirect === true) !== (nextRunner?.localDirect === true)) return false;
    const wsPath = nextSession.workspacePath;
    if ((prevRunner?.workspaceLabels?.[wsPath] ?? '') !== (nextRunner?.workspaceLabels?.[wsPath] ?? '')) {
      return false;
    }
  }
  if (nextSession && next.remoteSessionDiffs === undefined && prev.agentHub?.activeItems !== next.agentHub?.activeItems) {
    return false;
  }
  return true;
}

function ContextReviewPanelImpl({
  store,
  agentHub,
  active = true,
  remoteSessionDiffs: precomputedRemoteSessionDiffs,
  nativeFallbackToolDiffs: precomputedNativeFallbackToolDiffs,
}: ContextReviewPanelProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [sourceTab, setSourceTab] = useState<'session' | 'git'>('session');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [gitLoading, setGitLoading] = useState<boolean>(false);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitDiffPayload | null>(null);
  const [gitError, setGitError] = useState<string | null>(null);
  const gitAbortRef = useRef<AbortController | null>(null);
  const gitReqSeqRef = useRef<number>(0);
  const rollback = useCheckpointRollbackController(store.rollbackCheckpoint);

  const activeRemote = agentHub?.activeSession ?? null;
  const activeRunner =
    activeRemote && agentHub
      ? (agentHub.activeRunner ?? agentHub.runners.find((r) => r.id === activeRemote.runnerId) ?? null)
      : null;

  const targetWorkspacePath = useMemo(
    () =>
      resolveReviewGitTarget({
        connectionMode: store.connectionMode,
        activeRemote,
        activeRunner,
        selectedWorkspacePath: store.selectedWorkspacePath,
        activeSessionWorkspacePath: store.activeSession?.workspacePath,
        workspaceRoot: store.hostCapabilities.workspaceRoot,
      }),
    [
      activeRemote,
      activeRunner,
      store.activeSession?.workspacePath,
      store.connectionMode,
      store.hostCapabilities.workspaceRoot,
      store.selectedWorkspacePath,
    ],
  );

  const activeSessionKey = activeRemote
    ? `rem:${activeRemote.runnerId}:${activeRemote.hubSessionId}`
    : `loc:${store.activeSession?.sessionId ?? ''}`;
  const canInspectGit = Boolean(targetWorkspacePath && store.connectionMode === 'server-hub');
  const effectiveSourceTab = canInspectGit ? sourceTab : 'session';

  const loadGitDiff = useCallback(async () => {
    gitAbortRef.current?.abort();
    const seq = ++gitReqSeqRef.current;
    if (!targetWorkspacePath || store.connectionMode !== 'server-hub') {
      gitAbortRef.current = null;
      setGitDiff(null);
      setGitError(null);
      setGitLoading(false);
      return;
    }
    const controller = new AbortController();
    gitAbortRef.current = controller;
    setGitLoading(true);
    setGitError(null);
    try {
      const outcome = await fetchWorkspaceGitDiff(targetWorkspacePath, controller.signal, isEn);
      if (controller.signal.aborted || seq !== gitReqSeqRef.current || (!outcome.ok && outcome.aborted)) return;
      if (!outcome.ok) {
        setGitDiff(null);
        setGitError(outcome.error);
        return;
      }
      setGitDiff(outcome.data);
      setGitError(null);
    } finally {
      if (!controller.signal.aborted && seq === gitReqSeqRef.current) {
        setGitLoading(false);
      }
    }
  }, [isEn, store.connectionMode, targetWorkspacePath]);

  useEffect(() => {
    gitAbortRef.current?.abort();
    gitAbortRef.current = null;
    gitReqSeqRef.current += 1;
    setExpandedId(null);
    setGitDiff(null);
    setGitError(null);
    setGitLoading(false);
  }, [activeSessionKey, targetWorkspacePath]);

  useEffect(() => {
    if (!canInspectGit) {
      setSourceTab('session');
    }
  }, [canInspectGit]);

  useEffect(() => {
    if (active && sourceTab === 'git' && canInspectGit) {
      void loadGitDiff();
    }
    return () => {
      gitAbortRef.current?.abort();
      gitAbortRef.current = null;
      gitReqSeqRef.current += 1;
    };
  }, [active, activeSessionKey, canInspectGit, loadGitDiff, sourceTab]);

  // 1. AgentHub remote session diffs (ALL agents: Claude / Codex / Antigravity / Gemini / OpenCode / Cursor / Qwen / ACP / Osmat)
  const hasActiveRemote = Boolean(activeRemote);
  const activeRemoteItems = agentHub?.activeItems;
  const fallbackRemoteSessionDiffs = useMemo<ReadonlyArray<ParsedDiffStats>>(() => {
    if (precomputedRemoteSessionDiffs !== undefined || !hasActiveRemote || !activeRemoteItems) {
      return EMPTY_DIFFS;
    }
    return extractSessionDiffsFromItems(activeRemoteItems);
  }, [activeRemoteItems, hasActiveRemote, precomputedRemoteSessionDiffs]);
  const remoteSessionDiffs = precomputedRemoteSessionDiffs ?? fallbackRemoteSessionDiffs;

  // 2. Osmat native session checkpoints + inline tool diffs
  const osmatCheckpoints = useMemo(
    () =>
      store.activeSession
        ? store.checkpoints.filter((c) => c.sessionId === store.activeSession!.sessionId)
        : store.checkpoints,
    [store.activeSession, store.checkpoints],
  );

  const diffs = useCheckpointDiffs(osmatCheckpoints, store.activeSession?.sessionId ?? '',
    !hasActiveRemote && sourceTab === 'session' && osmatCheckpoints.some(cp => cp.checkpointId === expandedId && cp.diffDeferred));

  const fallbackOsmatToolDiffs = useMemo<ReadonlyArray<ParsedDiffStats>>(() => {
    if (precomputedNativeFallbackToolDiffs !== undefined || hasActiveRemote || !store.activeSession) {
      return EMPTY_DIFFS;
    }
    return extractNativeFallbackToolDiffs(store.activeSession.entries, osmatCheckpoints);
  }, [hasActiveRemote, osmatCheckpoints, precomputedNativeFallbackToolDiffs, store.activeSession]);
  const osmatFallbackToolDiffs = precomputedNativeFallbackToolDiffs ?? fallbackOsmatToolDiffs;

  const sessionCount = hasActiveRemote
    ? remoteSessionDiffs.length
    : osmatCheckpoints.length + osmatFallbackToolDiffs.length;
  const gitFiles = gitDiff?.files ?? [];

  const sessionTotals = useMemo(() => {
    if (hasActiveRemote) {
      return {
        added: remoteSessionDiffs.reduce((s, d) => s + d.added, 0),
        removed: remoteSessionDiffs.reduce((s, d) => s + d.removed, 0),
      };
    }
    return {
      added:
        osmatCheckpoints.reduce((s, c) => s + c.additions, 0) +
        osmatFallbackToolDiffs.reduce((s, d) => s + d.added, 0),
      removed:
        osmatCheckpoints.reduce((s, c) => s + c.deletions, 0) +
        osmatFallbackToolDiffs.reduce((s, d) => s + d.removed, 0),
    };
  }, [hasActiveRemote, osmatCheckpoints, osmatFallbackToolDiffs, remoteSessionDiffs]);

  return (
    <div className="ctx-panel-stack">
      <div className="ctx-review-toolbar">
        <div className="ctx-review-tabs" role="tablist" aria-label={isEn ? 'Diff source' : '变更来源'}>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveSourceTab === 'session'}
            className={`ctx-review-tab${effectiveSourceTab === 'session' ? ' active' : ''}`}
            onClick={() => setSourceTab('session')}
          >
            <span>{isEn ? 'Session' : '会话变更'}</span>
            {sessionCount > 0 ? <span className="ctx-review-tab-count tabular">{sessionCount}</span> : null}
          </button>
          {canInspectGit ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveSourceTab === 'git'}
              className={`ctx-review-tab${effectiveSourceTab === 'git' ? ' active' : ''}`}
              onClick={() => setSourceTab('git')}
            >
              <span>{isEn ? 'Git Tree' : 'Git 工作区'}</span>
              {gitDiff?.isGitRepo && gitFiles.length > 0 ? (
                <span className="ctx-review-tab-count tabular">{gitFiles.length}</span>
              ) : null}
            </button>
          ) : null}
        </div>
        {effectiveSourceTab === 'git' && canInspectGit ? (
          <button
            type="button"
            className="ctx-host-refresh-btn"
            aria-label={isEn ? 'Refresh git diff' : '刷新 Git 变更'}
            disabled={gitLoading}
            onClick={() => void loadGitDiff()}
          >
            <IconRefresh size={13} className={gitLoading ? 'is-spinning' : undefined} />
          </button>
        ) : null}
      </div>

      {effectiveSourceTab === 'git' ? (
        gitError ? (
          <div className="ctx-empty-box" role="alert">
            <strong>{isEn ? 'Failed to load Git diff' : '无法读取 Git 变更'}</strong>
            <p>{gitError}</p>
            <div className="ctx-review-error-actions">
              <button
                type="button"
                className="remote-card-mini-copy"
                disabled={gitLoading}
                onClick={() => void loadGitDiff()}
              >
                <span>{isEn ? 'Retry' : '重试'}</span>
              </button>
            </div>
          </div>
        ) : !gitDiff ? (
          <div className="ctx-muted-meta" style={{ padding: '12px 4px' }}>
            {isEn ? 'Reading workspace Git diff…' : '正在读取工作区 Git 变更…'}
          </div>
        ) : !gitDiff.isGitRepo ? (
          <div className="ctx-empty-box">
            <strong>{isEn ? 'Not a Git workspace' : '当前目录未启用 Git 仓库'}</strong>
            <p>{isEn ? 'Switch to a Git repository workspace to inspect working-tree diffs.' : '切换到 Git 项目目录后，可在此实时查看工作区与暂存区的全部代码差异。'}</p>
          </div>
        ) : gitFiles.length === 0 ? (
          <div className="ctx-empty-box">
            <strong>{isEn ? 'Working tree is clean' : '工作区暂无未提交变更'}</strong>
            <p>
              {gitDiff.branch
                ? (isEn ? `Branch ${gitDiff.branch} has no uncommitted changes.` : `当前分支 ${gitDiff.branch} 干净，没有未提交修改。`)
                : (isEn ? 'No uncommitted changes found.' : '未检测到未提交的文件修改。')}
            </p>
          </div>
        ) : (
          <>
            <div className="ctx-review-summary-bar">
              <span className="ctx-review-summary-left">
                {gitDiff.branch ? <code className="mono">{gitDiff.branch}</code> : null}
                <span>{isEn ? `${gitFiles.length} files` : `${gitFiles.length} 个文件`}</span>
              </span>
              <span className="ah-diff-stat-pair tabular">
                {(gitDiff.totalAdded ?? 0) > 0 ? <span className="ah-diff-add">+{gitDiff.totalAdded}</span> : null}
                {(gitDiff.totalRemoved ?? 0) > 0 ? <span className="ah-diff-del">-{gitDiff.totalRemoved}</span> : null}
              </span>
            </div>
            {(gitDiff.truncatedFiles ?? 0) > 0 ? (
              <div className="ctx-review-truncation-notice">
                {isEn
                  ? `${gitDiff.truncatedFiles} more files not shown (60-file display limit)`
                  : `另有 ${gitDiff.truncatedFiles} 个文件未显示（最多展示 60 个）`}
              </div>
            ) : null}
            {gitFiles.map((file) => {
              const id = `git:${file.filePath}`;
              const open = expandedId === id;
              const parsed = open ? (parseAllUnifiedDiffs(file.patch, file.filePath)[0] ?? null) : null;
              return (
                <div key={id} className="ctx-card">
                  <div className="ctx-card-row">
                    <button
                      type="button"
                      className="ctx-file-trigger"
                      aria-expanded={open}
                      onClick={() => setExpandedId(open ? null : id)}
                    >
                      <span className={`ctx-diff-status-badge is-${file.status}`}>
                        {statusBadgeLabel(file.status, isEn)}
                      </span>
                      <span className="ctx-review-file-meta">
                        <span className="ctx-review-file-main">
                          <span className="ctx-file-name mono" title={file.filePath}>{file.filePath}</span>
                          {file.truncated ? (
                            <span className="ctx-review-truncated-tag">
                              {isEn ? 'Truncated' : '已截断'}
                            </span>
                          ) : null}
                        </span>
                        {file.oldPath ? (
                          <span className="ctx-review-old-path mono" title={file.oldPath}>
                            {isEn ? `from ${file.oldPath}` : `原路径 ${file.oldPath}`}
                          </span>
                        ) : null}
                      </span>
                    </button>
                    <span className="remote-diff-badge tabular">
                      {file.added > 0 ? <span className="diff-add">+{file.added}</span> : null}
                      {file.removed > 0 ? <span className="diff-del">-{file.removed}</span> : null}
                    </span>
                  </div>
                  {open && parsed ? (
                    <UnifiedDiffViewer
                      lines={parsed.lines}
                      patch={file.patch}
                      maxInitialLines={140}
                      isEn={isEn}
                      showCopy
                      compact
                    />
                  ) : null}
                </div>
              );
            })}
          </>
        )
      ) : activeRemote ? (
        remoteSessionDiffs.length === 0 ? (
          <div className="ctx-empty-box">
            <strong>{isEn ? 'No file changes in this session yet' : '该会话暂无文件修改记录'}</strong>
            <p>
              {isEn
                ? 'Edits from Claude Code, Codex, Antigravity, Gemini, OpenCode, Cursor, ACP and Osmat appear here automatically.'
                : '当 Claude Code、Codex、Antigravity、Gemini、OpenCode、Cursor 等任意 Agent 编辑或新建文件时，这里会自动聚合变更对比。'}
            </p>
          </div>
        ) : (
          <>
            <div className="ctx-review-summary-bar">
              <span className="ctx-review-summary-left">
                <span>{isEn ? `${remoteSessionDiffs.length} files changed` : `共修改 ${remoteSessionDiffs.length} 个文件`}</span>
              </span>
              <span className="ah-diff-stat-pair tabular">
                {sessionTotals.added > 0 ? <span className="ah-diff-add">+{sessionTotals.added}</span> : null}
                {sessionTotals.removed > 0 ? <span className="ah-diff-del">-{sessionTotals.removed}</span> : null}
              </span>
            </div>
            {remoteSessionDiffs.map((diff) => {
              const id = `rem:${diff.filePath}`;
              const open = expandedId === id;
              return (
                <div key={id} className="ctx-card">
                  <div className="ctx-card-row">
                    <button
                      type="button"
                      className="ctx-file-trigger"
                      onClick={() => setExpandedId(open ? null : id)}
                    >
                      <span className={`ctx-diff-status-badge is-${diff.status}`}>
                        {statusBadgeLabel(diff.status, isEn)}
                      </span>
                      <span className="ctx-file-name mono" title={diff.filePath}>{diff.filePath}</span>
                    </button>
                    <span className="remote-diff-badge tabular">
                      {diff.added > 0 ? <span className="diff-add">+{diff.added}</span> : null}
                      {diff.removed > 0 ? <span className="diff-del">-{diff.removed}</span> : null}
                    </span>
                  </div>
                  {open ? (
                    <UnifiedDiffViewer
                      lines={diff.lines}
                      patch={diff.patch}
                      maxInitialLines={140}
                      isEn={isEn}
                      showCopy
                      compact
                    />
                  ) : null}
                </div>
              );
            })}
          </>
        )
      ) : osmatCheckpoints.length === 0 && osmatFallbackToolDiffs.length === 0 ? (
        <div className="ctx-empty-box">
          <strong>{isEn ? 'No file changes recorded' : '暂无文件修改记录'}</strong>
          <p>
            {isEn
              ? 'When Osmat creates or edits workspace files, multi-hunk diffs and 1-click rollback appear here automatically.'
              : '当智能体创建或修改工作区文件时，这里会自动记录精确差异对比，并支持随时一键恢复。'}
          </p>
        </div>
      ) : (
        <>
          <div className="ctx-review-summary-bar">
            <span className="ctx-review-summary-left">
              <span>{isEn ? `${sessionCount} changes` : `共 ${sessionCount} 项变更`}</span>
            </span>
            <span className="ah-diff-stat-pair tabular">
              {sessionTotals.added > 0 ? <span className="ah-diff-add">+{sessionTotals.added}</span> : null}
              {sessionTotals.removed > 0 ? <span className="ah-diff-del">-{sessionTotals.removed}</span> : null}
            </span>
          </div>
          {osmatCheckpoints.map((cp) => {
            const open = expandedId === cp.checkpointId;
            const patch = diffs.patch(cp);
            const parsed = open && patch ? (parseAllUnifiedDiffs(patch, cp.filePath)[0] ?? null) : null;
            return (
              <div key={cp.checkpointId} className="ctx-card">
                <div className="ctx-card-row">
                  <button
                    type="button"
                    className="ctx-file-trigger"
                    onClick={() => setExpandedId(open ? null : cp.checkpointId)}
                  >
                    <IconLayers size={14} />
                    <span className="ctx-file-name mono" title={cp.filePath}>{cp.filePath}</span>
                  </button>
                  <span className="remote-diff-badge tabular">
                    {cp.additions > 0 ? <span className="diff-add">+{cp.additions}</span> : null}
                    {cp.deletions > 0 ? <span className="diff-del">-{cp.deletions}</span> : null}
                  </span>
                </div>
                <div className="ctx-card-actions">
                  <span className="ctx-muted-meta">
                    {cp.rolledBack
                      ? (isEn ? 'Restored' : '已恢复原状')
                      : new Date(cp.createdAt).toLocaleTimeString(isEn ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' })}
                  </span>
                  <div style={{ display: 'inline-flex', gap: 6 }}>
                    <button
                      type="button"
                      className="remote-card-mini-copy"
                      onClick={() => setExpandedId(open ? null : cp.checkpointId)}
                    >
                      <span>{open ? (isEn ? 'Hide diff' : '收起对比') : (isEn ? 'View diff' : '查看对比')}</span>
                    </button>
                    <CheckpointRollbackButton
                      checkpointId={cp.checkpointId}
                      rolledBack={cp.rolledBack}
                      confirming={rollback.isConfirming(cp.checkpointId)}
                      busy={rollback.isBusy(cp.checkpointId)}
                      isEn={isEn}
                      variant="sidebar"
                      hideWhenRestored
                      onRequestConfirm={rollback.requestConfirm}
                      onCancelConfirm={rollback.cancelConfirm}
                      onConfirmRollback={(id) => { void rollback.confirmRollback(id); }}
                    />
                  </div>
                </div>
                {open && parsed ? (
                  <UnifiedDiffViewer
                    lines={parsed.lines}
                    patch={patch}
                    maxInitialLines={140}
                    isEn={isEn}
                    showCopy
                    compact
                  />
                ) : open && cp.diffDeferred && !patch ? (
                  diffs.loading ? <span role="status">{isEn ? 'Loading diff…' : '正在加载差异…'}</span> :
                    <button type="button" className="btn btn-compact" onClick={diffs.retry}>
                      {isEn ? 'Diff unavailable. Retry' : '差异加载失败，点击重试'}
                    </button>
                ) : null}
              </div>
            );
          })}
          {osmatFallbackToolDiffs.map((diff) => {
            const id = `loc:${diff.filePath}`;
            const open = expandedId === id;
            return (
              <div key={id} className="ctx-card">
                <div className="ctx-card-row">
                  <button
                    type="button"
                    className="ctx-file-trigger"
                    onClick={() => setExpandedId(open ? null : id)}
                  >
                    <span className={`ctx-diff-status-badge is-${diff.status}`}>
                      {statusBadgeLabel(diff.status, isEn)}
                    </span>
                    <span className="ctx-file-name mono" title={diff.filePath}>{diff.filePath}</span>
                  </button>
                  <span className="remote-diff-badge tabular">
                    {diff.added > 0 ? <span className="diff-add">+{diff.added}</span> : null}
                    {diff.removed > 0 ? <span className="diff-del">-{diff.removed}</span> : null}
                  </span>
                </div>
                {open ? (
                  <UnifiedDiffViewer
                    lines={diff.lines}
                    patch={diff.patch}
                    maxInitialLines={140}
                    isEn={isEn}
                    showCopy
                    compact
                  />
                ) : null}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

export const ContextReviewPanel = memo(ContextReviewPanelImpl, areContextReviewPanelPropsEqual);

export { ContextWorkspaceFilesPanel } from './ContextWorkspaceFilesPanel';

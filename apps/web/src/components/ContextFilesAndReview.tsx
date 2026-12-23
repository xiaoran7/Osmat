/**
 * Osmat v2.7.6 — Right Context Sidebar Panels: Universal Multi-Agent & Git Diff Review + Workspace File Browser.
 * Supports:
 * - ALL AgentHub agents' diffs extracted from the active session (Claude, Codex, Antigravity, Gemini, OpenCode, Cursor, Qwen, Kimi, Grok, ACP, Osmat)
 * - Osmat native Myers multi-hunk FileCheckpoints (with 1-click rollback) + tool diffs
 * - Live local Git working-tree diff (`/v1/workspaces/diff`) for both Osmat & local AgentHub sessions
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkspaceTreeFileItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { registerOverlayBackHandler } from './Primitives';
import { fetchSessionFiles, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import {
  isOpaqueWorkspaceId,
  normalizeReadableWorkspacePath,
} from '../lib/agenthubWorkspaceFormat';
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  extractSessionDiffsFromItems,
  parseAllUnifiedDiffs,
  type ParsedDiffStats,
} from '../lib/universalDiffParser';
import {
  fetchWorkspaceGitDiff,
  type WorkspaceGitDiffPayload,
} from '../lib/workspaceGitDiffClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import {
  IconChevronRight,
  IconClose,
  IconFileText,
  IconLayers,
  IconRefresh,
  IconSend,
} from './Icons';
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

export function ContextReviewPanel({
  store,
  agentHub,
}: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [sourceTab, setSourceTab] = useState<'session' | 'git'>('session');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [gitLoading, setGitLoading] = useState<boolean>(false);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitDiffPayload | null>(null);
  const [gitError, setGitError] = useState<string | null>(null);
  const gitAbortRef = useRef<AbortController | null>(null);
  const gitReqSeqRef = useRef<number>(0);

  const activeRemote = agentHub?.activeSession ?? null;
  const activeRunner =
    activeRemote && agentHub
      ? (agentHub.activeRunner ?? agentHub.runners.find((r) => r.id === activeRemote.runnerId) ?? null)
      : null;

  const targetWorkspacePath = useMemo(() => {
    if (activeRemote) {
      if (activeRunner && activeRunner.localDirect === false) return '';
      const mapped = activeRunner?.workspaceLabels?.[activeRemote.workspacePath] || activeRemote.workspacePath || '';
      const norm = normalizeReadableWorkspacePath(mapped);
      return norm && !isOpaqueWorkspaceId(norm) && norm !== '.' ? norm : '';
    }
    return (
      store.selectedWorkspacePath ||
      store.activeSession?.workspacePath ||
      store.hostCapabilities.workspaceRoot ||
      ''
    ).trim();
  }, [activeRemote, activeRunner, store.activeSession?.workspacePath, store.hostCapabilities.workspaceRoot, store.selectedWorkspacePath]);

  const activeSessionKey = activeRemote
    ? `rem:${activeRemote.runnerId}:${activeRemote.hubSessionId}`
    : `loc:${store.activeSession?.sessionId ?? ''}`;
  const canInspectGit = Boolean(targetWorkspacePath && store.connectionMode !== 'android-standalone');

  const loadGitDiff = useCallback(async () => {
    gitAbortRef.current?.abort();
    const seq = ++gitReqSeqRef.current;
    if (!targetWorkspacePath || store.connectionMode === 'android-standalone') {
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
    if (sourceTab === 'git' && canInspectGit) {
      void loadGitDiff();
    }
    return () => {
      gitAbortRef.current?.abort();
      gitAbortRef.current = null;
      gitReqSeqRef.current += 1;
    };
  }, [activeSessionKey, canInspectGit, loadGitDiff, sourceTab]);

  // 1. AgentHub remote session diffs (ALL agents: Claude / Codex / Antigravity / Gemini / OpenCode / Cursor / Qwen / ACP / Osmat)
  const remoteSessionDiffs = useMemo<ParsedDiffStats[]>(() => {
    if (!activeRemote || !agentHub) return [];
    return extractSessionDiffsFromItems(agentHub.activeItems);
  }, [activeRemote, agentHub]);

  // 2. Osmat native session checkpoints + inline tool diffs
  const osmatCheckpoints = useMemo(
    () =>
      store.activeSession
        ? store.checkpoints.filter((c) => c.sessionId === store.activeSession!.sessionId)
        : store.checkpoints,
    [store.activeSession, store.checkpoints],
  );

  const diffs = useCheckpointDiffs(osmatCheckpoints, store.activeSession?.sessionId ?? '',
    !activeRemote && sourceTab === 'session' && osmatCheckpoints.some(cp => cp.checkpointId === expandedId && cp.diffDeferred));

  const osmatFallbackToolDiffs = useMemo<ParsedDiffStats[]>(() => {
    if (activeRemote || !store.activeSession) return [];
    const checkpointPaths = new Set(osmatCheckpoints.map((c) => c.filePath.replace(/\\/g, '/').toLowerCase()));
    const extra: ParsedDiffStats[] = [];
    for (const entry of store.activeSession.entries) {
      if (entry.kind !== 'tool_call' && entry.kind !== 'tool_result') continue;
      const res = extractAllToolDiffs({
        title: entry.toolName ?? entry.title,
        rawInput: entry.toolInput,
        output: entry.content,
        diffStat: entry.diffStat,
      });
      if (!res) continue;
      for (const d of res.diffs) {
        if (!checkpointPaths.has(d.filePath.replace(/\\/g, '/').toLowerCase())) {
          extra.push(d);
        }
      }
    }
    return aggregateFileDiffs(extra);
  }, [activeRemote, osmatCheckpoints, store.activeSession]);

  const sessionCount = activeRemote
    ? remoteSessionDiffs.length
    : osmatCheckpoints.length + osmatFallbackToolDiffs.length;
  const gitFiles = gitDiff?.files ?? [];

  const sessionTotals = useMemo(() => {
    if (activeRemote) {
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
  }, [activeRemote, osmatCheckpoints, osmatFallbackToolDiffs, remoteSessionDiffs]);

  return (
    <div className="ctx-panel-stack">
      <div className="ctx-review-toolbar">
        <div className="ctx-review-tabs" role="tablist" aria-label={isEn ? 'Diff source' : '变更来源'}>
          <button
            type="button"
            role="tab"
            aria-selected={sourceTab === 'session'}
            className={`ctx-review-tab${sourceTab === 'session' ? ' active' : ''}`}
            onClick={() => setSourceTab('session')}
          >
            <span>{isEn ? 'Session' : '会话变更'}</span>
            {sessionCount > 0 ? <span className="ctx-review-tab-count tabular">{sessionCount}</span> : null}
          </button>
          {canInspectGit ? (
            <button
              type="button"
              role="tab"
              aria-selected={sourceTab === 'git'}
              className={`ctx-review-tab${sourceTab === 'git' ? ' active' : ''}`}
              onClick={() => setSourceTab('git')}
            >
              <span>{isEn ? 'Git Tree' : 'Git 工作区'}</span>
              {gitDiff?.isGitRepo && gitFiles.length > 0 ? (
                <span className="ctx-review-tab-count tabular">{gitFiles.length}</span>
              ) : null}
            </button>
          ) : null}
        </div>
        {sourceTab === 'git' && canInspectGit ? (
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

      {sourceTab === 'git' ? (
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
                    {!cp.rolledBack ? (
                      <button
                        type="button"
                        className="remote-card-mini-copy"
                        onClick={() => void store.rollbackCheckpoint(cp.checkpointId)}
                      >
                        <span>{isEn ? 'Rollback' : '恢复原文件'}</span>
                      </button>
                    ) : null}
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

export function ContextWorkspaceFilesPanel({
  store,
  dovetPlugin,
  remote,
  workspaceName,
  refresh,
}: {
  store: OsmatProductStore;
  dovetPlugin?: DovetPluginStore;
  remote?: RemoteSessionInfo | null;
  workspaceName?: string;
  refresh?: number;
}) {
  const [subPath, setSubPath] = useState<string>('');
  const [files, setFiles] = useState<Omit<WorkspaceTreeFileItem, 'updatedAt'>[]>([]);
  const [error, setError] = useState('');
  const [truncated, setTruncated] = useState(false);
  const previewRequest = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [preview, setPreview] = useState<{ path: string; content: string; truncated: boolean } | null>(null);
  const { listWorkspaceTree, selectedWorkspacePath } = store;
  const runnerId = remote?.runnerId;
  const hubSessionId = remote?.hubSessionId;
  const isRemote = Boolean(remote);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError('');
    setPreview(null);
    setTruncated(false);
    const load = async () => {
      if (!isRemote) {
        const items = await listWorkspaceTree(subPath || undefined, {
          onTruncated: (isTruncated) => {
            if (!signal.aborted) setTruncated(isTruncated);
          },
        });
        if (!signal.aborted) setFiles(items);
        return;
      }
      if (!runnerId || !hubSessionId) throw new Error('远端会话尚未连接');
      const listing = await fetchSessionFiles(runnerId, hubSessionId, 'list', subPath, signal);
      if (!Array.isArray(listing.entries)) throw new Error('工作站未返回目录列表');
      if (!signal.aborted) {
        setFiles(listing.entries);
        setTruncated(listing.truncated);
      }
    };
    void load().catch(err => {
      if (!signal.aborted) setError(err instanceof Error ? err.message : '无法读取目录');
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => {
      controller.abort();
      previewRequest.current?.abort();
    };
  }, [isRemote, runnerId, hubSessionId, listWorkspaceTree, selectedWorkspacePath, subPath, refresh]);

  const openFile = async (path: string) => {
    previewRequest.current?.abort();
    const request = new AbortController();
    previewRequest.current = request;
    setPreview(null);
    try {
      if (isRemote) {
        if (!runnerId || !hubSessionId) throw new Error('远端会话尚未连接');
        const result = await fetchSessionFiles(runnerId, hubSessionId, 'read', path, request.signal);
        if (typeof result.content !== 'string') throw new Error('工作站未返回文件内容');
        if (!request.signal.aborted) setPreview({ path, content: result.content, truncated: result.truncated });
      } else {
        const result = await store.readWorkspaceFile(path);
        if (!result.ok) throw new Error(result.content);
        if (!request.signal.aborted) setPreview(result);
      }
    } catch (err) {
      if (!request.signal.aborted) store.pushToast(err instanceof Error ? err.message : '无法读取文件');
    }
  };

  const goParent = () => {
    previewRequest.current?.abort();
    if (preview) {
      setPreview(null);
      return;
    }
    const parts = subPath.split(/[\\/]/).filter(Boolean);
    parts.pop();
    setSubPath(parts.join('/'));
  };
  useEffect(() => {
    if (store.rightSidebarOpen && store.rightSidebarTab === 'files' && !store.settingsOpen && (preview || subPath)) {
      return registerOverlayBackHandler(goParent);
    }
  }, [store.rightSidebarOpen, store.rightSidebarTab, store.settingsOpen, preview, subPath]);

  return (
    <div className="ctx-panel-stack">
      <div className="ctx-path-bar">
        <span className="ctx-path-text" title={remote ? workspaceName : selectedWorkspacePath || store.hostCapabilities.workspaceRoot}>
          {workspaceName || '当前目录'}
          {subPath ? ` / ${subPath}` : ''}
        </span>
        {subPath || preview ? (
          <button type="button" className="remote-card-mini-copy" onClick={goParent}>
            <span>上一级</span>
          </button>
        ) : null}
      </div>

      {preview ? (
        <div className="ctx-card">
          <div className="ctx-card-row">
            <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {preview.path}
            </strong>
            <div style={{ display: 'inline-flex', gap: 6, flexShrink: 0 }}>
              {dovetPlugin?.config.enabled ? (
                <button
                  type="button"
                  className="remote-card-mini-copy"
                  disabled={dovetPlugin.sending}
                  onClick={() => void dovetPlugin.deliverFile(preview.path, { workspacePath: store.selectedWorkspacePath || undefined })}
                >
                  <IconSend size={11} />
                  <span>发到 Dovet</span>
                </button>
              ) : null}
              {!isRemote ? <button
                type="button"
                className="remote-card-mini-copy"
                onClick={() => {
                  store.addQuote(preview.path, preview.content.slice(0, 1200));
                  store.pushToast(`已引用 ${preview.path}`);
                }}
              >
                <span>引用到对话</span>
              </button> : null}
              <button type="button" className="remote-search-clear" onClick={() => setPreview(null)} aria-label="关闭文件预览">
                <IconClose size={12} />
              </button>
            </div>
          </div>
          <pre className="ctx-file-preview">{preview.content}</pre>
          {preview.truncated ? <span className="ctx-muted-meta">文件较大，仅显示开头部分</span> : null}
        </div>
      ) : null}

      {loading ? (
        <div className="ctx-muted-meta" style={{ padding: '12px 4px' }}>正在读取目录…</div>
      ) : error ? (
        <div className="ctx-empty-box" role="alert"><strong>{error}</strong></div>
      ) : files.length === 0 ? (
        <div className="ctx-empty-box">
          <strong>当前目录为空</strong>
          <p>{isRemote ? '工作站中没有可显示的文件。' : '可在对话输入框下方切换其他项目文件夹。'}</p>
        </div>
      ) : (
        <div className="ctx-file-list">
          {files.map((item) => (
            <div key={item.path} className="ctx-file-item" style={{ cursor: 'default' }}>
              <button
                type="button"
                className="ctx-file-trigger"
                style={{ flex: 1 }}
                onClick={() => {
                  if (item.isDir) {
                    setPreview(null);
                    setSubPath(item.path);
                  } else {
                    void openFile(item.path);
                  }
                }}
              >
                <span className="ctx-file-item-left">
                  {item.isDir ? (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                    </svg>
                  ) : (
                    <IconFileText size={14} />
                  )}
                  <span className="ctx-file-name">{item.name}</span>
                </span>
                <span className="ctx-muted-meta tabular" style={{ flexShrink: 0 }}>
                  {item.isDir ? <IconChevronRight size={13} /> : `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`}
                </span>
              </button>
              {!item.isDir && dovetPlugin?.config.enabled ? (
                <button
                  type="button"
                  className="remote-card-mini-copy"
                  style={{ flexShrink: 0 }}
                  title="直接交付到 Dovet"
                  disabled={dovetPlugin.sending}
                  onClick={() => {
                    void dovetPlugin.deliverFile(item.path, { workspacePath: store.selectedWorkspacePath || undefined });
                  }}
                >
                  <IconSend size={11} />
                  <span>Dovet</span>
                </button>
              ) : null}
            </div>
          ))}
          {truncated ? <span className="ctx-muted-meta">目录较大，仅显示部分文件</span> : null}
        </div>
      )}
    </div>
  );
}

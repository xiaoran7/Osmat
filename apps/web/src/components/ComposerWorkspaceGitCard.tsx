/**
 * Compact Git status card sub-view extracted from `ComposerWorkspaceMenu.tsx`.
 * Author: Tanner
 */
import type { WorkspaceDirectoryEntry } from '@osmat/protocol';
import { IconBranch, IconFileText, IconLayers, IconRefresh } from './Icons';

export interface ComposerWorkspaceGitCardProps {
  workspace: WorkspaceDirectoryEntry | null;
  fallbackLabel: string;
  fallbackBranch: string | null;
  dirtyCount: number | null;
  isEn: boolean;
  canRefresh: boolean;
  refreshing: boolean;
  error?: string | null;
  tabReviewLabel: string;
  tabFilesLabel: string;
  onRefresh: () => void;
  onOpenSidebar: (panel: 'review' | 'files') => void;
}

export function ComposerWorkspaceGitCard({
  workspace,
  fallbackLabel,
  fallbackBranch,
  dirtyCount,
  isEn,
  canRefresh,
  refreshing,
  error,
  tabReviewLabel,
  tabFilesLabel,
  onRefresh,
  onOpenSidebar,
}: ComposerWorkspaceGitCardProps) {
  const isNonGit = workspace?.isGitRepo === false;
  const resolvedBranch = isNonGit ? null : (workspace?.gitBranch || fallbackBranch || null);
  const resolvedDirtyCount = isNonGit ? null : dirtyCount;
  const hasGitData =
    !isNonGit &&
    Boolean(
      resolvedBranch ||
      resolvedDirtyCount !== null ||
      workspace?.gitAhead ||
      workspace?.gitBehind ||
      workspace?.gitLastCommitSubject,
    );

  return (
    <div className="composer-ws-git-card">
      <div className="composer-ws-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <IconBranch size={14} />
          <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {(!isNonGit && workspace?.gitRepoName) || fallbackLabel || 'Git'}
          </strong>
        </span>
        <button
          type="button"
          className="remote-card-mini-copy"
          disabled={refreshing || !canRefresh}
          onClick={onRefresh}
        >
          <IconRefresh size={12} className={refreshing ? 'is-spinning' : undefined} />
          <span>{refreshing ? (isEn ? 'Refreshing…' : '刷新中…') : (isEn ? 'Refresh' : '刷新')}</span>
        </button>
      </div>
      {error ? (
        <div role="alert" className="composer-ws-browse-error">
          <span className="composer-ws-browse-error-text">{error}</span>
          <button
            type="button"
            className="remote-card-mini-copy"
            disabled={refreshing || !canRefresh}
            onClick={onRefresh}
          >
            <IconRefresh size={12} className={refreshing ? 'is-spinning' : undefined} />
            <span>{isEn ? 'Retry' : '重试'}</span>
          </button>
        </div>
      ) : null}
      <div className="composer-ws-git-meta">
        {isNonGit ? (
          <div className="composer-ws-git-row">
            <span className="muted-text">{isEn ? 'Status' : '仓库状态'}</span>
            <span>{isEn ? 'Not a Git repository' : '当前目录不是 Git 仓库'}</span>
          </div>
        ) : !hasGitData ? (
          <div className="composer-ws-git-row">
            <span className="muted-text">{isEn ? 'Status' : '仓库状态'}</span>
            <span>{isEn ? 'Git status unavailable' : '暂未获取到 Git 状态'}</span>
          </div>
        ) : (
          <>
            <div className="composer-ws-git-row">
              <span className="muted-text">{isEn ? 'Branch' : '当前分支'}</span>
              <span className="mono" style={{ fontWeight: 600 }}>
                {resolvedBranch ?? (isEn ? 'Unavailable' : '未知')}
              </span>
            </div>
            <div className="composer-ws-git-row">
              <span className="muted-text">{isEn ? 'Working tree' : '工作区状态'}</span>
              <span className="tabular">
                {resolvedDirtyCount === null
                  ? (isEn ? 'Unavailable' : '未知')
                  : resolvedDirtyCount > 0
                    ? (isEn ? `${resolvedDirtyCount} changed` : `${resolvedDirtyCount} 处未提交改动`)
                    : (isEn ? 'Clean' : '工作区干净')}
              </span>
            </div>
            {(workspace?.gitAhead || workspace?.gitBehind) ? (
              <div className="composer-ws-git-row">
                <span className="muted-text">{isEn ? 'Sync' : '远端同步'}</span>
                <span className="mono tabular">
                  {workspace?.gitAhead ? `↑${workspace.gitAhead}` : ''}
                  {workspace?.gitAhead && workspace?.gitBehind ? ' · ' : ''}
                  {workspace?.gitBehind ? `↓${workspace.gitBehind}` : ''}
                </span>
              </div>
            ) : null}
            {workspace?.gitLastCommitSubject ? (
              <div className="composer-ws-git-commit" title={workspace.gitLastCommitSubject}>
                <span className="mono composer-ws-git-sha">{workspace.gitLastCommitHash}</span>
                <span className="composer-ws-git-subj">{workspace.gitLastCommitSubject}</span>
              </div>
            ) : null}
          </>
        )}
      </div>
      <div className="composer-ws-footer">
        {(['review', 'files'] as const).map((panel) => (
          <button
            key={panel}
            type="button"
            className="composer-ws-footer-btn"
            onClick={() => onOpenSidebar(panel)}
          >
            {panel === 'review' ? <IconLayers size={14} /> : <IconFileText size={14} />}
            <span>{panel === 'review' ? tabReviewLabel : tabFilesLabel}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

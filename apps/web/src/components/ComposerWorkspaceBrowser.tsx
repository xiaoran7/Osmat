/**
 * Local Folder Browser Sub-Panel (`ComposerWorkspaceBrowser.tsx`).
 * Extracted from `ComposerWorkspaceMenu.tsx` with per-effect AbortController cancellation,
 * stable loading feedback, preserved entries on error, inline Retry, and independent parent navigation.
 * Author: Tanner
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WorkspaceBrowseResult } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { confirmWorkspaceSelection } from './composerWorkspaceSelection';
import { IconBranch, IconChevronRight, IconFolder, IconRefresh } from './Icons';

export interface ComposerWorkspaceBrowserProps {
  initialPath?: string;
  activeSessionId?: string;
  browseWorkspaceDir: (path?: string, signal?: AbortSignal) => Promise<WorkspaceBrowseResult>;
  selectWorkspacePath: (path: string, signal?: AbortSignal) => Promise<{ ok: boolean; error?: string }>;
  onBack: () => void;
  onClearRemoteTarget?: () => void;
  onClose: () => void;
}

export function ComposerWorkspaceBrowser({
  initialPath,
  activeSessionId,
  browseWorkspaceDir,
  selectWorkspacePath,
  onBack,
  onClearRemoteTarget,
  onClose,
}: ComposerWorkspaceBrowserProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;

  const [browseState, setBrowseState] = useState<WorkspaceBrowseResult | null>(null);
  const [browsePath, setBrowsePath] = useState<string | undefined>(initialPath || undefined);
  const [browseLoading, setBrowseLoading] = useState<boolean>(true);
  const [browseError, setBrowseError] = useState<string>('');
  const [retryCount, setRetryCount] = useState<number>(0);
  const [customPathInput, setCustomPathInput] = useState<string>(initialPath || '');
  const [submittingCustomPath, setSubmittingCustomPath] = useState<boolean>(false);
  const [customPathError, setCustomPathError] = useState<string>('');

  const customPathDirtyRef = useRef(false);
  const imeGuard = useImeCompositionGuard({ scopeKey: 'browse' });
  const submission = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    setSubmittingCustomPath(false);
    return () => {
      submission.current?.abort();
      submission.current = null;
    };
  }, [browsePath, activeSessionId]);

  useEffect(() => {
    const controller = new AbortController();
    setBrowseLoading(true);
    setBrowseError('');
    void browseWorkspaceDir(browsePath, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setBrowseLoading(false);
        if (res.ok) {
          setBrowseState(res);
          setBrowseError('');
          if (res.currentPath && !customPathDirtyRef.current) {
            setCustomPathInput(res.currentPath);
          }
          return;
        }
        const fallbackMsg = isEnRef.current
          ? 'Failed to read folder. Please try again.'
          : '目录读取失败，请重试';
        setBrowseError(res.message?.trim() || fallbackMsg);
        setBrowseState((prev) => ({
          ...res,
          parentPath: res.parentPath ?? prev?.parentPath ?? null,
          roots: prev?.roots && prev.roots.length > 0 ? prev.roots : (res.roots ?? []),
          entries: prev && prev.entries.length > 0 ? prev.entries : res.entries,
        }));
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setBrowseLoading(false);
        setBrowseError(
          isEnRef.current
            ? 'Failed to read folder. Please try again.'
            : '目录读取失败，请重试',
        );
      });
    return () => {
      controller.abort();
    };
  }, [browsePath, retryCount, browseWorkspaceDir]);

  const navigateBrowseDir = (targetPath?: string) => {
    customPathDirtyRef.current = false;
    setCustomPathError('');
    setBrowseError('');
    if (targetPath) setCustomPathInput(targetPath);
    if (targetPath === browsePath) {
      setRetryCount((c) => c + 1);
    } else {
      setBrowsePath(targetPath);
    }
  };

  const handleConfirmCustomPath = async () => {
    imeGuard.reset();
    const target = customPathInput.trim();
    if (!target || submission.current) return;
    const request = new AbortController();
    submission.current = request;
    setSubmittingCustomPath(true);
    setCustomPathError('');
    try {
      const res = await confirmWorkspaceSelection({
        path: target,
        selectWorkspacePath,
        onClearRemoteTarget,
        onClose,
        signal: request.signal,
      });
      if (request.signal.aborted) return;
      if (!res.ok) setCustomPathError(res.error ?? '');
    } finally {
      if (!request.signal.aborted && submission.current === request) {
        submission.current = null;
        setSubmittingCustomPath(false);
      }
    }
  };

  const roots = browseState?.roots ?? [];
  const parentPath = browseState?.parentPath ?? null;
  const entries = browseState?.entries ?? [];

  return (
    <div className="composer-ws-browser">
      <div className="composer-ws-head">
        <span className="composer-ws-head-title">
          <strong>{t.browseFolders}</strong>
          {browseLoading && entries.length > 0 ? (
            <span className="composer-ws-loading-inline" role="status">
              <IconRefresh size={12} className="is-spinning" />
              <span>{isEn ? 'Loading…' : '读取中…'}</span>
            </span>
          ) : null}
        </span>
        <button type="button" className="remote-card-mini-copy" onClick={onBack}>
          <span>{t.backToList}</span>
        </button>
      </div>
      {roots.length > 0 || parentPath ? (
        <div className="composer-ws-roots">
          {roots.map((r) => (
            <button key={r} type="button" className="remote-card-mini-copy" onClick={() => navigateBrowseDir(r)}>
              <span>{r}</span>
            </button>
          ))}
          {parentPath ? (
            <button type="button" className="remote-card-mini-copy" onClick={() => navigateBrowseDir(parentPath)}>
              <span>{t.parentDir}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="composer-ws-input-row">
        <input
          type="text"
          value={customPathInput}
          disabled={submittingCustomPath}
          onChange={(e) => {
            customPathDirtyRef.current = true;
            setCustomPathError('');
            setCustomPathInput(e.target.value);
          }}
          {...imeGuard.inputProps}
          onKeyDown={(e) => {
            if (imeGuard.isComposingKeyEvent(e)) return;
            if (e.key === 'Enter' && customPathInput.trim()) {
              e.preventDefault();
              void handleConfirmCustomPath();
            }
          }}
          placeholder={isEn ? 'Folder path (auto-created if missing)…' : '输入或选择文件夹路径（不存在将自动创建）…'}
          aria-label={t.pickWorkspace}
        />
        <button
          type="button"
          className="btn btn-compact btn-primary"
          style={{ minHeight: 34, padding: '0 12px' }}
          disabled={submittingCustomPath || !customPathInput.trim()}
          onClick={() => void handleConfirmCustomPath()}
        >
          {submittingCustomPath ? (isEn ? 'Saving…' : '处理中…') : t.confirmBtn}
        </button>
      </div>
      {browseError ? (
        <div role="alert" className="composer-ws-browse-error">
          <span className="composer-ws-browse-error-text">{browseError}</span>
          <button
            type="button"
            className="remote-card-mini-copy"
            disabled={browseLoading}
            onClick={() => setRetryCount((c) => c + 1)}
          >
            <IconRefresh size={12} className={browseLoading ? 'is-spinning' : undefined} />
            <span>{t.runErrorRetryAction}</span>
          </button>
        </div>
      ) : null}
      {customPathError ? (
        <div role="alert" className="composer-ws-browse-error">
          <span className="composer-ws-browse-error-text">{customPathError}</span>
        </div>
      ) : null}
      <div
        className={`composer-ws-dirs${browseLoading && entries.length > 0 ? ' is-loading' : ''}`}
        aria-busy={browseLoading}
      >
        {browseLoading && entries.length === 0 ? (
          <div className="composer-ws-loading" role="status">
            <IconRefresh size={13} className="is-spinning" />
            <span>{isEn ? 'Loading folders…' : '正在读取目录…'}</span>
          </div>
        ) : entries.length === 0 && !browseError ? (
          <div className="composer-ws-loading">
            <span>{isEn ? 'No subfolders in this directory.' : '此目录下暂无子文件夹'}</span>
          </div>
        ) : (
          entries.map((dir) => (
            <button
              key={dir.path}
              type="button"
              className="composer-ws-dir-row"
              onClick={() => navigateBrowseDir(dir.path)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <IconFolder size={14} style={{ flexShrink: 0, opacity: 0.72 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dir.name}</span>
                {dir.isGitRepo ? (
                  <span className="composer-ws-git-tag">
                    <IconBranch size={10} />
                    <span>git</span>
                  </span>
                ) : null}
              </span>
              <IconChevronRight size={13} />
            </button>
          ))
        )}
      </div>
    </div>
  );
}

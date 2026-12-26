/**
 * Workspace File Tree & Preview Panel (`ContextWorkspaceFilesPanel.tsx`).
 * Extracted from `ContextFilesAndReview.tsx` to keep modules cohesive and <= 800 lines.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkspaceTreeFileItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { registerOverlayBackHandler } from './Primitives';
import { fetchSessionFiles, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import {
  IconChevronRight,
  IconClose,
  IconFileText,
  IconSend,
} from './Icons';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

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
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const storeRef = useRef(store);
  storeRef.current = store;
  const [subPath, setSubPath] = useState<string>('');
  const [files, setFiles] = useState<Omit<WorkspaceTreeFileItem, 'updatedAt'>[]>([]);
  const [error, setError] = useState('');
  const [truncated, setTruncated] = useState(false);
  const previewRequest = useRef<AbortController | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [preview, setPreview] = useState<{ path: string; content: string; truncated: boolean } | null>(null);
  const [previewLoadingPath, setPreviewLoadingPath] = useState<string | null>(null);
  const previewPathRef = useRef<string | null>(null);
  previewPathRef.current = preview?.path ?? null;
  const lastRefreshRef = useRef(refresh);
  const [retryCount, setRetryCount] = useState<number>(0);
  const { listWorkspaceTree, selectedWorkspacePath } = store;
  const runnerId = remote?.runnerId;
  const hubSessionId = remote?.hubSessionId;
  const isRemote = Boolean(remote);
  const hasLocalWorkspace = Boolean(selectedWorkspacePath.trim());

  const closePreview = useCallback(() => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    previewPathRef.current = null;
    setPreview(null);
    setPreviewLoadingPath(null);
  }, []);

  const openFile = useCallback(async (path: string, opts?: { preservePreview?: boolean }) => {
    previewRequest.current?.abort();
    const request = new AbortController();
    previewRequest.current = request;
    if (!opts?.preservePreview) {
      setPreview(null);
    }
    setPreviewLoadingPath(path);
    try {
      if (isRemote) {
        if (!runnerId || !hubSessionId) throw new Error(tRef.current.workspaceFilesRemoteDisconnected);
        const result = await fetchSessionFiles(runnerId, hubSessionId, 'read', path, request.signal);
        if (typeof result.content !== 'string') throw new Error(tRef.current.workspaceFilesMissingFileContent);
        if (!request.signal.aborted) setPreview({ path, content: result.content, truncated: result.truncated });
      } else {
        const result = await storeRef.current.readWorkspaceFile(path, request.signal);
        if (request.signal.aborted) return;
        if (!result.ok) throw new Error(result.content);
        setPreview(result);
      }
    } catch (err) {
      if (!request.signal.aborted) storeRef.current.pushToast(err instanceof Error ? err.message : tRef.current.workspaceFilesReadFileFailed);
    } finally {
      if (!request.signal.aborted && previewRequest.current === request) {
        previewRequest.current = null;
        setPreviewLoadingPath(null);
      }
    }
  }, [isRemote, runnerId, hubSessionId]);

  useEffect(() => {
    closePreview();
    return () => {
      previewRequest.current?.abort();
      previewRequest.current = null;
    };
  }, [closePreview, isRemote, hasLocalWorkspace, runnerId, hubSessionId, selectedWorkspacePath, subPath]);

  useEffect(() => {
    if (lastRefreshRef.current === refresh) return;
    lastRefreshRef.current = refresh;
    const activePath = previewPathRef.current;
    if (activePath && (isRemote || hasLocalWorkspace)) {
      void openFile(activePath, { preservePreview: true });
    }
  }, [refresh, isRemote, hasLocalWorkspace, openFile]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setTruncated(false);
    if (!isRemote && !hasLocalWorkspace) {
      setFiles([]);
      setLoading(false);
      return () => { controller.abort(); };
    }
    setLoading(true);
    const load = async () => {
      if (!isRemote) {
        const items = await listWorkspaceTree(subPath || undefined, {
          signal,
          throwOnError: true,
          onTruncated: (isTruncated) => {
            if (!signal.aborted) setTruncated(isTruncated);
          },
        });
        if (!signal.aborted) setFiles(items);
        return;
      }
      if (!runnerId || !hubSessionId) throw new Error(tRef.current.workspaceFilesRemoteDisconnected);
      const listing = await fetchSessionFiles(runnerId, hubSessionId, 'list', subPath, signal);
      if (!Array.isArray(listing.entries)) throw new Error(tRef.current.workspaceFilesMissingDirList);
      if (!signal.aborted) {
        setFiles(listing.entries);
        setTruncated(listing.truncated);
      }
    };
    void load().catch(err => {
      if (!signal.aborted) {
        setFiles([]);
        setError(err instanceof Error ? err.message : tRef.current.workspaceFilesReadDirFailed);
      }
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => {
      controller.abort();
    };
  }, [isRemote, hasLocalWorkspace, runnerId, hubSessionId, listWorkspaceTree, selectedWorkspacePath, subPath, refresh, retryCount]);

  const goParent = () => {
    if (preview || previewLoadingPath) {
      closePreview();
      return;
    }
    closePreview();
    const parts = subPath.split(/[\\/]/).filter(Boolean);
    parts.pop();
    setSubPath(parts.join('/'));
  };
  useEffect(() => {
    if (store.rightSidebarOpen && store.rightSidebarTab === 'files' && !store.settingsOpen && (preview || previewLoadingPath || subPath)) {
      return registerOverlayBackHandler(goParent);
    }
  }, [store.rightSidebarOpen, store.rightSidebarTab, store.settingsOpen, preview, previewLoadingPath, subPath]);

  const activePreviewPath = preview?.path ?? previewLoadingPath;

  return (
    <div className="ctx-panel-stack">
      <div className="ctx-path-bar">
        <span className="ctx-path-text" title={remote ? workspaceName : (selectedWorkspacePath || undefined)}>
          {workspaceName || (isRemote || hasLocalWorkspace ? '当前目录' : '未选择工作区')}
          {subPath ? ` / ${subPath}` : ''}
        </span>
        {subPath || activePreviewPath ? (
          <button type="button" className="remote-card-mini-copy" onClick={goParent}>
            <span>上一级</span>
          </button>
        ) : null}
      </div>

      {activePreviewPath ? (
        <div className="ctx-card">
          <div className="ctx-card-row">
            <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activePreviewPath}
            </strong>
            <div style={{ display: 'inline-flex', gap: 6, flexShrink: 0 }}>
              {preview && dovetPlugin?.config.enabled ? (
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
              {preview && !isRemote ? <button
                type="button"
                className="remote-card-mini-copy"
                onClick={() => {
                  store.addQuote(preview.path, preview.content.slice(0, 1200));
                  store.pushToast(t.toastFileQuoted(preview.path));
                }}
              >
                <span>{t.workspaceFilesQuoteToChat}</span>
              </button> : null}
              <button type="button" className="remote-search-clear" onClick={closePreview} aria-label="关闭文件预览">
                <IconClose size={12} />
              </button>
            </div>
          </div>
          {preview ? (
            <>
              <ScrollableCodeRegion className="ctx-file-preview" aria-label={`文件预览：${preview.path}`}>{preview.content}</ScrollableCodeRegion>
              {preview.truncated ? <span className="ctx-muted-meta">文件较大，仅显示开头部分</span> : null}
            </>
          ) : (
            <div className="ctx-file-preview ctx-muted-meta" role="status" aria-live="polite">正在读取文件内容…</div>
          )}
        </div>
      ) : null}

      {loading ? (
        <div className="ctx-muted-meta" style={{ padding: '12px 4px' }}>正在读取目录…</div>
      ) : error ? (
        <div className="ctx-empty-box" role="alert">
          <strong>无法读取目录</strong>
          <p>{error}</p>
          <div className="ctx-review-error-actions">
            <button
              type="button"
              className="remote-card-mini-copy"
              disabled={loading}
              onClick={() => setRetryCount((count) => count + 1)}
            >
              <span>重试</span>
            </button>
          </div>
        </div>
      ) : !isRemote && !hasLocalWorkspace ? (
        <div className="ctx-empty-box">
          <strong>未选择工作区</strong>
          <p>可在对话输入框下方选择一个项目文件夹。</p>
        </div>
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
                    closePreview();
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

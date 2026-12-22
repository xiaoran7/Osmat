/**
 * Real AgentHub `fs_guard` Remote Folder Browser (`AgentHubRemoteFolderModal.tsx`).
 * Calls `/v3/remote/runners/:id/fs/dirs`, `/fs/mkdir`, and `/fs/select` to browse,
 * create folders, and authorize remote workspaces on a connected Runner.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  browseRemoteFsDirs,
  createRemoteFsDir,
  selectRemoteFsWorkspace,
  type RemoteFsDirsResponse,
} from '../lib/agenthubRemoteClient';
import { extractWorkspaceBasename, normalizeReadableWorkspacePath } from '../lib/agenthubWorkspaceFormat';
import { IconAlertFence, IconArrowLeft, IconCheck, IconFolder, IconPlus, IconRefresh } from './Icons';
import { BottomSheet } from './Primitives';

function folderError(code: string | undefined, fallback: string) {
  switch (code) {
    case 'invalid_folder_name': return '文件夹名称无效，请检查特殊字符或保留名称';
    case 'invalid_body': return '目录请求格式不匹配，请检查网关版本';
    case 'already_exists':
    case 'folder_already_exists': return '同名文件或目录已存在';
    case 'workspace_path_forbidden':
    case 'forbidden_workspace_path':
    case 'permission_denied': return '没有权限访问该目录';
    case 'broken_symlink': return '目标路径包含失效的符号链接';
    case 'runner_offline': return '工作站已离线，请重新连接';
    case 'path_not_found': return '目录不存在，请刷新后重试';
    case 'TIMEOUT': return '请求超时，请检查网络连接后重试';
    case 'NETWORK_ERROR': return '网络连接失败，请稍后重试';
    case 'INVALID_JSON': return '网关返回了无效响应，请稍后重试';
    default: return code ? `${fallback}（${code}）` : fallback;
  }
}

export interface AgentHubRemoteFolderModalProps {
  open: boolean;
  runnerId: string;
  runnerLabel: string;
  onClose: () => void;
  onToast: (message: string) => void;
  onSelected: (workspace: { workspacePath: string; displayPath: string; label: string }) => void;
}

export function AgentHubRemoteFolderModal({
  open,
  runnerId,
  runnerLabel,
  onClose,
  onToast,
  onSelected,
}: AgentHubRemoteFolderModalProps) {
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [listing, setListing] = useState<RemoteFsDirsResponse | null>(null);
  const [newDirName, setNewDirName] = useState('');
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const actionBusyRef = useRef(false);

  const loadDir = useCallback(async (targetPath?: string) => {
    if (!runnerId) return;
    loadAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await browseRemoteFsDirs(runnerId, targetPath, ctrl.signal);
      if (seq !== loadSeqRef.current || ctrl.signal.aborted) return;
      if (!res.ok || !res.data || res.data.ok === false) {
        setListing(null);
        setErrorMsg(folderError(res.data?.error ?? res.errorCode, res.errorMessage || '无法读取远端目录'));
        return;
      }
      setListing(res.data);
    } catch (err) {
      if (seq !== loadSeqRef.current || ctrl.signal.aborted) return;
      setListing(null);
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      setErrorMsg(folderError(isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', '无法读取远端目录'));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [runnerId]);

  useEffect(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadSeqRef.current += 1;
    setListing(null);
    setErrorMsg('');
    setNewDirName('');
    setLoading(false);
    if (open && runnerId) {
      void loadDir(undefined);
    }
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      loadSeqRef.current += 1;
    };
  }, [open, runnerId, loadDir]);

  const handleMkdir = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (actionBusyRef.current || loading || Boolean(errorMsg)) return;
    const cleanName = newDirName.trim();
    const current = listing?.current_path;
    if (!cleanName || !current || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      onToast('请输入合法的文件夹名称');
      return;
    }
    actionBusyRef.current = true;
    setBusy(true);
    try {
      const res = await createRemoteFsDir(runnerId, current, cleanName);
      if (res.ok && res.data?.ok !== false) {
        onToast(`已新建目录 ${cleanName}`);
        setNewDirName('');
        await loadDir(res.data?.created_path || current);
      } else {
        const msg = folderError(res.data?.error ?? res.errorCode, res.errorMessage || '创建目录失败');
        onToast(msg);
      }
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      onToast(folderError(isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', '创建目录失败'));
    } finally {
      actionBusyRef.current = false;
      setBusy(false);
    }
  };

  const handleAuthorizeCurrent = async () => {
    if (actionBusyRef.current || loading || Boolean(errorMsg)) return;
    const current = listing?.current_path;
    if (!current) return;
    actionBusyRef.current = true;
    setBusy(true);
    try {
      const res = await selectRemoteFsWorkspace(runnerId, current);
      if (res.ok && res.data?.ok !== false) {
        const wsId = res.data?.workspace_id || current;
        const displayPath = normalizeReadableWorkspacePath(res.data?.display_path || current);
        const label = extractWorkspaceBasename(displayPath) || res.data?.label || displayPath || current;
        onToast(`已授权工作目录：${label}`);
        onSelected({ workspacePath: wsId, displayPath, label });
        onClose();
      } else {
        onToast(folderError(res.data?.error ?? res.errorCode, res.errorMessage || '授权工作目录失败'));
      }
    } catch (err) {
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      onToast(folderError(isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', '授权工作目录失败'));
    } finally {
      actionBusyRef.current = false;
      setBusy(false);
    }
  };

  const canActOnCurrentDir = !busy && !loading && !errorMsg && Boolean(listing?.current_path);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={`远端目录浏览 · ${runnerLabel}`}
      subtitle="受 Runner fs_guard 保护，选择目录后可直接在远端工作站启动新会话。"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {listing?.roots && listing.roots.length > 0 ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {listing.roots.map((root) => (
              <button key={root} type="button" className="btn btn-compact btn-subtle mono" disabled={busy} onClick={() => void loadDir(root)}>
                {root}
              </button>
            ))}
          </div>
        ) : null}

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            disabled={loading || busy || !listing?.parent_path}
            onClick={() => listing?.parent_path && void loadDir(listing.parent_path)}
          >
            <IconArrowLeft size={13} />
            <span>上一级</span>
          </button>
          <span className="mono muted-text" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
            {listing?.display_path || listing?.current_path || (loading ? '加载中…' : errorMsg ? '目录不可用' : '加载中…')}
          </span>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading || busy} onClick={() => void loadDir(listing?.current_path)}>
            <IconRefresh size={13} />
          </button>
        </div>

        {errorMsg ? (
          <div className="stat-tile" style={{ gap: 6, minWidth: 0, overflow: 'hidden' }}>
            <span className="pill pill-danger"><IconAlertFence size={12} /><span>目录读取受限</span></span>
            <span className="muted-text mono" style={{ fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{errorMsg}</span>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 240, overflowY: 'auto' }}>
            {(listing?.entries ?? []).length === 0 ? (
              <div className="muted-text" style={{ fontSize: 12.5, padding: '12px 4px' }}>
                {loading ? '正在读取远端目录…' : '当前目录下暂无子文件夹。'}
              </div>
            ) : (
              (listing?.entries ?? []).map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className="ctx-file-item"
                  disabled={busy}
                  onClick={() => void loadDir(entry.path)}
                >
                  <span className="ctx-file-item-left">
                    <IconFolder size={14} />
                    <span className="ctx-file-name mono">{entry.name}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        )}

        <form onSubmit={(e) => void handleMkdir(e)} style={{ display: 'flex', gap: 6 }}>
          <input
            type="text"
            className="field-input"
            style={{ flex: 1, minWidth: 0 }}
            placeholder="在当前位置新建文件夹…"
            disabled={!canActOnCurrentDir}
            value={newDirName}
            onChange={(e) => setNewDirName(e.target.value)}
          />
          <button type="submit" className="btn btn-compact btn-subtle" disabled={!canActOnCurrentDir || !newDirName.trim()}>
            <IconPlus size={13} />
            <span>新建</span>
          </button>
        </form>

        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%' }}
          disabled={!canActOnCurrentDir}
          onClick={() => void handleAuthorizeCurrent()}
        >
          <IconCheck size={14} />
          <span>{busy ? '授权中…' : '选择当前目录并启动远端会话'}</span>
        </button>
      </div>
    </BottomSheet>
  );
}

/**
 * Real AgentHub `fs_guard` Remote Folder Browser (`AgentHubRemoteFolderModal.tsx`).
 * Calls `/v3/remote/runners/:id/fs/dirs`, `/fs/mkdir`, and `/fs/select` to browse,
 * create folders, and authorize remote workspaces on a connected Runner.
 * Author: Tanner
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  browseRemoteFsDirs,
  createRemoteFsDir,
  selectRemoteFsWorkspace,
  type RemoteFsDirsResponse,
} from '../lib/agenthubRemoteClient';
import { extractWorkspaceBasename, normalizeReadableWorkspacePath } from '../lib/agenthubWorkspaceFormat';
import { FormField, IconButton } from './AccessibleControls';
import { IconAlertFence, IconArrowLeft, IconCheck, IconFolder, IconPlus, IconRefresh } from './Icons';
import { BottomSheet } from './Primitives';

function folderError(code: string | undefined, fallback: string) {
  switch (code) {
    case 'invalid_folder_name': return '文件夹名称无效，请检查特殊字符或保留名称';
    case 'invalid_body': return '目录请求格式不匹配，请检查网关版本';
    case 'already_exists':
    case 'folder_already_exists': return '同名文件或目录已存在';
    case 'workspace_path_forbidden':
    case 'permission_denied': return '没有权限访问该目录';
    case 'runner_offline': return '工作站已离线，请重新连接';
    case 'path_not_found': return '目录不存在，请刷新后重试';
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

  const loadDir = useCallback(async (targetPath?: string) => {
    if (!runnerId) return;
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await browseRemoteFsDirs(runnerId, targetPath);
      if (!res.ok || !res.data || res.data.ok === false) {
        setErrorMsg(folderError(res.data?.error ?? res.errorCode, '无法读取远端目录'));
        return;
      }
      setListing(res.data);
    } finally {
      setLoading(false);
    }
  }, [runnerId]);

  useEffect(() => {
    if (open && runnerId) {
      setNewDirName('');
      void loadDir(undefined);
    }
  }, [open, runnerId, loadDir]);

  const handleMkdir = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleanName = newDirName.trim();
    const current = listing?.current_path;
    if (!cleanName || !current || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      onToast('请输入合法的文件夹名称');
      return;
    }
    setBusy(true);
    try {
      const res = await createRemoteFsDir(runnerId, current, cleanName);
      if (res.ok && res.data?.ok !== false) {
        onToast(`已新建目录 ${cleanName}`);
        setNewDirName('');
        await loadDir(res.data?.created_path || current);
      } else {
        onToast(folderError(res.data?.error ?? res.errorCode, '创建目录失败'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAuthorizeCurrent = async () => {
    const current = listing?.current_path;
    if (!current) return;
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
        onToast(folderError(res.data?.error ?? res.errorCode, '授权工作目录失败'));
      }
    } finally {
      setBusy(false);
    }
  };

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
              <button key={root} type="button" className="btn btn-compact btn-subtle mono" onClick={() => void loadDir(root)}>
                {root}
              </button>
            ))}
          </div>
        ) : null}

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            disabled={loading || !listing?.parent_path}
            onClick={() => listing?.parent_path && void loadDir(listing.parent_path)}
          >
            <IconArrowLeft size={13} />
            <span>上一级</span>
          </button>
          <span className="mono muted-text" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
            {listing?.display_path || listing?.current_path || '加载中…'}
          </span>
          <IconButton
            label="刷新目录"
            title="刷新目录"
            className="btn btn-compact btn-subtle"
            disabled={loading}
            onClick={() => void loadDir(listing?.current_path)}
          >
            <IconRefresh size={13} />
          </IconButton>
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
          <FormField label="新文件夹名称" hiddenLabel>
            {(id) => (
              <input
                id={id}
                type="text"
                className="field-input"
                style={{ flex: 1, minWidth: 0 }}
                placeholder="在当前位置新建文件夹…"
                value={newDirName}
                onChange={(e) => setNewDirName(e.target.value)}
              />
            )}
          </FormField>
          <button type="submit" className="btn btn-compact btn-subtle" disabled={busy || !newDirName.trim() || !listing?.current_path}>
            <IconPlus size={13} />
            <span>新建</span>
          </button>
        </form>

        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%' }}
          disabled={busy || !listing?.current_path}
          onClick={() => void handleAuthorizeCurrent()}
        >
          <IconCheck size={14} />
          <span>{busy ? '授权中…' : '选择当前目录并启动远端会话'}</span>
        </button>
      </div>
    </BottomSheet>
  );
}

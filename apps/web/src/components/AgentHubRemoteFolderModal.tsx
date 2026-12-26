/**
 * Real AgentHub `fs_guard` Remote Folder Browser (`AgentHubRemoteFolderModal.tsx`).
 * Calls `/v3/remote/runners/:id/fs/dirs`, `/fs/mkdir`, and `/fs/select` to browse,
 * create folders, and authorize remote workspaces on a connected Runner.
 * Author: Tanner
 */
import { useCallback, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import '../i18n/registerAgentHubPanelMessages';
import { useI18n, type OsmatMessageBundle } from '../i18n/messages';
import {
  browseRemoteFsDirs,
  createRemoteFsDir,
  selectRemoteFsWorkspace,
  type RemoteFsDirsResponse,
} from '../lib/agenthubRemoteClient';
import { extractWorkspaceBasename, normalizeReadableWorkspacePath } from '../lib/agenthubWorkspaceFormat';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { IconAlertFence, IconArrowLeft, IconCheck, IconFolder, IconPlus, IconRefresh } from './Icons';
import { BottomSheet } from './Primitives';

function requestError(error: unknown, m: OsmatMessageBundle) {
  return error instanceof Error && error.name === 'TimeoutError' ? m.ahFolderTimeout : m.ahFolderNetworkErr;
}

function folderError(code: string | undefined, fallback: string, m: OsmatMessageBundle, isEn: boolean) {
  switch (code) {
    case 'invalid_folder_name': return m.ahFolderInvalidName;
    case 'invalid_body': return m.ahFolderInvalidBody;
    case 'already_exists':
    case 'folder_already_exists': return m.ahFolderAlreadyExists;
    case 'workspace_path_forbidden':
    case 'permission_denied': return m.ahFolderForbidden;
    case 'runner_offline': return m.ahFolderRunnerOffline;
    case 'path_not_found': return m.ahFolderNotFound;
    default: return code ? (isEn ? `${fallback} (${code})` : `${fallback}（${code}）`) : fallback;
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
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [listing, setListing] = useState<RemoteFsDirsResponse | null>(null);
  const [newDirName, setNewDirName] = useState('');

  const pending = useRef<AbortController | null>(null);
  const imeGuard = useImeCompositionGuard({ scopeKey: open ? runnerId : 'closed' });
  const canAct = !loading && !busy && Boolean(listing?.current_path);

  const loadDir = useCallback(async (targetPath?: string) => {
    if (!runnerId) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setBusy(false);
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await browseRemoteFsDirs(runnerId, targetPath, request.signal);
      if (request.signal.aborted) return;
      if (!res.ok || !res.data || res.data.ok === false) {
        setErrorMsg(folderError(res.data?.error ?? res.errorCode, m.ahFolderFallbackRead, m, isEn));
        return;
      }
      setListing(res.data);
    } catch (error) {
      if (!request.signal.aborted) setErrorMsg(requestError(error, m));
    } finally {
      if (!request.signal.aborted) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [runnerId, m, isEn]);

  useLayoutEffect(() => {
    setListing(null);
    setNewDirName('');
    setErrorMsg('');
    setBusy(false);
    setLoading(false);
    if (open) void loadDir();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [open, loadDir]);

  const handleMkdir = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canAct || pending.current) return;
    imeGuard.reset();
    setErrorMsg('');
    const cleanName = newDirName.trim();
    const current = listing?.current_path;
    if (!cleanName || !current || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      onToast(m.ahFolderEnterValidName);
      return;
    }
    await runAction(async (signal) => {
      const res = await createRemoteFsDir(runnerId, current, cleanName, signal);
      if (signal.aborted) return;
      if (res.ok && res.data?.ok) {
        onToast(m.ahFolderCreated(cleanName));
        setNewDirName('');
        void loadDir(res.data.created_path || current);
      } else {
        onToast(folderError(res.data?.error ?? res.errorCode, m.ahFolderCreateFailed, m, isEn));
      }
    });
  };

  const handleAuthorizeCurrent = async () => {
    const current = listing?.current_path;
    if (!current || !canAct || pending.current) return;
    setErrorMsg('');
    await runAction(async (signal) => {
      const res = await selectRemoteFsWorkspace(runnerId, current, signal);
      if (signal.aborted) return;
      if (res.ok && res.data?.ok && res.data.workspace_id) {
        const displayPath = normalizeReadableWorkspacePath(res.data.display_path || current);
        const label = extractWorkspaceBasename(displayPath) || res.data.label || displayPath;
        onToast(m.ahFolderAuthorized(label));
        onSelected({ workspacePath: res.data.workspace_id, displayPath, label });
        onClose();
      } else {
        onToast(folderError(res.data?.error ?? res.errorCode, m.ahFolderAuthorizeFailed, m, isEn));
      }
    });
  };

  async function runAction(action: (signal: AbortSignal) => Promise<void>) {
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      await action(request.signal);
    } catch (error) {
      if (!request.signal.aborted) onToast(requestError(error, m));
    } finally {
      if (!request.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={m.ahFolderSheetTitle(runnerLabel)}
      subtitle={m.ahFolderSheetSubtitle}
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
            <span>{m.ahFolderParent}</span>
          </button>
          <span className="mono muted-text" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
            {listing?.display_path || listing?.current_path || (loading ? m.ahFolderLoadingShort : m.ahFolderUnavailable)}
          </span>
          <button type="button" className="btn btn-compact btn-subtle" aria-label={m.ahFolderRefreshAria} disabled={loading || busy} onClick={() => void loadDir(listing?.current_path)}>
            <IconRefresh size={13} />
          </button>
        </div>

        {errorMsg ? (
          <div className="stat-tile" role="alert" style={{ gap: 6, minWidth: 0, overflow: 'hidden' }}>
            <span className="pill pill-danger"><IconAlertFence size={12} /><span>{m.ahFolderRestrictedBadge}</span></span>
            <span className="muted-text mono" style={{ fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{errorMsg}</span>
          </div>
        ) : null}

        {listing || !errorMsg ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 240, overflowY: 'auto' }}>
            {(listing?.entries ?? []).length === 0 ? (
              <div className="muted-text" style={{ fontSize: 12.5, padding: '12px 4px' }}>
                {loading ? m.ahFolderReading : m.ahFolderEmpty}
              </div>
            ) : (
              (listing?.entries ?? []).map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className="ctx-file-item"
                  disabled={busy || loading}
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
        ) : null}

        <form onSubmit={(e) => void handleMkdir(e)} style={{ display: 'flex', gap: 6 }}>
          <input
            type="text"
            className="field-input"
            style={{ flex: 1, minWidth: 0 }}
            aria-label={m.ahFolderNewAria}
            placeholder={m.ahFolderNewPlaceholder}
            disabled={!canAct}
            value={newDirName}
            onChange={(e) => setNewDirName(e.target.value)}
            {...imeGuard.inputProps}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && imeGuard.isComposingKeyEvent(e)) {
                e.preventDefault();
              }
            }}
          />
          <button type="submit" className="btn btn-compact btn-subtle" disabled={!canAct || !newDirName.trim()}>
            <IconPlus size={13} />
            <span>{m.ahFolderNewBtn}</span>
          </button>
        </form>

        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%' }}
          disabled={!canAct}
          onClick={() => void handleAuthorizeCurrent()}
        >
          <IconCheck size={14} />
          <span>{busy ? m.ahFolderAuthorizing : m.ahFolderSelectAndStart}</span>
        </button>
      </div>
    </BottomSheet>
  );
}

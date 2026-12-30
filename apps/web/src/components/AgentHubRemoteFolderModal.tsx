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
    case 'REQUEST_TIMEOUT':
    case 'request_timeout': return m.ahFolderTimeout;
    case 'NETWORK_ERROR':
    case 'network_error': return m.ahFolderNetworkErr;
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
  const i18nRef = useRef({ m, isEn });
  i18nRef.current = { m, isEn };
  const lastTargetPathRef = useRef<string | undefined>(undefined);
  const scopeRef = useRef({ open, runnerId });
  scopeRef.current = { open, runnerId };
  const imeGuard = useImeCompositionGuard({ scopeKey: open ? runnerId : 'closed' });
  const canAct = !loading && !busy && Boolean(listing?.current_path);
  const entries = listing?.entries ?? [];

  const loadDir = useCallback(async (targetPath?: string) => {
    if (!runnerId) return;
    lastTargetPathRef.current = targetPath;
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
        const { m: msg, isEn: en } = i18nRef.current;
        setErrorMsg(folderError(res.data?.error ?? res.errorCode, msg.ahFolderFallbackRead, msg, en));
        return;
      }
      setListing(res.data);
    } catch (error) {
      if (!request.signal.aborted) setErrorMsg(requestError(error, i18nRef.current.m));
    } finally {
      if (!request.signal.aborted) {
        if (pending.current === request) pending.current = null;
        setLoading(false);
      }
    }
  }, [runnerId]);

  useLayoutEffect(() => {
    scopeRef.current = { open, runnerId };
    lastTargetPathRef.current = undefined;
    setListing(null);
    setNewDirName('');
    setErrorMsg('');
    setBusy(false);
    setLoading(false);
    if (open) void loadDir();
    return () => {
      scopeRef.current = { open: false, runnerId: '' };
      pending.current?.abort();
      pending.current = null;
    };
  }, [open, runnerId, loadDir]);

  const handleMkdir = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canAct || pending.current) return;
    imeGuard.reset();
    setErrorMsg('');
    const cleanName = newDirName.trim();
    const current = listing?.current_path;
    if (!cleanName || !current || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
      onToast(i18nRef.current.m.ahFolderEnterValidName);
      return;
    }
    const targetRunnerId = runnerId;
    const createdTarget = await runAction(async (signal) => {
      const res = await createRemoteFsDir(targetRunnerId, current, cleanName, signal);
      if (signal.aborted) return undefined;
      if (res.ok && res.data?.ok) {
        onToast(i18nRef.current.m.ahFolderCreated(cleanName));
        setNewDirName('');
        return res.data.created_path || current;
      }
      const { m: msg, isEn: en } = i18nRef.current;
      onToast(folderError(res.data?.error ?? res.errorCode, msg.ahFolderCreateFailed, msg, en));
      return undefined;
    });
    if (createdTarget && scopeRef.current.open && scopeRef.current.runnerId === targetRunnerId) {
      void loadDir(createdTarget);
    }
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
        onToast(i18nRef.current.m.ahFolderAuthorized(label));
        onSelected({ workspacePath: res.data.workspace_id, displayPath, label });
        onClose();
      } else {
        const { m: msg, isEn: en } = i18nRef.current;
        onToast(folderError(res.data?.error ?? res.errorCode, msg.ahFolderAuthorizeFailed, msg, en));
      }
    });
  };

  async function runAction<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      return await action(request.signal);
    } catch (error) {
      if (!request.signal.aborted) onToast(requestError(error, i18nRef.current.m));
      return undefined;
    } finally {
      if (!request.signal.aborted) {
        if (pending.current === request) pending.current = null;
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
          {loading && entries.length > 0 ? (
            <span className="composer-ws-loading-inline" role="status" style={{ flexShrink: 0 }}>
              <IconRefresh size={12} className="is-spinning" />
              <span>{m.ahFolderLoadingShort}</span>
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            aria-label={m.ahFolderRefreshAria}
            disabled={loading || busy}
            onClick={() => void loadDir(errorMsg ? lastTargetPathRef.current : listing?.current_path)}
          >
            <IconRefresh size={13} />
          </button>
        </div>

        {errorMsg ? (
          <div className="stat-tile" role="alert" style={{ gap: 6, minWidth: 0, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span className="pill pill-danger"><IconAlertFence size={12} /><span>{m.ahFolderRestrictedBadge}</span></span>
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={loading || busy}
                onClick={() => void loadDir(lastTargetPathRef.current)}
              >
                <IconRefresh size={12} className={loading ? 'is-spinning' : undefined} />
                <span>{m.ahRetry}</span>
              </button>
            </div>
            <span className="muted-text mono" style={{ fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{errorMsg}</span>
          </div>
        ) : null}

        {listing || !errorMsg ? (
          <div
            aria-busy={loading}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              maxHeight: 240,
              overflowY: 'auto',
              opacity: loading && entries.length > 0 ? 0.65 : 1,
              transition: 'opacity 0.14s ease',
            }}
          >
            {entries.length === 0 ? (
              <div className="muted-text" role={loading ? 'status' : undefined} style={{ fontSize: 12.5, padding: '12px 4px' }}>
                {loading ? m.ahFolderReading : m.ahFolderEmpty}
              </div>
            ) : (
              entries.map((entry) => (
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
              if ((e.key === 'Enter' || e.key === 'Escape') && imeGuard.isComposingKeyEvent(e)) {
                e.preventDefault();
                if (e.key === 'Escape') e.stopPropagation();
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

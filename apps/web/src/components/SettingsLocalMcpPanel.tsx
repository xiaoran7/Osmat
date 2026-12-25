/**
 * Osmat Local MCP Status & Validated JSON Editor Panel (`SettingsLocalMcpPanel.tsx`).
 * Standalone Settings sub-panel displaying:
 * - Live status list of local MCP servers (`~/.Osmat/mcp.json` & `.Osmat/mcp.json`) with per-server Reconnect,
 *   and buttons to add, switch on or off, and delete a server
 * - Schema-validated raw JSON editor with Global and Workspace scope tabs and atomic Save & Reload
 *
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import {
  fetchLocalMcpConfig,
  fetchLocalMcpStatus,
  importLocalMcpServers,
  reconnectLocalMcpServerApi,
  saveLocalMcpConfig,
  trustLocalMcpWorkspaceApi,
  validateLocalMcpJsonClient,
  type LocalMcpConfigError,
  type LocalMcpImportSelection,
  type LocalMcpScope,
  type LocalMcpServerStatus,
} from '../state/localMcpApi';
import { editLocalMcpJson, type LocalMcpEdit } from '../state/localMcpEdit';
import type { OsmatProductStore } from '../types/product';
import { IconAlertFence, IconArrowLeft, IconCheck, IconDownload, IconPlug, IconPlus, IconRefresh, IconTrash } from './Icons';
import { LocalMcpAddDialog, LocalMcpImportDialog, LocalMcpRemoveDialog } from './LocalMcpDialogs';
import { ModernSwitch, SegmentedControl, SettingsDivider, SettingsSection } from './Primitives';
import '../styles/local-mcp.css';

const EMPTY_MCP_TEMPLATE = '{\n  "mcpServers": {}\n}\n';

export interface SettingsLocalMcpPanelProps {
  store: OsmatProductStore;
  onBack: () => void;
}

type LoadedStatus = { workspace: string; servers: LocalMcpServerStatus[]; configErrors: LocalMcpConfigError[] };
const NO_STATUS: Omit<LoadedStatus, 'workspace'> = { servers: [], configErrors: [] };

export function SettingsLocalMcpPanel({ store, onBack }: SettingsLocalMcpPanelProps) {
  const baseId = useId().replace(/:/g, '');
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const isServerHub = store.connectionMode === 'server-hub';
  const activeWorkspace = (
    store.selectedWorkspacePath ||
    store.activeSession?.workspacePath ||
    store.hostCapabilities.workspaceRoot ||
    ''
  ).trim();

  const [loadedStatus, setLoadedStatus] = useState<LoadedStatus | null>(null);
  // Row buttons write to the active workspace, so rows probed for another one must not be shown.
  const { servers, configErrors } = loadedStatus?.workspace === activeWorkspace ? loadedStatus : NO_STATUS;
  const [loadingStatus, setLoadingStatus] = useState<boolean>(false);
  const [statusError, setStatusError] = useState<string>('');
  const [reconnectingMap, setReconnectingMap] = useState<Record<string, boolean>>({});
  const [approvingWorkspace, setApprovingWorkspace] = useState<boolean>(false);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const [scope, setScope] = useState<LocalMcpScope>('global');
  const [editorContext, setEditorContext] = useState<{ scope: LocalMcpScope; workspace: string } | null>(null);
  const [configPath, setConfigPath] = useState<string>('');
  const [configExists, setConfigExists] = useState<boolean>(false);
  const [editorText, setEditorText] = useState<string>(EMPTY_MCP_TEMPLATE);
  const [savedText, setSavedText] = useState<string>(EMPTY_MCP_TEMPLATE);
  const [loadingConfig, setLoadingConfig] = useState<boolean>(false);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const [serverSaveError, setServerSaveError] = useState<string>('');

  const [addingFor, setAddingFor] = useState<string | null>(null);
  const [importingFor, setImportingFor] = useState<string | null>(null);
  const [removing, setRemoving] = useState<LocalMcpServerStatus | null>(null);

  const mountedRef = useRef(true);
  const scopeRef = useRef<LocalMcpScope>(scope);
  const workspaceRef = useRef<string>(activeWorkspace);
  scopeRef.current = scope;
  workspaceRef.current = activeWorkspace;

  const statusSeqRef = useRef(0);
  const configSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const statusAbortRef = useRef<AbortController | null>(null);
  const configAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clientValidation = useMemo(
    () => validateLocalMcpJsonClient(editorText, isEn),
    [editorText, isEn],
  );
  const isDirty = editorText !== savedText;

  const refreshStatus = useCallback(async () => {
    if (!isServerHub) return;
    statusAbortRef.current?.abort();
    const ctrl = new AbortController();
    statusAbortRef.current = ctrl;
    const seq = ++statusSeqRef.current;
    setLoadingStatus(true);
    setStatusError('');
    try {
      const res = await fetchLocalMcpStatus(activeWorkspace || undefined, ctrl.signal);
      if (ctrl.signal.aborted || seq !== statusSeqRef.current) return;
      if (res.ok) {
        setLoadedStatus({ workspace: activeWorkspace, servers: res.servers, configErrors: res.configErrors });
      } else {
        setLoadedStatus(null);
        setStatusError(res.error || (isEn ? 'Failed to probe local MCP servers.' : '探测本地 MCP 服务状态失败。'));
      }
    } finally {
      if (seq === statusSeqRef.current && !ctrl.signal.aborted) {
        setLoadingStatus(false);
      }
    }
  }, [activeWorkspace, isEn, isServerHub]);

  const loadConfig = useCallback(async (targetScope: LocalMcpScope) => {
    if (!isServerHub) return;
    configAbortRef.current?.abort();
    const ctrl = new AbortController();
    configAbortRef.current = ctrl;
    const seq = ++configSeqRef.current;
    const targetWorkspace = activeWorkspace;
    setLoadingConfig(true);
    setEditorContext(null);
    setServerSaveError('');
    try {
      const res = await fetchLocalMcpConfig(targetScope, targetWorkspace || undefined, ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || seq !== configSeqRef.current) return;
      if (res.ok) {
        setConfigPath(res.path);
        setConfigExists(res.exists);
        setEditorText(res.content);
        setSavedText(res.content);
        setEditorContext({ scope: targetScope, workspace: targetWorkspace });
      } else {
        setConfigPath('');
        setConfigExists(false);
        setEditorText(EMPTY_MCP_TEMPLATE);
        setSavedText(EMPTY_MCP_TEMPLATE);
        setEditorContext(null);
        setServerSaveError(res.error || (isEn ? 'Failed to read mcp.json.' : '读取 mcp.json 失败。'));
      }
    } finally {
      if (mountedRef.current && seq === configSeqRef.current && !ctrl.signal.aborted) {
        setLoadingConfig(false);
      }
    }
  }, [activeWorkspace, isEn, isServerHub]);

  useEffect(() => {
    void refreshStatus();
    return () => { statusAbortRef.current?.abort(); };
  }, [refreshStatus]);

  useEffect(() => {
    void loadConfig(scope);
    return () => { configAbortRef.current?.abort(); };
  }, [loadConfig, scope]);

  const handleReconnect = async (serverName: string) => {
    if (!isServerHub || reconnectingMap[serverName] === true) return;
    const targetWorkspace = activeWorkspace;
    setReconnectingMap((prev) => ({ ...prev, [serverName]: true }));
    try {
      const res = await reconnectLocalMcpServerApi(serverName, targetWorkspace || undefined);
      if (!mountedRef.current) return;
      if (res.ok && res.server) {
        const updated = res.server;
        if (workspaceRef.current === targetWorkspace) {
          setLoadedStatus((prev) => prev && { ...prev, servers: prev.servers.map((s) => (s.name === updated.name ? updated : s)) });
        }
        store.pushToast(
          updated.status === 'connected'
            ? (isEn ? `Reconnected "${updated.name}" (${updated.toolCount} tools)` : `已重连 "${updated.name}"（发现 ${updated.toolCount} 个工具）`)
            : (isEn ? `Reconnect failed for "${updated.name}"` : `"${updated.name}" 重连失败`),
        );
      } else {
        store.pushToast(res.message || (isEn ? `Failed to reconnect "${serverName}"` : `重连 "${serverName}" 失败`));
      }
    } finally {
      if (mountedRef.current) {
        setReconnectingMap((prev) => ({ ...prev, [serverName]: false }));
      }
    }
  };

  const handleApproveWorkspace = async () => {
    if (!isServerHub || approvingWorkspace) return;
    const targetWorkspace = activeWorkspace;
    const startStatusSeq = statusSeqRef.current;
    setApprovingWorkspace(true);
    try {
      const res = await trustLocalMcpWorkspaceApi(targetWorkspace || undefined, true);
      if (!mountedRef.current) return;
      if (res.ok && res.servers) {
        if (workspaceRef.current === targetWorkspace && statusSeqRef.current === startStatusSeq) {
          setLoadedStatus({ workspace: targetWorkspace, servers: res.servers, configErrors: res.configErrors ?? [] });
          setStatusError('');
        }
        store.pushToast(isEn ? 'Approved workspace .Osmat/mcp.json' : '已信任当前工作区 .Osmat/mcp.json');
        void store.refreshCompiledPrompt(true);
      } else {
        store.pushToast(res.message || (isEn ? 'Failed to approve workspace MCP config.' : '信任工作区 MCP 配置失败。'));
      }
    } finally {
      if (mountedRef.current) setApprovingWorkspace(false);
    }
  };

  const editorMatchesActiveScope =
    editorContext !== null &&
    editorContext.scope === scope &&
    editorContext.workspace === activeWorkspace;

  /** Returns what went wrong, or an empty string once saved. */
  const commitConfig = async (targetScope: LocalMcpScope, targetWorkspace: string, submittedText: string): Promise<string> => {
    const saveSeq = ++saveSeqRef.current;
    const startConfigSeq = configSeqRef.current;
    const startStatusSeq = statusSeqRef.current;
    setSavingConfig(true);
    setServerSaveError('');
    try {
      const res = await saveLocalMcpConfig(targetScope, submittedText, targetWorkspace || undefined);
      if (!res.ok) {
        return isEn
          ? (res.message || 'Failed to save mcp.json.')
          : (res.messageZh || res.message || '保存 mcp.json 失败。');
      }
      if (!mountedRef.current) return '';
      const isOpenFile = scopeRef.current === targetScope || (Boolean(res.path) && res.path === configPath);
      if (isOpenFile && workspaceRef.current === targetWorkspace && configSeqRef.current === startConfigSeq) {
        const nextText = res.content ?? submittedText;
        setEditorText(nextText);
        setSavedText(nextText);
        setConfigExists(true);
        if (res.path) setConfigPath(res.path);
        setEditorContext({ scope: scopeRef.current, workspace: targetWorkspace });
      }
      if (res.servers && workspaceRef.current === targetWorkspace && statusSeqRef.current === startStatusSeq) {
        setLoadedStatus({ workspace: targetWorkspace, servers: res.servers, configErrors: res.configErrors ?? [] });
        setStatusError('');
      }
      store.pushToast(isEn ? 'Saved mcp.json and reloaded local MCP servers' : '已保存 mcp.json 并重载本地 MCP 服务');
      void store.refreshCompiledPrompt(true);
      return '';
    } finally {
      if (mountedRef.current && saveSeq === saveSeqRef.current) {
        setSavingConfig(false);
      }
    }
  };

  const handleSaveAndReload = async () => {
    if (!isServerHub || savingConfig || loadingConfig || !editorMatchesActiveScope) return;
    if (!clientValidation.ok) {
      setServerSaveError(clientValidation.message || (isEn ? 'Invalid JSON configuration.' : 'JSON 配置校验未通过。'));
      return;
    }
    const problem = await commitConfig(scope, activeWorkspace, editorText);
    if (!problem || !mountedRef.current) return;
    if (scopeRef.current === scope && workspaceRef.current === activeWorkspace) setServerSaveError(problem);
    else store.pushToast(problem);
  };

  /** Applies one edit to the file as it is on disk now. Returns what went wrong, or an empty string once saved. */
  const editServer = async (targetScope: LocalMcpScope, edit: LocalMcpEdit): Promise<string> => {
    const targetWorkspace = activeWorkspace;
    setSavingConfig(true);
    try {
      const current = await fetchLocalMcpConfig(targetScope, targetWorkspace || undefined);
      if (!current.ok) return current.error || (isEn ? 'Failed to read mcp.json.' : '读取 mcp.json 失败。');
      // Both scopes are the same file when the workspace is the home directory.
      if (isDirty && (targetScope === scope || current.path === configPath)) {
        return isEn ? 'Save or reset your changes in the editor below first.' : '下方编辑器里有未保存的改动，请先保存或还原。';
      }
      const edited = editLocalMcpJson(current.content, edit, isEn);
      return edited.ok ? await commitConfig(targetScope, targetWorkspace, edited.content) : edited.message;
    } finally {
      if (mountedRef.current) setSavingConfig(false);
    }
  };

  const editServerFromRow = async (targetScope: LocalMcpScope, edit: LocalMcpEdit) => {
    const problem = await editServer(targetScope, edit);
    if (problem && mountedRef.current) store.pushToast(problem);
  };

  const handleImportServers = async (
    targetScope: LocalMcpScope,
    selections: LocalMcpImportSelection[],
  ): Promise<string> => {
    const targetWorkspace = activeWorkspace;
    if (isDirty && targetScope === scope) {
      return isEn ? 'Save or reset your changes in the editor below first.' : '下方编辑器里有未保存的改动，请先保存或还原。';
    }
    const saveSeq = ++saveSeqRef.current;
    const startConfigSeq = configSeqRef.current;
    const startStatusSeq = statusSeqRef.current;
    setSavingConfig(true);
    setServerSaveError('');
    try {
      if (isDirty) {
        const current = await fetchLocalMcpConfig(targetScope, targetWorkspace || undefined);
        if (current.ok && current.path === configPath) {
          return isEn ? 'Save or reset your changes in the editor below first.' : '下方编辑器里有未保存的改动，请先保存或还原。';
        }
      }
      const res = await importLocalMcpServers({
        scope: targetScope,
        selections,
        workspacePath: targetWorkspace || undefined,
      });
      if (!res.ok) {
        return isEn
          ? (res.message || 'Failed to import MCP servers.')
          : (res.messageZh || res.message || '导入 MCP 服务失败。');
      }
      if (!mountedRef.current) return '';
      const isOpenFile = scopeRef.current === targetScope || (Boolean(res.path) && res.path === configPath);
      if (isOpenFile && workspaceRef.current === targetWorkspace && configSeqRef.current === startConfigSeq && typeof res.content === 'string') {
        setEditorText(res.content);
        setSavedText(res.content);
        setConfigExists(true);
        if (res.path) setConfigPath(res.path);
        setEditorContext({ scope: scopeRef.current, workspace: targetWorkspace });
      }
      if (res.servers && workspaceRef.current === targetWorkspace && statusSeqRef.current === startStatusSeq) {
        setLoadedStatus({ workspace: targetWorkspace, servers: res.servers, configErrors: res.configErrors ?? [] });
        setStatusError('');
      }
      const appliedCount = (res.imported?.length ?? 0) + (res.overwritten?.length ?? 0);
      const skippedCount = res.skipped?.length ?? 0;
      store.pushToast(
        isEn
          ? `Imported ${appliedCount} MCP server${appliedCount === 1 ? '' : 's'}${skippedCount > 0 ? ` (${skippedCount} skipped)` : ''}`
          : `已导入 ${appliedCount} 项 MCP 服务${skippedCount > 0 ? `（跳过 ${skippedCount} 项）` : ''}`,
      );
      if (appliedCount > 0) void store.refreshCompiledPrompt(true);
      return '';
    } finally {
      if (mountedRef.current && saveSeq === saveSeqRef.current) {
        setSavingConfig(false);
      }
    }
  };

  const validationErrorMessage = serverSaveError || (!clientValidation.ok ? (clientValidation.message ?? '') : '');

  const editingBlocked = savingConfig || loadingConfig || loadingStatus || approvingWorkspace;

  return (
    <div className="settings-pane-stack" data-testid="local-mcp-panel">
      <div className="settings-sub-back-bar" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
          <button type="button" className="btn btn-compact btn-subtle" onClick={onBack}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Plugins' : '返回执行器与插件'}</span>
          </button>
          <strong>{isEn ? 'Local MCP' : '本地 MCP 服务'}</strong>
        </div>
        {isServerHub ? (
          <div className="local-mcp-server-meta">
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={loadingStatus || savingConfig}
              onClick={() => void refreshStatus()}
            >
              <IconRefresh size={13} />
              <span>{loadingStatus ? (isEn ? 'Probing…' : '探测中…') : (isEn ? 'Refresh' : '刷新状态')}</span>
            </button>
            <button type="button" className="btn btn-compact btn-subtle" disabled={editingBlocked} onClick={() => setImportingFor(activeWorkspace)}>
              <IconDownload size={13} />
              <span>{isEn ? 'Import' : '导入'}</span>
            </button>
            <button type="button" className="btn btn-compact btn-subtle" disabled={editingBlocked} onClick={() => setAddingFor(activeWorkspace)}>
              <IconPlus size={13} />
              <span>{isEn ? 'Add' : '添加'}</span>
            </button>
          </div>
        ) : null}
      </div>

      {!isServerHub ? (
        <SettingsSection title={isEn ? 'Local MCP Servers' : '本地 MCP 服务'}>
          <div className="settings-inline-pad">
            <p className="muted-text" style={{ margin: 0, fontSize: '0.84375rem', lineHeight: 1.55 }}>
              {isEn
                ? 'Local MCP server probing and mcp.json editing are available when connected to the local Osmat server hub.'
                : '本地 MCP 服务探测与 mcp.json 编辑器仅在连接本机 Osmat 控制面（server-hub）时可用。'}
            </p>
          </div>
        </SettingsSection>
      ) : (
        <>
          <SettingsSection title={isEn ? 'Live Server Status' : '实时服务状态'}>
            {statusError ? (
              <div className="settings-inline-pad">
                <div className="local-mcp-error-box" role="alert">
                  <IconAlertFence size={14} style={{ flexShrink: 0 }} />
                  <span>{statusError}</span>
                </div>
              </div>
            ) : null}

            {configErrors.length > 0 ? (
              <div className="settings-inline-pad" style={{ paddingBottom: servers.length > 0 ? 10 : 18 }}>
                {configErrors.map((ce) => (
                  <div key={`${ce.scope}-${ce.path}`} className="local-mcp-error-box" role="alert">
                    <IconAlertFence size={14} style={{ flexShrink: 0 }} />
                    <span>{isEn ? ce.message : ce.messageZh}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {loadingStatus && servers.length === 0 ? (
              <div className="settings-inline-pad">
                <div className="osmat-skeleton-card" style={{ height: 76 }} />
              </div>
            ) : servers.length === 0 ? statusError ? null : (
              <div className="settings-inline-pad">
                <div className="local-mcp-empty">
                  <IconPlug size={16} />
                  <span>
                    {isEn
                      ? 'No local MCP servers configured yet. Use Import or Add above, or edit mcp.json below.'
                      : '暂未配置本地 MCP 服务。点右上角"导入"或"添加"，或在下方直接编辑 mcp.json。'}
                  </span>
                </div>
              </div>
            ) : (
              <div>
                {servers.map((srv, idx) => {
                  const reconnecting = reconnectingMap[srv.name] === true;
                  const toolsExpanded = expandedTools[srv.name] === true;
                  const statusTone =
                    srv.status === 'connected'
                      ? 'pill pill-ok'
                      : srv.status === 'failed'
                        ? 'pill pill-danger'
                        : srv.status === 'unapproved'
                          ? 'pill pill-warn'
                          : 'pill pill-muted';
                  const statusLabel =
                    reconnecting
                      ? (isEn ? 'Reconnecting…' : '重连中…')
                      : srv.status === 'connected'
                        ? (isEn ? 'Connected' : '已连接')
                        : srv.status === 'failed'
                          ? (isEn ? 'Failed' : '连接失败')
                          : srv.status === 'unapproved'
                            ? (isEn ? 'Unapproved' : '待授权')
                            : (isEn ? 'Disabled' : '已禁用');
                  const scopeLabel = srv.scope === 'workspace' ? (isEn ? 'Workspace' : '工作区') : (isEn ? 'Global' : '全局');

                  return (
                    <div key={`${srv.scope}:${srv.name}`}>
                      {idx > 0 ? <SettingsDivider /> : null}
                      <div className="local-mcp-server-row" data-mcp-server={srv.name} data-mcp-status={srv.status}>
                        <div className="local-mcp-server-head">
                          <div className="local-mcp-server-meta">
                            <code className="local-mcp-server-name">{srv.name}</code>
                            <span className={srv.scope === 'workspace' ? 'pill pill-ok' : 'pill pill-muted'}>
                              {scopeLabel}
                            </span>
                            <span className="pill pill-muted">{srv.transport}</span>
                            <span className={statusTone}>{statusLabel}</span>
                            {srv.status === 'connected' ? (
                              <span className="pill pill-muted tabular">
                                {isEn ? `${srv.toolCount} tools` : `${srv.toolCount} 个工具`}
                              </span>
                            ) : null}
                          </div>
                          <div className="local-mcp-server-meta">
                            {srv.status === 'unapproved' ? (
                              <button
                                type="button"
                                className="btn btn-compact btn-primary"
                                disabled={approvingWorkspace || editingBlocked}
                                onClick={() => void handleApproveWorkspace()}
                              >
                                <IconCheck size={13} />
                                <span>{approvingWorkspace ? (isEn ? 'Approving…' : '授权中…') : (isEn ? 'Approve' : '信任并启用')}</span>
                              </button>
                            ) : srv.status !== 'disabled' ? (
                              <button
                                type="button"
                                className="btn btn-compact btn-subtle"
                                disabled={reconnecting || editingBlocked}
                                onClick={() => void handleReconnect(srv.name)}
                              >
                                <IconRefresh size={13} />
                                <span>{reconnecting ? (isEn ? 'Reconnecting…' : '重连中…') : (isEn ? 'Reconnect' : '重连')}</span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn btn-compact btn-subtle"
                              aria-label={isEn ? `Delete ${srv.name}` : `删除 ${srv.name}`}
                              disabled={reconnecting || editingBlocked}
                              onClick={() => setRemoving(srv)}
                            >
                              <IconTrash size={13} />
                            </button>
                            <ModernSwitch
                              checked={srv.status !== 'disabled' && srv.status !== 'unapproved'}
                              disabled={reconnecting || editingBlocked || srv.status === 'unapproved'}
                              ariaLabel={isEn ? `Enable ${srv.name}` : `启用 ${srv.name}`}
                              onChange={(enabled) => void editServerFromRow(srv.scope, { type: 'toggle', name: srv.name, enabled })}
                            />
                          </div>
                        </div>

                        {srv.error ? (
                          <div className="local-mcp-error-box" role="alert">
                            <IconAlertFence size={14} style={{ flexShrink: 0 }} />
                            <span>{srv.error}</span>
                          </div>
                        ) : null}

                        {srv.status === 'connected' && srv.tools.length > 0 ? (
                          <div className="local-mcp-tools-wrap">
                            <button
                              type="button"
                              className="local-mcp-tools-toggle"
                              aria-expanded={toolsExpanded}
                              onClick={() => setExpandedTools((prev) => ({ ...prev, [srv.name]: !toolsExpanded }))}
                            >
                              {toolsExpanded
                                ? (isEn ? 'Hide discovered tools' : '收起已发现工具')
                                : (isEn ? `Show ${srv.tools.length} tools` : `查看 ${srv.tools.length} 个工具`)}
                            </button>
                            {toolsExpanded ? (
                              <div className="local-mcp-tools-list">
                                {srv.tools.map((tool) => (
                                  <div key={tool.name} className="local-mcp-tool-item">
                                    <code>{tool.name}</code>
                                    {tool.description ? <span className="muted-text">{tool.description}</span> : null}
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </SettingsSection>

          <SettingsSection title={isEn ? 'mcp.json Configuration Editor' : 'mcp.json 配置编辑器'}>
            <div className="settings-inline-pad settings-inline-form">
              <div className="local-mcp-editor-toolbar">
                <SegmentedControl<LocalMcpScope>
                  ariaLabel={isEn ? 'MCP config scope' : 'MCP 配置作用域'}
                  compact
                  disabled={savingConfig}
                  value={scope}
                  onChange={(next) => {
                    if (savingConfig || next === scope) return;
                    setScope(next);
                    setEditorContext(null);
                    setServerSaveError('');
                  }}
                  options={[
                    { value: 'global', label: isEn ? 'Global' : '全局 (~/.Osmat)' },
                    { value: 'workspace', label: isEn ? 'Workspace' : '工作区 (.Osmat)' },
                  ]}
                />
                {!configExists && !loadingConfig ? (
                  <span className="pill pill-muted">{isEn ? 'Not created yet' : '尚未创建'}</span>
                ) : null}
              </div>

              {configPath ? (
                <div className="local-mcp-path-row">
                  <code className="local-mcp-path-code">{configPath}</code>
                </div>
              ) : null}

              <div className="field-shell" style={{ alignItems: 'stretch' }}>
                <label htmlFor={`${baseId}-mcp-json`} className="visually-hidden">
                  {isEn ? 'mcp.json raw JSON' : 'mcp.json 原始配置'}
                </label>
                <textarea
                  id={`${baseId}-mcp-json`}
                  className="field-textarea mono local-mcp-json-textarea"
                  rows={12}
                  spellCheck={false}
                  disabled={loadingConfig || savingConfig}
                  aria-invalid={Boolean(validationErrorMessage)}
                  value={editorText}
                  onChange={(e) => {
                    setEditorText(e.target.value);
                    if (serverSaveError) setServerSaveError('');
                  }}
                />
              </div>

              {validationErrorMessage ? (
                <div className="local-mcp-error-box" role="alert" data-testid="local-mcp-validation-error">
                  <IconAlertFence size={14} style={{ flexShrink: 0 }} />
                  <span>{validationErrorMessage}</span>
                </div>
              ) : (
                <div className="local-mcp-valid-hint">
                  <IconCheck size={14} />
                  <span className="tabular">
                    {isEn
                      ? `Valid mcpServers JSON (${clientValidation.serverCount ?? 0} configured)`
                      : `JSON 与 mcpServers 结构校验通过（共 ${clientValidation.serverCount ?? 0} 项服务）`}
                  </span>
                </div>
              )}

              <div className="settings-inline-actions">
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  disabled={loadingConfig || savingConfig || !isDirty}
                  onClick={() => {
                    setEditorText(savedText);
                    setServerSaveError('');
                  }}
                >
                  <span>{isEn ? 'Reset' : '还原'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  disabled={loadingConfig || savingConfig || !editorMatchesActiveScope}
                  onClick={() => void handleSaveAndReload()}
                >
                  <span>{savingConfig ? (isEn ? 'Saving…' : '保存并重载中…') : (isEn ? 'Save & Reload' : '保存并重载')}</span>
                </button>
              </div>
            </div>
          </SettingsSection>
          {addingFor === activeWorkspace ? (
            <LocalMcpAddDialog
              canUseWorkspace={Boolean(activeWorkspace)}
              onClose={() => setAddingFor(null)}
              onAdd={(targetScope, name, entry) => editServer(targetScope, { type: 'add', name, entry })}
            />
          ) : null}
          {importingFor === activeWorkspace ? (
            <LocalMcpImportDialog
              canUseWorkspace={Boolean(activeWorkspace)}
              workspacePath={activeWorkspace || undefined}
              initialScope={scope}
              onClose={() => setImportingFor(null)}
              onImport={handleImportServers}
            />
          ) : null}
          {removing && servers.includes(removing) ? (
            <LocalMcpRemoveDialog
              name={removing.name}
              scope={removing.scope}
              onClose={() => setRemoving(null)}
              onRemove={() => void editServerFromRow(removing.scope, { type: 'remove', name: removing.name })}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

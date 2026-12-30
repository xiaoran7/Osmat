/**
 * Dialogs for adding, importing, and deleting local MCP servers (`LocalMcpDialogs.tsx`).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n/messages';
import {
  discoverLocalMcpConfigs,
  type LocalMcpConflictAction,
  type LocalMcpDiscoveredCandidate,
  type LocalMcpImportSelection,
  type LocalMcpScope,
} from '../state/localMcpApi';
import { buildLocalMcpEntry, type LocalMcpDraft } from '../state/localMcpEdit';
import { IconAlertFence, IconRefresh } from './Icons';
import { ModalDialog, SegmentedControl } from './Primitives';

export function LocalMcpAddDialog({
  canUseWorkspace,
  initialScope = 'global',
  initialDraft,
  onClose,
  onAdd,
}: {
  canUseWorkspace: boolean;
  initialScope?: LocalMcpScope;
  initialDraft?: Partial<LocalMcpDraft>;
  onClose: () => void;
  /** Returns what went wrong, or an empty string once saved. */
  onAdd: (scope: LocalMcpScope, name: string, entry: Record<string, unknown>) => Promise<string>;
}) {
  const id = useId();
  const isEn = useI18n().locale === 'en';
  const [scope, setScope] = useState<LocalMcpScope>(canUseWorkspace ? initialScope : 'global');
  const [draft, setDraft] = useState<LocalMcpDraft>(() => ({
    name: initialDraft?.name ?? '',
    transport: initialDraft?.transport ?? 'stdio',
    command: initialDraft?.command ?? '',
    args: initialDraft?.args ?? '',
    url: initialDraft?.url ?? '',
    pairs: initialDraft?.pairs ?? '',
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isHttp = draft.transport === 'http';
  const patch = (next: Partial<LocalMcpDraft>) => { setDraft((prev) => ({ ...prev, ...next })); setError(''); };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const built = buildLocalMcpEntry(draft, isEn);
    if (!built.ok) { setError(built.message); return; }
    setBusy(true);
    try {
      const problem = await onAdd(scope, draft.name.trim(), built.entry);
      if (problem) setError(problem);
      else onClose();
    } finally {
      setBusy(false);
    }
  };

  const text = (key: 'name' | 'command' | 'url', label: string, placeholder: string) => (
    <label className="local-mcp-field" htmlFor={`${id}-${key}`}>
      <span>{label}</span>
      <span className="field-shell">
        <input id={`${id}-${key}`} className="field-input" required autoComplete="off" spellCheck={false} placeholder={placeholder} value={draft[key]} onChange={(e) => patch({ [key]: e.target.value })} />
      </span>
    </label>
  );
  const area = (key: 'args' | 'pairs', label: string, placeholder: string) => (
    <label className="local-mcp-field" htmlFor={`${id}-${key}`}>
      <span>{label}</span>
      <span className="field-shell" style={{ alignItems: 'stretch' }}>
        <textarea id={`${id}-${key}`} className="field-textarea mono" rows={3} spellCheck={false} placeholder={placeholder} value={draft[key]} onChange={(e) => patch({ [key]: e.target.value })} />
      </span>
    </label>
  );

  return (
    <ModalDialog open onClose={onClose} titleId={`${id}-title`} title={isEn ? 'Add MCP server' : '添加 MCP 服务'}>
      <form className="local-mcp-form" onSubmit={(e) => void submit(e)}>
        {text('name', isEn ? 'Name' : '名称', 'filesystem')}
        <SegmentedControl<LocalMcpScope>
          ariaLabel={isEn ? 'Save to' : '保存到'}
          compact
          value={scope}
          onChange={(next) => { setScope(next); setError(''); }}
          options={[
            { value: 'global', label: isEn ? 'Global' : '全局' },
            ...(canUseWorkspace ? [{ value: 'workspace' as const, label: isEn ? 'This workspace' : '当前工作区' }] : []),
          ]}
        />
        <SegmentedControl<LocalMcpDraft['transport']>
          ariaLabel={isEn ? 'Connection type' : '连接方式'}
          compact
          value={draft.transport}
          onChange={(next) => patch({ transport: next, pairs: '' })}
          options={[
            { value: 'stdio', label: isEn ? 'Local command' : '本机命令' },
            { value: 'http', label: isEn ? 'URL' : '网址' },
          ]}
        />
        {isHttp ? text('url', isEn ? 'URL' : '网址', 'https://example.com/mcp') : (
          <>
            {text('command', isEn ? 'Command' : '命令', 'npx')}
            {area('args', isEn ? 'Arguments, one per line' : '参数，每行一个', '-y\n@modelcontextprotocol/server-filesystem')}
          </>
        )}
        {isHttp
          ? area('pairs', isEn ? 'Request headers, one per line (optional)' : '请求头，每行一个（可选）', 'Authorization: Bearer …')
          : area('pairs', isEn ? 'Environment variables, one per line (optional)' : '环境变量，每行一个（可选）', 'API_KEY=…')}
        <p className="muted-text" data-testid="local-mcp-add-warning">
          {isHttp
            ? (isEn ? 'Headers are stored unencrypted in mcp.json.' : '请求头会以明文写入 mcp.json。')
            : scope === 'workspace'
              ? (isEn
                  ? 'Saving writes this command to .Osmat/mcp.json. Workspace servers require explicit SHA-256 trust approval before execution, and variables are stored unencrypted.'
                  : '保存后会写入工作区 .Osmat/mcp.json。工作区服务需先通过 SHA-256 信任授权才会执行，且环境变量以明文保存。')
              : (isEn
                  ? 'Saving runs this command on the computer running Osmat. Variables are stored unencrypted in mcp.json.'
                  : '保存后会在运行 Osmat 的电脑上执行这条命令。环境变量会以明文写入 mcp.json。')}
        </p>
        {error ? (
          <div className="local-mcp-error-box" role="alert">
            <IconAlertFence size={14} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        ) : null}
        <div className="settings-inline-actions">
          <button type="button" className="btn btn-compact btn-subtle" onClick={onClose}>{isEn ? 'Cancel' : '取消'}</button>
          <button type="submit" className="btn btn-compact btn-primary" disabled={busy}>
            {busy ? (isEn ? 'Saving…' : '保存并连接中…') : (isEn ? 'Add' : '添加')}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function LocalMcpRemoveDialog({ name, scope, onClose, onRemove }: {
  name: string;
  scope: LocalMcpScope;
  onClose: () => void;
  onRemove: () => void;
}) {
  const id = useId();
  const isEn = useI18n().locale === 'en';
  return (
    <ModalDialog open onClose={onClose} titleId={id} title={isEn ? `Delete "${name}"?` : `删除 "${name}"？`}>
      <p className="muted-text" style={{ margin: 0 }}>
        {scope === 'workspace'
          ? (isEn ? 'Its settings, including any keys, are removed from this workspace\'s mcp.json. A global server with the same name takes over.' : '它的配置（含密钥）会从当前工作区的 mcp.json 中移除。如果全局有同名服务，会改用全局的。')
          : (isEn ? 'Its settings, including any keys, are removed from the global mcp.json.' : '它的配置（含密钥）会从全局 mcp.json 中移除。')}
      </p>
      <div className="settings-inline-actions">
        <button type="button" className="btn btn-compact btn-subtle" onClick={onClose}>{isEn ? 'Cancel' : '取消'}</button>
        <button type="button" className="btn btn-compact btn-danger" onClick={() => { onClose(); onRemove(); }}>{isEn ? 'Delete' : '删除'}</button>
      </div>
    </ModalDialog>
  );
}

function candidateKey(c: Pick<LocalMcpDiscoveredCandidate, 'sourceId' | 'name'>): string {
  return `${c.sourceId}\0${c.name}`;
}

function buildDefaultImportState(
  candidates: LocalMcpDiscoveredCandidate[],
  targetScope: LocalMcpScope,
): { selected: Record<string, boolean>; conflictActions: Record<string, LocalMcpConflictAction> } {
  const selected: Record<string, boolean> = {};
  const conflictActions: Record<string, LocalMcpConflictAction> = {};
  const seenNames = new Set<string>();
  for (const item of candidates) {
    const key = candidateKey(item);
    const trimmedName = item.name.trim();
    const shouldSelect = !item.conflict[targetScope] && Boolean(trimmedName) && !seenNames.has(trimmedName);
    if (shouldSelect) seenNames.add(trimmedName);
    selected[key] = shouldSelect;
    conflictActions[key] = 'skip';
  }
  return { selected, conflictActions };
}

export function LocalMcpImportDialog({
  canUseWorkspace,
  workspacePath,
  initialScope = 'global',
  onClose,
  onImport,
}: {
  canUseWorkspace: boolean;
  workspacePath?: string;
  initialScope?: LocalMcpScope;
  onClose: () => void;
  /** Returns what went wrong, or an empty string once imported. */
  onImport: (scope: LocalMcpScope, selections: LocalMcpImportSelection[]) => Promise<string>;
}) {
  const id = useId();
  const isEn = useI18n().locale === 'en';
  const [scope, setScope] = useState<LocalMcpScope>(canUseWorkspace ? initialScope : 'global');
  const [scanning, setScanning] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [candidates, setCandidates] = useState<LocalMcpDiscoveredCandidate[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [conflictActions, setConflictActions] = useState<Record<string, LocalMcpConflictAction>>({});

  const mountedRef = useRef(true);
  const scanSeqRef = useRef(0);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scopeRef = useRef<LocalMcpScope>(scope);
  scopeRef.current = scope;

  const runScan = useCallback(async () => {
    scanAbortRef.current?.abort();
    const ctrl = new AbortController();
    scanAbortRef.current = ctrl;
    const seq = ++scanSeqRef.current;
    setScanning(true);
    setError('');
    try {
      const res = await discoverLocalMcpConfigs(workspacePath || undefined, ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || seq !== scanSeqRef.current) return;
      if (res.ok) {
        setCandidates(res.candidates);
        const defaults = buildDefaultImportState(res.candidates, scopeRef.current);
        setSelected(defaults.selected);
        setConflictActions(defaults.conflictActions);
      } else {
        setCandidates([]);
        setError(
          isEn
            ? (res.message || 'Failed to scan local MCP configs.')
            : (res.messageZh || res.message || '扫描本机 MCP 配置失败。'),
        );
      }
    } finally {
      if (mountedRef.current && seq === scanSeqRef.current && !ctrl.signal.aborted) {
        setScanning(false);
      }
    }
  }, [isEn, workspacePath]);

  useEffect(() => {
    mountedRef.current = true;
    void runScan();
    return () => {
      mountedRef.current = false;
      scanAbortRef.current?.abort();
    };
  }, [runScan]);

  const duplicateNames = new Set<string>();
  const nameCounts = new Map<string, number>();
  for (const item of candidates) {
    const trimmed = item.name.trim();
    if (!trimmed) continue;
    const nextCount = (nameCounts.get(trimmed) ?? 0) + 1;
    nameCounts.set(trimmed, nextCount);
    if (nextCount > 1) duplicateNames.add(trimmed);
  }

  const selectedCandidates = candidates.filter((c) => selected[candidateKey(c)] === true);
  const actionableCount = selectedCandidates.filter(
    (c) => !c.conflict[scope] || (conflictActions[candidateKey(c)] ?? 'skip') === 'overwrite',
  ).length;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || scanning || selectedCandidates.length === 0) return;
    setBusy(true);
    setError('');
    try {
      const selections: LocalMcpImportSelection[] = selectedCandidates.map((c) => {
        const key = candidateKey(c);
        return {
          sourceId: c.sourceId,
          serverName: c.name,
          ...(c.conflict[scope] ? { conflictAction: conflictActions[key] ?? 'skip' } : {}),
        };
      });
      const problem = await onImport(scope, selections);
      if (!mountedRef.current) return;
      if (problem) setError(problem);
      else onClose();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <ModalDialog open onClose={onClose} titleId={`${id}-title`} title={isEn ? 'Import local MCP servers' : '导入本机 MCP 服务'}>
      <form className="local-mcp-form" onSubmit={(e) => void submit(e)}>
        <div className="local-mcp-import-toolbar">
          <SegmentedControl<LocalMcpScope>
            ariaLabel={isEn ? 'Import to' : '导入到'}
            compact
            disabled={busy}
            value={scope}
            onChange={(next) => {
              if (next === scope) return;
              setScope(next);
              const defaults = buildDefaultImportState(candidates, next);
              setSelected(defaults.selected);
              setConflictActions(defaults.conflictActions);
              setError('');
            }}
            options={[
              { value: 'global', label: isEn ? 'Global' : '全局' },
              ...(canUseWorkspace ? [{ value: 'workspace' as const, label: isEn ? 'This workspace' : '当前工作区' }] : []),
            ]}
          />
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            disabled={scanning || busy}
            onClick={() => void runScan()}
          >
            <IconRefresh size={13} />
            <span>{scanning ? (isEn ? 'Scanning…' : '扫描中…') : (isEn ? 'Rescan' : '重新扫描')}</span>
          </button>
        </div>

        {scanning ? (
          <div className="osmat-skeleton-card" style={{ height: 112 }} />
        ) : candidates.length === 0 ? (
          <p className="muted-text">
            {isEn
              ? 'No external MCP servers were found in Claude, Cursor, Windsurf, VS Code, Gemini CLI, Codex, OpenCode, or Qwen Code configs.'
              : '未在 Claude、Cursor、Windsurf、VS Code、Gemini CLI、Codex、OpenCode 或 Qwen Code 配置中发现可导入的 MCP 服务。'}
          </p>
        ) : (
          <div className="local-mcp-import-list" data-testid="local-mcp-import-list">
            {candidates.map((item) => {
              const key = candidateKey(item);
              const trimmedName = item.name.trim();
              const checked = selected[key] === true;
              const isConflict = item.conflict[scope];
              const isDuplicateName = duplicateNames.has(trimmedName);
              const action = conflictActions[key] ?? 'skip';
              const targetSummary =
                item.transport === 'http'
                  ? (item.url ?? '')
                  : [item.command ?? '', ...(item.args ?? [])].filter(Boolean).join(' ');
              const secretCount = item.transport === 'http' ? item.headerKeys.length : item.envKeys.length;
              const secretLabel =
                secretCount > 0
                  ? item.transport === 'http'
                    ? (isEn ? `${secretCount} header${secretCount === 1 ? '' : 's'}` : `${secretCount} 个请求头`)
                    : (isEn ? `${secretCount} env var${secretCount === 1 ? '' : 's'}` : `${secretCount} 个环境变量`)
                  : '';

              return (
                <div key={key} className="local-mcp-import-item" data-import-candidate={`${item.sourceId}:${item.name}`}>
                  <label className="local-mcp-import-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={(e) => {
                        const nextChecked = e.target.checked;
                        setSelected((prev) => {
                          const next: Record<string, boolean> = { ...prev, [key]: nextChecked };
                          if (nextChecked && trimmedName) {
                            for (const other of candidates) {
                              const otherKey = candidateKey(other);
                              if (otherKey !== key && other.name.trim() === trimmedName) {
                                next[otherKey] = false;
                              }
                            }
                          }
                          return next;
                        });
                        setError('');
                      }}
                    />
                    <span className="local-mcp-import-main">
                      <span className="local-mcp-server-meta">
                        <code className="local-mcp-server-name">{item.name}</code>
                        <span className="pill pill-muted">{item.sourceLabel}</span>
                        <span className="pill pill-muted">{item.transport}</span>
                        {secretLabel ? <span className="pill pill-muted tabular">{secretLabel}</span> : null}
                        {isDuplicateName ? (
                          <span className="pill pill-warn">{isEn ? 'Same name' : '同名来源'}</span>
                        ) : null}
                        {isConflict ? (
                          <span className="pill pill-warn">{isEn ? 'Exists' : '已存在'}</span>
                        ) : null}
                      </span>
                      {targetSummary ? (
                        <code className="local-mcp-import-target">{targetSummary}</code>
                      ) : null}
                    </span>
                  </label>
                  {isConflict && checked ? (
                    <div className="local-mcp-import-conflict-row">
                      <SegmentedControl<LocalMcpConflictAction>
                        ariaLabel={isEn ? `Conflict action for ${item.name}` : `${item.name} 冲突处理`}
                        compact
                        disabled={busy}
                        value={action}
                        onChange={(next) => {
                          setConflictActions((prev) => ({ ...prev, [key]: next }));
                          setError('');
                        }}
                        options={[
                          { value: 'skip', label: isEn ? 'Skip' : '跳过' },
                          { value: 'overwrite', label: isEn ? 'Overwrite' : '覆盖' },
                        ]}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {error ? (
          <div className="local-mcp-error-box" role="alert">
            <IconAlertFence size={14} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        ) : null}

        <div className="settings-inline-actions">
          <button type="button" className="btn btn-compact btn-subtle" onClick={onClose}>
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="submit"
            className="btn btn-compact btn-primary"
            disabled={busy || scanning || actionableCount === 0}
          >
            {busy
              ? (isEn ? 'Importing…' : '导入中…')
              : (isEn ? `Import (${actionableCount})` : `导入 (${actionableCount})`)}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

/**
 * Dialogs for adding and deleting one local MCP server (`LocalMcpDialogs.tsx`).
 * Author: Tanner
 */
import { useId, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n/messages';
import type { LocalMcpScope } from '../state/localMcpApi';
import { buildLocalMcpEntry, type LocalMcpDraft } from '../state/localMcpEdit';
import { IconAlertFence } from './Icons';
import { ModalDialog, SegmentedControl } from './Primitives';

export function LocalMcpAddDialog({ canUseWorkspace, onClose, onAdd }: {
  canUseWorkspace: boolean;
  onClose: () => void;
  /** Returns what went wrong, or an empty string once saved. */
  onAdd: (scope: LocalMcpScope, name: string, entry: Record<string, unknown>) => Promise<string>;
}) {
  const id = useId();
  const isEn = useI18n().locale === 'en';
  const [scope, setScope] = useState<LocalMcpScope>('global');
  const [draft, setDraft] = useState<LocalMcpDraft>({ name: '', transport: 'stdio', command: '', args: '', url: '', pairs: '' });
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
        <p className="muted-text">
          {isHttp
            ? (isEn ? 'Headers are stored unencrypted in mcp.json.' : '请求头会以明文写入 mcp.json。')
            : (isEn ? 'Saving runs this command on the computer running Osmat. Variables are stored unencrypted in mcp.json.' : '保存后会在运行 Osmat 的电脑上执行这条命令。环境变量会以明文写入 mcp.json。')}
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

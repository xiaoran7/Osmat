/**
 * Standing assistants with their own persona and memory (`SettingsBotsPanel.tsx`).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { BotView } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { IconArrowLeft } from './Icons';
import { InlineErrorBanner, ModalDialog, SettingsDivider, SettingsFieldRow, SettingsSection } from './Primitives';

export function SettingsBotsPanel({ store, onBack, onOpenSession }: {
  store: OsmatProductStore;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const baseId = useId();
  const [bots, setBots] = useState<BotView[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [retryingLoad, setRetryingLoad] = useState(false);
  const listReqSeqRef = useRef(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<BotView | null>(null);
  const [editing, setEditing] = useState<BotView | 'new' | null>(null);
  const [memoryOf, setMemoryOf] = useState('');
  const [name, setName] = useState('');
  const [persona, setPersona] = useState('');
  const [modelId, setModelId] = useState('');

  const loadFailed = isEn ? 'Could not load assistants. Check the connection to the local service.' : '无法读取助手，请检查与本机服务的连接。';
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const seq = ++listReqSeqRef.current;
    const res = await fetchProductJson(resolveHubApiUrl('/v1/bots'), { signal });
    if (signal?.aborted || seq !== listReqSeqRef.current) return;
    if (!res.ok || !Array.isArray(res.data?.bots)) return setLoadError(loadFailed);
    setLoadError('');
    setBots(res.data.bots as BotView[]);
  }, [loadFailed]);

  const retryLoad = async () => {
    if (retryingLoad) return;
    setRetryingLoad(true);
    try {
      await refresh();
    } finally {
      setRetryingLoad(false);
    }
  };

  useEffect(() => {
    const ctrl = new AbortController();
    void refresh(ctrl.signal);
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(ctrl.signal); }, 5_000);
    return () => { window.clearInterval(timer); ctrl.abort(); };
  }, [refresh]);

  const send = async (path: string, init: RequestInit): Promise<BotView | true | null> => {
    setBusy(true);
    const res = await fetchProductJson(resolveHubApiUrl(`/v1/bots${path}`), init, 10_000);
    setBusy(false);
    if (!res.ok) {
      setError(typeof res.data?.message === 'string' ? res.data.message : (isEn ? 'The request failed.' : '操作失败，请重试。'));
      return null;
    }
    setError('');
    await refresh();
    return (res.data?.bot as BotView | undefined) ?? true;
  };

  const confirmDelete = async () => {
    if (!deleting || busy) return;
    const target = deleting;
    try {
      const removed = await send(`/${target.id}`, { method: 'DELETE' });
      if (removed && memoryOf === target.id) setMemoryOf('');
    } finally {
      setDeleting(null);
    }
  };

  const openForm = (bot: BotView | 'new') => {
    setEditing(bot);
    setError('');
    setName(bot === 'new' ? '' : bot.name);
    setPersona(bot === 'new' ? '' : bot.persona);
    setModelId(store.selectedModelId);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const saved = editing === 'new'
      ? await send('', jsonPost('POST', { name, persona, modelId, workspacePath: store.selectedWorkspacePath }))
      : await send(`/${editing.id}`, jsonPost('PATCH', { name, persona }));
    if (saved) setEditing(null);
  };

  const restart = async (bot: BotView) => {
    // A deleted conversation leaves no model or workspace to carry over.
    const input = bot.sessionId ? {} : { modelId: store.selectedModelId, workspacePath: store.selectedWorkspacePath };
    const moved = await send(`/${bot.id}/session`, jsonPost('POST', input));
    if (moved && moved !== true && moved.sessionId) onOpenSession(moved.sessionId);
  };

  const modelLabel = (id: string) => store.models.find((model) => model.id === id)?.displayName ?? id;
  const label = { name: isEn ? 'Name' : '名称', persona: isEn ? 'Persona' : '设定', model: isEn ? 'Model' : '模型' };

  return (
    <div className="settings-pane-stack">
      <div className="settings-sub-back-bar">
        <button type="button" className="btn btn-compact btn-subtle" onClick={editing ? () => { setEditing(null); setError(''); } : onBack}>
          <IconArrowLeft size={14} />
          <span>{editing ? (isEn ? 'Back to assistants' : '返回助手列表') : (isEn ? 'Back to Plugins' : '返回执行器与设备')}</span>
        </button>
        <strong>{isEn ? 'Assistants' : '常驻助手'}</strong>
      </div>
      {editing ? (
        <>
          {error ? <p className="settings-form-error" role="alert">{error}</p> : null}
          <form className="settings-pane-stack" onSubmit={(event) => { void submit(event); }}>
            <SettingsSection title={editing === 'new' ? (isEn ? 'New assistant' : '新建助手') : (isEn ? 'Edit assistant' : '编辑助手')}>
              <SettingsFieldRow title={label.name}>
                <input className="field-input" aria-label={label.name} required maxLength={40} value={name} onChange={(event) => setName(event.target.value)} />
              </SettingsFieldRow>
              <SettingsDivider />
              <SettingsFieldRow title={label.persona} detail={isEn ? 'Who it is, what it looks after, how it should answer.' : '写明它是谁、负责什么、怎么回答。'}>
                <textarea className="field-textarea" aria-label={label.persona} rows={6} required maxLength={8000} value={persona} onChange={(event) => setPersona(event.target.value)} />
              </SettingsFieldRow>
              {editing === 'new' ? (
                <>
                  <SettingsDivider />
                  <SettingsFieldRow title={label.model} detail={isEn ? 'You can change it later in its conversation.' : '以后可以在它的对话里更换。'}>
                    <select className="field-select" aria-label={label.model} value={modelId} onChange={(event) => setModelId(event.target.value)}>
                      <option value="">{isEn ? 'Default model' : '默认模型'}</option>
                      {modelId && !store.models.some((model) => model.id === modelId) ? <option value={modelId}>{modelId}</option> : null}
                      {store.models.map((model) => <option key={model.id} value={model.id}>{model.displayName}</option>)}
                    </select>
                  </SettingsFieldRow>
                </>
              ) : null}
            </SettingsSection>
            <button type="submit" className="btn btn-primary btn-compact" disabled={busy || !name.trim() || !persona.trim()}>{isEn ? 'Save' : '保存'}</button>
          </form>
        </>
      ) : (
        <>
          {loadError ? (
            <InlineErrorBanner
              message={loadError}
              isEn={isEn}
              retrying={retryingLoad}
              onRetry={() => { void retryLoad(); }}
            />
          ) : null}
          {error ? <p className="settings-form-error" role="alert">{error}</p> : null}
          {bots === null && !loadError ? (
            <div
              className="settings-pane-stack"
              role="status"
              aria-busy="true"
              aria-label={isEn ? 'Loading assistants' : '正在加载常驻助手'}
            >
              <div className="osmat-skeleton-card" style={{ height: 148 }} />
              <div className="osmat-skeleton-card" style={{ height: 148 }} />
            </div>
          ) : null}
          {bots?.map((bot) => (
            <SettingsSection key={bot.id} title={bot.name}>
              <div className="ht-field-row" style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-line' }}>
                <span className="ht-row-title">
                  {bot.sessionId ? (bot.modelId ? modelLabel(bot.modelId) : isEn ? 'Default model' : '默认模型') : (isEn ? 'Its conversation was deleted' : '它的对话已被删除')}
                  {bot.running ? (isEn ? ' · Working' : ' · 正在运行') : ''}
                </span>
                <span className="muted-text">{bot.persona.length > 160 ? `${bot.persona.slice(0, 160)}…` : bot.persona}</span>
                {bot.schedules.length ? <span className="muted-text">{`${isEn ? 'Scheduled' : '定时任务'}：${bot.schedules.map((task) => task.enabled ? task.name : `${task.name}${isEn ? ' (off)' : '（已停用）'}`).join(isEn ? ', ' : '、')}`}</span> : null}
              </div>
              <SettingsDivider />
              <div className="ht-row settings-schedule-actions">
                {bot.sessionId ? <button type="button" className="btn btn-compact btn-primary" onClick={() => onOpenSession(bot.sessionId!)}>{isEn ? 'Open conversation' : '打开对话'}</button> : null}
                <button type="button" className="btn btn-compact btn-subtle" disabled={busy || bot.running} onClick={() => { void restart(bot); }}>{isEn ? 'New conversation' : '新对话'}</button>
                <button type="button" className="btn btn-compact btn-subtle" aria-expanded={memoryOf === bot.id} onClick={() => setMemoryOf(memoryOf === bot.id ? '' : bot.id)}>{isEn ? `Memory (${bot.memory.length})` : `记忆（${bot.memory.length}）`}</button>
                <button type="button" className="btn btn-compact btn-subtle" onClick={() => openForm(bot)}>{isEn ? 'Edit' : '编辑'}</button>
                <button type="button" className="btn btn-compact btn-danger" disabled={busy || bot.running} onClick={() => setDeleting(bot)}>{isEn ? 'Delete' : '删除'}</button>
              </div>
              {memoryOf === bot.id ? (
                <ul className="settings-schedule-runs">
                  {bot.memory.length === 0 ? <li>{isEn ? 'Nothing remembered yet' : '还没有记住什么'}</li> : bot.memory.map((entry) => (
                    <li key={entry}>
                      <p>{entry}</p>
                      <button type="button" className="btn btn-compact btn-subtle" disabled={busy || bot.running} aria-label={`${isEn ? 'Forget' : '忘掉'}：${entry}`} onClick={() => { void send(`/${bot.id}/forget`, jsonPost('POST', { entry })); }}>{isEn ? 'Forget' : '忘掉'}</button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </SettingsSection>
          ))}
          {bots?.length === 0 && !loadError ? <p className="settings-schedule-empty">{isEn ? 'No assistants yet. An assistant keeps its own persona, memory and conversation; ask it there to do something on a schedule.' : '还没有助手。每个助手有自己的设定、记忆和对话；想让它定时做事，在对话里直接说就行。'}</p> : null}
          <button type="button" className="btn btn-primary btn-compact" onClick={() => openForm('new')}>{isEn ? 'New assistant' : '新建助手'}</button>
        </>
      )}

      {deleting ? (
        <ModalDialog
          open
          onClose={() => { if (!busy) setDeleting(null); }}
          titleId={`${baseId}-delete-title`}
          title={isEn ? `Delete "${deleting.name}"?` : `删除 "${deleting.name}"？`}
        >
          <p className="muted-text" style={{ margin: 0 }}>
            {isEn
              ? 'Its memory will be removed. Its conversation stays, and its scheduled tasks are switched off.'
              : '它的记忆会被删除。对话会保留，它的定时任务会停用。'}
          </p>
          <div className="settings-inline-actions">
            <button type="button" className="btn btn-compact btn-subtle" disabled={busy} onClick={() => setDeleting(null)}>
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button type="button" className="btn btn-compact btn-danger" disabled={busy} onClick={() => { void confirmDelete(); }}>
              {busy ? (isEn ? 'Deleting…' : '删除中…') : (isEn ? 'Delete' : '删除')}
            </button>
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}

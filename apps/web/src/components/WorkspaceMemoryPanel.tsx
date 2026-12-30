import { useEffect, useState } from 'react';
import { fetchProductJson, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { DetailHelpToggletip } from './DetailHelpTip';
import { InlineErrorBanner, ModernSwitch } from './Primitives';

interface MemoryView {
  automatic: boolean;
  recall: boolean;
  updatedAt: string;
  topics: { fact: string; keys: string[] }[];
  revision: number;
  text: string;
  sources: { sessionId: string; title: string }[];
  running: boolean;
  error?: string;
}

export function WorkspaceMemoryPanel({ store, root, en }: {
  store: OsmatProductStore;
  root: string;
  en: boolean;
}) {
  const [memory, setMemory] = useState<MemoryView>();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState('');
  const [status, setStatus] = useState('');
  const [loadError, setLoadError] = useState('');
  const [preference, setPreference] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const url = resolveHubApiUrl('/v1/memory/dream?workspacePath=' + encodeURIComponent(root));
  const changed = memory && draft !== memory.text;
  const recallLabel = en ? 'Recall in new turns' : '对话时引用记忆';
  const label = en ? 'Auto-summarize memory' : '自动整理记忆';
  const workspace = root || store.hostCapabilities.workspaceRoot;
  const name = workspace?.split(/[\\/]/).filter(Boolean).at(-1);

  async function request(action: string, value = {}, signal?: AbortSignal) {
    setPending(action);
    setStatus('');
    if (action !== 'read') setLoadError('');
    setConfirmClear(false);
    const response = await fetchProductJson(url, action === 'read' ? { signal } : {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, revision: memory?.revision, ...value }),
    }, 65_000);
    if (signal?.aborted) return;
    setPending('');
    const next = response.data?.memory as MemoryView | undefined;
    const error = response.data?.error || next?.error;
    if (next && response.ok) {
      setLoadError('');
      setMemory(next);
      if (action !== 'automatic' && action !== 'recall') {
        setPreference('');
        setDraft(next.text);
      }
    }
    if (error === 'unchanged') setStatus(en ? 'Nothing new to remember.' : '没有新的长期记忆');
    else if (error === 'no_new_turns') setStatus(en ? 'No new messages to summarize.' : '暂无可总结的新消息');
    else if (error === 'conflict') setStatus(en ? 'Summary changed. Cancel edits and refresh to retry.' : '摘要已有更新，请取消编辑或刷新后重试');
    else if (error === 'invalid_summary') setStatus(en ? 'Remove secrets and instructions.' : '请去除凭据或指令性内容');
    else if (error === 'busy' || next?.running) setStatus(en ? 'Task in progress. Try again shortly.' : '有任务正在运行，请稍后再试');
    else if (error === 'dream_failed') setStatus(en ? 'Summary failed. Check the model and endpoint.' : '总结失败，请检查模型与接口配置');
    else if (!response.ok || !next) {
      const msg = en ? 'Workspace memory unavailable.' : '无法访问工作区记忆';
      if (action === 'read' || !memory) setLoadError(msg);
      else setStatus(msg);
    }
    else if (action === 'run') setStatus(en ? 'Summary updated.' : '已完成总结');
    else if (action === 'edit') setStatus(en ? 'Saved.' : '已保存');
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoadError('');
    void request('read', {}, controller.signal);
    return () => controller.abort();
  }, [url]);

  async function savePreference() {
    setPending('preference');
    const result = await store.mutateMemory({ action: 'add', target: 'USER.md', content: preference });
    setPending('');
    if (result.ok) {
      setPreference('');
      setStatus(en ? 'Saved to shared preferences.' : '已保存到通用偏好');
    } else {
      setStatus(en ? 'Could not save preference. Check available space in shared preferences.' : '保存失败，请检查通用偏好的剩余容量');
    }
  }

  const busy = !!pending;
  return (
    <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'minmax(0, 1fr)' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <strong title={workspace} style={{ overflowWrap: 'anywhere' }}>{name || (en ? 'Default workspace' : '默认工作区')}</strong>
        <button type="button" className="btn btn-subtle btn-compact" disabled={busy || !!changed}
          onClick={() => void request('read')}>{en ? 'Refresh' : '刷新'}</button>
      </div>
      {memory && <>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ModernSwitch checked={memory.automatic} disabled={busy} ariaLabel={label}
            onChange={automatic => void request('automatic', { automatic })} />
          {label}
          <DetailHelpToggletip title={label} isEn={en} detail={en
            ? 'After a successful conversation and 2 idle minutes, Osmat updates this workspace summary. Saved summaries inform future turns until cleared.'
            : '开启后，Osmat 对话成功结束并空闲 2 分钟，会自动更新工作区摘要。关闭后，已保存的摘要仍供后续对话参考，直至清除。'} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ModernSwitch checked={memory.recall !== false} disabled={busy} ariaLabel={recallLabel}
            onChange={recall => void request('recall', { recall })} />
          {recallLabel}
          <DetailHelpToggletip title={recallLabel} isEn={en} detail={en
            ? 'Includes the summary and up to three matching details in future Osmat turns. Auto-summarize memory is controlled separately.'
            : '后续 Osmat 对话会引用摘要和最多三条相关细节。自动整理记忆由上方开关单独控制。'} />
        </div>
        <label>
          {en ? 'Memory summary' : '记忆摘要'}
          <span className="field-shell" style={{ marginTop: 6 }}>
            <textarea className="field-textarea" rows={6} maxLength={1200}
              value={draft} disabled={busy} onChange={event => { setDraft(event.target.value); setConfirmClear(false); setPreference(''); }}
              placeholder={en ? 'Add preferences or decisions for this workspace' : '填写项目偏好和已定事项，或用模型立即总结'} />
          </span>
        </label>
        {changed && !!memory.topics?.length && <div role="note">{en ? 'Saving replaces all generated details with your edit.' : '保存修改后，以手写摘要替换已生成的细节。'}</div>}
        <div className="muted-text">{en ? 'Summarizing sends recent user messages to the configured model.' : '总结时会将近期用户消息发送给已配置的模型。'}</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn btn-primary" disabled={busy || !!changed}
            onClick={() => void request('run', { modelId: store.selectedModelId })}>
            {pending === 'run' ? (en ? 'Summarizing…' : '总结中…') : (en ? 'Summarize now' : '立即总结')}
          </button>
          {changed ? <>
            <button type="button" className="btn" disabled={busy}
              onClick={() => void request('edit', { text: draft })}>{en ? 'Save' : '保存修改'}</button>
            <button type="button" className="btn btn-subtle" disabled={busy}
              onClick={() => { setDraft(memory.text); setConfirmClear(false); setPreference(''); setStatus(''); }}>{en ? 'Cancel' : '取消'}</button>
          </> : memory.text && <>
            <button type="button" className="btn btn-subtle" disabled={busy}
              onClick={() => confirmClear ? void request('edit', { text: '' }) : setConfirmClear(true)}>
              {confirmClear ? (en ? 'Confirm clear' : '确认清除') : (en ? 'Clear summary' : '清除摘要')}
            </button>
            {confirmClear && <button type="button" className="btn" onClick={() => setConfirmClear(false)}>{en ? 'Cancel' : '取消'}</button>}
          </>}
        </div>
        {memory.updatedAt && <div className="muted-text">
          {en ? 'Last processed ' : '上次处理于 '}{new Date(memory.updatedAt).toLocaleString(en ? 'en-US' : 'zh-CN')}
        </div>}
        {!!memory.topics?.length && <details>
          <summary>{en ? 'Related details' : '按需召回的细节'} · {memory.topics.length}</summary>
          <div style={{ display: 'grid', gap: 10, marginTop: 8 }}>
            {memory.topics.map(topic => (
              <div key={topic.fact} style={{ display: 'grid', gap: 6, overflowWrap: 'anywhere' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <span>{topic.fact}</span>
                  <button type="button" className="btn btn-subtle btn-compact" disabled={busy || !!changed}
                    onClick={() => setPreference(topic.fact)}>{en ? 'Use across projects' : '设为通用偏好'}</button>
                </div>
                {preference === topic.fact && (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <div className="muted-text">{en
                      ? 'Save this fact to shared preferences for all local projects? Clearing this summary will keep that copy.'
                      : '保存到通用偏好，供本机所有项目使用？清除工作区摘要时会保留这份偏好。'}</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      <button type="button" className="btn btn-primary btn-compact" disabled={busy} onClick={() => void savePreference()}>
                        {en ? 'Save preference' : '保存偏好'}
                      </button>
                      <button type="button" className="btn btn-subtle btn-compact" disabled={busy} onClick={() => setPreference('')}>
                        {en ? 'Cancel' : '取消'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </details>}
        {!!memory.sources.length && <details>
          <summary>{en ? 'Recent source chats' : '近期来源会话'} · {memory.sources.length}</summary>
          {memory.sources.map(source => (
            <button key={source.sessionId} className="btn btn-subtle btn-compact" type="button"
              style={{ maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
              onClick={() => store.selectSession(source.sessionId)}>{source.title}</button>
          ))}
        </details>}
      </>}
      {loadError && (
        <InlineErrorBanner
          message={loadError}
          isEn={en}
          retrying={pending === 'read'}
          disabled={busy || !!changed}
          onRetry={() => {
            if (busy || changed) return;
            void request('read');
          }}
        />
      )}
      {(status || (pending === 'read' && !loadError)) && (
        <div role="status">{pending === 'read' && !loadError ? (en ? 'Loading…' : '加载中…') : status}</div>
      )}
    </div>
  );
}

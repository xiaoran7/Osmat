import { useEffect, useRef, useState } from 'react';
import { splitThinkingContent } from '../lib/agenthubRemoteFold';
import { makeClientCmdId } from '../lib/agenthubRemoteClient';
import { fetchProductJson, resolveHubApiUrl } from '../state/productApiClient';
import { getSessionActiveBranchEntries } from '../state/productSessionTree';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { IconArrowUp, IconClose, IconStop, IconTrash } from './Icons';
import { MarkdownView } from './MarkdownView';
import '../styles/sidechat.css';

type Message = { role: 'user' | 'assistant'; content: string };

function recentText(store: OsmatProductStore, remote?: AgentHubGlobalStore) {
  const entries = remote?.activeSession
    ? remote.activeItems
    : getSessionActiveBranchEntries(store.activeSession?.entries ?? [], store.activeSession?.activeLeafId);
  return entries.filter(entry => entry.kind === 'assistant' || entry.kind === 'user').slice(-4).map(entry => {
    const text = 'text' in entry ? entry.text : entry.content;
    return `${entry.kind}: ${splitThinkingContent(text ?? '', true).cleanText.trim().slice(-1200)}`;
  }).join('\n');
}

export function Sidechat({ open, onClose, store, remote, isEn }: {
  open: boolean; onClose: () => void; store: OsmatProductStore; remote?: AgentHubGlobalStore; isEn: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const [history, setHistory] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [quote, setQuote] = useState('');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  useNativeModalDialog(dialog, open, onClose);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (open) input.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (open) messagesEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [history, pending, open]);

  const send = async () => {
    const question = draft.trim();
    if (!question || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const requestId = makeClientCmdId();
    const url = resolveHubApiUrl('/v1/sidechat');
    const headers = { 'Content-Type': 'application/json' };
    const message: Message = { role: 'user', content: question };
    const content = quote ? `<quoted-context>\n${quote}\n</quoted-context>\n${question}` : question;
    const messages = [...history.slice(-12).map(item => ({ ...item, content: item.content.slice(-8000) })), { ...message, content }];
    setError('');
    setPending(question);
    setDraft('');
    if (store.connectionMode === 'android-standalone') {
      controller.signal.addEventListener('abort', () => {
        void fetchProductJson(url, { method: 'POST', headers, body: JSON.stringify({ requestId, cancel: true }) });
      }, { once: true });
    }
    const result = await fetchProductJson(url, {
      method: 'POST', headers, body: JSON.stringify({ requestId, messages }), signal: controller.signal,
    }, 95_000);
    request.current = null;
    setPending('');
    const answer = result.data?.text;
    if (result.ok && typeof answer === 'string') {
      setHistory(previous => [...previous, message, { role: 'assistant', content: answer }]);
      setQuote('');
    } else {
      setDraft(question);
      if (!controller.signal.aborted) setError(result.status === 503
        ? (isEn ? 'Configure a default model first.' : '请先配置默认模型')
        : (isEn ? 'Sidechat unavailable. Check the Hub and model, then retry.' : '侧聊未成功，请检查 Hub 和模型配置后重试'));
    }
  };
  return (
    <dialog ref={dialog} className="sidechat" aria-label="Sidechat" onClick={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div className="sidechat-panel">
        <div className="sidechat-title">
          <strong>Sidechat</strong>
          {history.length > 0 && !pending && <button type="button" aria-label={isEn ? 'Clear sidechat' : '清空侧聊'}
            onClick={() => { setHistory([]); setQuote(''); setError(''); }}><IconTrash size={17} /></button>}
          <button type="button" onClick={onClose} aria-label={isEn ? 'Close' : '关闭'}><IconClose size={19} /></button>
        </div>
        <div className="sidechat-log" role="log">
          {!history.length && !pending && <div className="sidechat-empty">
            <strong>{isEn ? 'Ask a side question' : '想顺便问点什么？'}</strong>
            <span>{isEn ? 'Uses the default model. No tools or changes to the main task.' : '默认模型回答，不调用工具，不打断主任务。'}</span>
          </div>}
          {history.map((item, index) => item.role === 'user'
            ? <p key={index} className="sidechat-question">{item.content}</p>
            : <MarkdownView key={index} content={item.content} />)}
          {pending && <><p className="sidechat-question">{pending}</p><span className="osmat-text-shimmer">{isEn ? 'Answering…' : '正在回答…'}</span></>}
          {error && <div role="alert">{error}</div>}
          <div ref={messagesEnd} />
        </div>
        <label className="sidechat-context">
          <input type="checkbox" checked={Boolean(quote)} disabled={Boolean(pending)} onChange={event => {
            const text = event.target.checked ? recentText(store, remote) : '';
            setQuote(text);
            setError(event.target.checked && !text ? (isEn ? 'No messages to quote.' : '暂无可引用的消息') : '');
          }} />
          {isEn ? 'Include up to 4 recent messages' : '本次引用最近 4 条消息'}
        </label>
        <form onSubmit={event => { event.preventDefault(); void send(); }}>
          <textarea ref={input} rows={2} maxLength={4000} value={draft} readOnly={Boolean(pending)}
            aria-label={isEn ? 'Side question' : '侧聊问题'} placeholder={isEn ? 'Ask here…' : '输入问题…'}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                void send();
              }
            }} />
          {pending
            ? <button key="stop" type="button" aria-label={isEn ? 'Stop sidechat' : '停止侧聊'} onClick={() => request.current?.abort()}><IconStop size={16} /></button>
            : <button key="send" type="submit" aria-label={isEn ? 'Send' : '发送'} disabled={!draft.trim()}><IconArrowUp size={18} /></button>}
        </form>
      </div>
    </dialog>
  );
}

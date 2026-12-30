/**
 * Task board whose cards run in their own conversations (`ContextBoardPanel.tsx`).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { BOARD_COLUMNS, type BoardCard, type BoardColumn, type TaskBoard } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { IconClose } from './Icons';
import { InlineErrorBanner } from './Primitives';

const COLUMN_LABEL: Record<BoardColumn, [zh: string, en: string]> = {
  todo: ['待办', 'To do'],
  doing: ['进行中', 'In progress'],
  review: ['待验收', 'To review'],
  done: ['已完成', 'Done'],
};

export function ContextBoardPanel({
  store,
  active,
  refresh = 0,
}: {
  store: OsmatProductStore;
  active: boolean;
  refresh?: number;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const formId = useId();
  const [board, setBoard] = useState<TaskBoard | null>(null);
  const [loading, setLoading] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [followUp, setFollowUp] = useState<{ id: string; text: string } | null>(null);
  const [deleting, setDeleting] = useState('');
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const hasBoardRef = useRef(false);

  const loadFailed = isEn ? 'Could not load the board. Check the connection to the local service.' : '无法读取看板，请检查与本机服务的连接。';
  const applyBoard = useCallback((nextBoard: TaskBoard) => {
    hasBoardRef.current = true;
    setBoard(nextBoard);
    setDeleting((prev) => (prev && !nextBoard.cards.some((card) => card.id === prev) ? '' : prev));
  }, []);

  const loadBoard = useCallback(async (opts?: {
    signal?: AbortSignal;
    showLoading?: boolean;
    clearError?: boolean;
    skipIfInFlight?: boolean;
  }) => {
    if (opts?.skipIfInFlight && inFlightRef.current) return;
    const seq = ++reqSeqRef.current;
    inFlightRef.current = true;
    if (opts?.showLoading) setLoading(true);
    if (opts?.clearError && hasBoardRef.current) setError('');
    try {
      const res = await fetchProductJson(resolveHubApiUrl('/v1/board'), { signal: opts?.signal });
      if (opts?.signal?.aborted || seq !== reqSeqRef.current) return;
      if (!res.ok || !res.data?.board) {
        setError(loadFailed);
        return;
      }
      if (opts?.clearError) setError('');
      else setError((prev) => (prev === loadFailed ? '' : prev));
      applyBoard(res.data.board as TaskBoard);
    } finally {
      if (seq === reqSeqRef.current) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  }, [applyBoard, loadFailed]);

  useEffect(() => {
    if (!active) return;
    const ctrl = new AbortController();
    void loadBoard({ signal: ctrl.signal, showLoading: true, clearError: true });
    const timer = globalThis.setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        void loadBoard({ signal: ctrl.signal, skipIfInFlight: true });
      }
    }, 3_000);
    return () => { globalThis.clearInterval(timer); ctrl.abort(); };
  }, [active, refresh, retrySeq, loadBoard]);

  const send = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, payload: unknown = {}): Promise<boolean> => {
    setBusy(true);
    const res = await fetchProductJson(resolveHubApiUrl(`/v1/board${path}`), jsonPost(method, payload), 10_000);
    setBusy(false);
    if (!res.ok || !res.data?.board) {
      setError(typeof res.data?.message === 'string' ? res.data.message : isEn ? 'The request failed.' : '操作失败，请重试。');
      return false;
    }
    setError('');
    applyBoard(res.data.board as TaskBoard);
    return true;
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const session = store.activeSession;
    if (await send('POST', '/cards', { title, body, workspacePath: session?.workspacePath || store.selectedWorkspacePath, modelId: session?.modelId || store.selectedModelId })) {
      setTitle('');
      setBody('');
    }
  };

  if (!board) {
    return (
      <div className="ctx-panel-stack">
        {error ? (
          <InlineErrorBanner message={error} isEn={isEn} retrying={loading} onRetry={() => { setLoading(true); setRetrySeq((n) => n + 1); }} />
        ) : (
          <div className="osmat-skeleton-card" role="status" aria-label={isEn ? 'Loading board' : '正在读取看板'} style={{ height: 120 }} />
        )}
      </div>
    );
  }

  const button = (label: string, onClick: () => void, danger = false) => (
    <button type="button" className={`btn btn-compact ${danger ? 'is-danger' : ''}`} disabled={busy} onClick={onClick}>{label}</button>
  );
  const renderCard = (card: BoardCard) => {
    const path = `/cards/${card.id}`;
    const move = (column: BoardColumn) => void send('POST', `${path}/move`, { column });
    return (
      <li key={card.id} className="ctx-card ctx-collab-slot-card">
        <div className="ctx-collab-form-foot">
          <span className="ctx-collab-slot-title">{card.title}</span>
          {card.needsApproval ? <span className="ctx-collab-pill is-warn">{isEn ? 'Needs approval' : '等你审批'}</span> : null}
        </div>
        {card.error ? <p className="ctx-collab-conflict-line">{card.error}</p> : null}
        {card.lastReply || card.body ? <p className="ctx-team-task" title={card.lastReply || card.body}>{card.lastReply || card.body}</p> : null}
        {followUp?.id === card.id ? (
          <form className="ctx-collab-form" onSubmit={(event) => {
            event.preventDefault();
            void send('POST', `${path}/run`, { text: followUp.text }).then((ok) => { if (ok) setFollowUp(null); });
          }}>
            <label className="ctx-muted-meta" htmlFor={`${formId}-follow`}>{isEn ? 'What should change?' : '还要改什么？'}</label>
            <textarea id={`${formId}-follow`} className="ctx-collab-input" rows={2} value={followUp.text} onChange={(event) => setFollowUp({ id: card.id, text: event.target.value })} />
            <div className="ctx-collab-slot-actions">
              <button type="submit" className="btn btn-compact" disabled={busy || !followUp.text.trim()}>{isEn ? 'Send' : '发送'}</button>
              {button(isEn ? 'Cancel' : '取消', () => setFollowUp(null))}
            </div>
          </form>
        ) : (
          <div className="ctx-collab-slot-actions">
            {card.column === 'todo' ? button(isEn ? 'Start' : '开始', () => void send('POST', `${path}/run`)) : null}
            {card.column === 'doing' ? button(isEn ? 'Stop' : '停止', () => move('review'), true) : null}
            {card.column === 'review' ? button(isEn ? 'Accept' : '验收通过', () => move('done')) : null}
            {card.column === 'review' ? button(isEn ? 'Follow up' : '继续修改', () => setFollowUp({ id: card.id, text: '' })) : null}
            {card.column === 'done' ? button(isEn ? 'Reopen' : '重新验收', () => move('review')) : null}
            {card.sessionId ? button(isEn ? 'Open chat' : '打开会话', () => store.selectSession(card.sessionId!)) : null}
            {deleting === card.id ? (
              <>
                {button(isEn ? 'Confirm delete' : '确认删除', () => void send('DELETE', path).then((ok) => { if (ok) setDeleting(''); }), true)}
                {button(isEn ? 'Cancel' : '取消', () => setDeleting(''))}
              </>
            ) : card.column !== 'doing' ? button(isEn ? 'Delete' : '删除', () => setDeleting(card.id), true) : null}
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="ctx-panel-stack">
      {error ? (
        <div className="ctx-collab-alert is-danger" role="alert">
          <div className="ctx-card-row">
            <strong>{isEn ? 'Action failed' : '操作失败'}</strong>
            <button type="button" className="remote-search-clear" aria-label={isEn ? 'Dismiss error' : '关闭错误提示'} onClick={() => setError('')}>
              <IconClose size={12} />
            </button>
          </div>
          <p>{error}</p>
        </div>
      ) : null}
      <form className="ctx-collab-form" onSubmit={(event) => void add(event)}>
        <label className="ctx-muted-meta" htmlFor={`${formId}-title`}>{isEn ? 'New card title (uses the workspace and model of the open conversation)' : '新卡片标题（使用当前会话的工作区和模型）'}</label>
        <input id={`${formId}-title`} className="ctx-collab-input" maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} />
        <label className="ctx-muted-meta" htmlFor={`${formId}-body`}>{isEn ? 'Instructions and how to check the result' : '任务说明和验收方法'}</label>
        <textarea id={`${formId}-body`} className="ctx-collab-input" rows={2} value={body} onChange={(event) => setBody(event.target.value)} />
        <button type="submit" className="btn btn-compact" disabled={busy || !title.trim()}>{isEn ? 'Add' : '添加'}</button>
      </form>
      <label className="ctx-collab-form-foot">
        <span className="ctx-collab-note">{isEn ? 'Start cards automatically' : '自动开始待办卡片'}</span>
        <select className="ctx-collab-input ctx-board-parallel" value={board.parallel} disabled={busy} onChange={(event) => void send('PATCH', '', { parallel: Number(event.target.value) })}>
          <option value={0}>{isEn ? 'Off' : '关闭'}</option>
          {[1, 2, 3, 4].map((count) => <option key={count} value={count}>{isEn ? `${count} at a time` : `同时 ${count} 张`}</option>)}
        </select>
      </label>
      {board.cards.length === 0 ? (
        <div className="ctx-empty-box">
          <strong>{isEn ? 'No cards yet' : '还没有任务卡片'}</strong>
          <p>{isEn ? 'Add a card above to run a task in its own conversation.' : '在上方添加第一张卡片，让任务在独立会话中执行。'}</p>
        </div>
      ) : (
        BOARD_COLUMNS.map((column) => {
          const cards = board.cards.filter((card) => card.column === column);
          const label = COLUMN_LABEL[column][isEn ? 1 : 0];
          return (
            <section key={column} className="ctx-panel-stack" aria-label={label}>
              <span className="ctx-section-title">{label} {cards.length}</span>
              {cards.length > 0 ? <ul className="ctx-team-list">{cards.map(renderCard)}</ul> : null}
            </section>
          );
        })
      )}
    </div>
  );
}

/**
 * Members and shared board of the open conversation's agent team (`ContextTeamPanel.tsx`).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import type { AgentTeam, TeamMember, TeamMemberState } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';

const STATE_LABEL: Record<TeamMemberState, [zh: string, en: string, tone: string]> = {
  idle: ['空闲', 'Idle', ''],
  running: ['运行中', 'Running', 'is-ok'],
  awaiting_approval: ['等你审批', 'Needs approval', 'is-warn'],
  done: ['已完成', 'Done', 'is-ok'],
  failed: ['失败', 'Failed', 'is-danger'],
  stopped: ['已停止', 'Stopped', ''],
};

/** The team this conversation is in: the open one, else the most recent one that ended. */
export function teamOfSession(teams: readonly AgentTeam[], sessionId: string): AgentTeam | null {
  const own = teams.filter((team) => team.members.some((member) => member.sessionId === sessionId));
  return own.find((team) => team.status !== 'ended') ?? own[0] ?? null;
}

export function ContextTeamPanel({ store, active }: { store: OsmatProductStore; active: boolean }) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const inputId = useId();
  const sessionId = store.activeSession?.sessionId ?? '';
  const [teams, setTeams] = useState<AgentTeam[] | null>(null);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmingEnd, setConfirmingEnd] = useState(false);

  const loadFailed = isEn ? 'Could not load the team. Check the connection to the local service.' : '无法读取团队，请检查与本机服务的连接。';
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const res = await fetchProductJson(resolveHubApiUrl('/v1/teams'), { signal });
    if (signal?.aborted) return;
    if (!res.ok || !Array.isArray(res.data?.teams)) return setError(loadFailed);
    setError((prev) => (prev === loadFailed ? '' : prev));
    setTeams(res.data.teams as AgentTeam[]);
  }, [loadFailed]);

  useEffect(() => {
    if (!active) return;
    const ctrl = new AbortController();
    void refresh(ctrl.signal);
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(ctrl.signal); }, 3_000);
    return () => { window.clearInterval(timer); ctrl.abort(); };
  }, [active, refresh]);

  useEffect(() => { setText(''); setError(''); setConfirmingEnd(false); }, [sessionId]);

  const team = teams ? teamOfSession(teams, sessionId) : null;

  const send = async (path: string, body: unknown = {}): Promise<boolean> => {
    if (!team) return false;
    setBusy(true);
    const res = await fetchProductJson(resolveHubApiUrl(`/v1/teams/${encodeURIComponent(team.id)}/${path}`), jsonPost('POST', body), 10_000);
    setBusy(false);
    if (!res.ok) {
      setError(typeof res.data?.message === 'string' ? res.data.message : isEn ? 'The request failed.' : '操作失败，请重试。');
      return false;
    }
    setError('');
    await refresh();
    return true;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await send('posts', { text })) setText('');
  };

  if (!team) {
    return (
      <div className="ctx-panel-stack">
        {error ? <p className="ctx-collab-conflict-line" role="alert">{error}</p> : (
          <p className="ctx-collab-note">
            {!teams
              ? isEn ? 'Loading…' : '正在读取…'
              : isEn
                ? 'This conversation has no team. Ask the agent to form one, for example: "Form a team, one member for the API and one for the tests."'
                : '这个会话还没有团队。可以直接让 Agent 组队，例如："组个团队，一个改接口，一个写测试。"'}
          </p>
        )}
      </div>
    );
  }

  const ended = team.status === 'ended';
  const memberName = (name: string) => (name === 'coordinator' ? isEn ? 'Coordinator' : '协调者' : name === 'user' ? isEn ? 'You' : '你' : name === 'system' ? isEn ? 'System' : '系统' : name);
  const renderMember = (member: TeamMember) => {
    const [zh, en, tone] = STATE_LABEL[member.state];
    return (
      <li key={member.name} className="ctx-card ctx-collab-slot-card">
        <div className="ctx-collab-form-foot">
          <span className="ctx-collab-slot-title">{memberName(member.name)}</span>
          <span className={`ctx-collab-pill ${tone}`}>{isEn ? en : zh}</span>
        </div>
        {member.role === 'worker' ? <p className="ctx-team-task" title={member.task}>{member.task}</p> : null}
        <div className="ctx-collab-slot-actions">
          {member.sessionId !== sessionId ? (
            <button type="button" className="btn btn-compact" onClick={() => store.selectSession(member.sessionId)}>{isEn ? 'Open chat' : '打开会话'}</button>
          ) : <span className="ctx-muted-meta">{isEn ? 'This conversation' : '当前会话'}</span>}
          {member.role === 'worker' && member.state !== 'stopped' && !ended ? (
            <button type="button" className="btn btn-compact is-danger" disabled={busy} onClick={() => void send(`members/${member.name}/stop`)}>{isEn ? 'Stop' : '停止'}</button>
          ) : null}
        </div>
      </li>
    );
  };

  return (
    <div className="ctx-panel-stack">
      <div className="ctx-collab-form-foot">
        <strong className="ctx-collab-slot-title">{team.title}</strong>
        <span className={`ctx-collab-pill ${team.status === 'paused' ? 'is-warn' : ''}`}>
          {ended ? isEn ? 'Ended' : '已结束' : team.status === 'paused' ? isEn ? 'Paused' : '已暂停' : isEn ? `${team.runsLeft} runs left` : `还可自动运行 ${team.runsLeft} 次`}
        </span>
      </div>
      {error ? <p className="ctx-collab-conflict-line" role="alert">{error}</p> : null}
      {team.status === 'paused' ? (
        <div className="ctx-collab-form-foot">
          <p className="ctx-collab-note">{isEn ? 'The automatic run limit was reached.' : '自动运行次数已用完。'}</p>
          <button type="button" className="btn btn-compact" disabled={busy} onClick={() => void send('resume')}>{isEn ? 'Continue' : '继续'}</button>
        </div>
      ) : null}

      {!ended ? (
        <label className="ctx-collab-check">
          <input type="checkbox" checked={team.leadOnly === true} disabled={busy} onChange={(event) => void send('lead', { enabled: event.target.checked })} />
          <span>{isEn ? 'Coordinator only assigns work: no editing or commands, from its next run' : '协调者只派活：从下次运行起不改文件、不执行命令'}</span>
        </label>
      ) : null}

      <ul className="ctx-team-list" aria-label={isEn ? 'Members' : '成员'}>{team.members.map(renderMember)}</ul>

      <span className="ctx-section-title">{isEn ? 'Board' : '留言板'}</span>
      {!ended ? (
        <form className="ctx-collab-form" onSubmit={(event) => void submit(event)}>
          <label className="ctx-muted-meta" htmlFor={inputId}>{isEn ? 'Use @name or @all to wake members. Without it, the coordinator gets the message.' : '用 @成员名 或 @all 唤醒成员；不写则发给协调者。'}</label>
          <textarea id={inputId} className="ctx-collab-input" rows={2} value={text} onChange={(event) => setText(event.target.value)} />
          <button type="submit" className="btn btn-compact" disabled={busy || !text.trim()}>{isEn ? 'Post' : '发布'}</button>
        </form>
      ) : null}
      <ol className="ctx-team-list" reversed aria-label={isEn ? 'Board messages, newest first' : '留言，最新的在前'}>
        {[...team.posts].reverse().map((post) => (
          <li key={post.seq} className="ctx-team-post">
            <div className="ctx-collab-slot-meta">
              <strong>{memberName(post.from)}</strong>
              {post.to.length > 0 ? <span>→ {post.to.map(memberName).join(isEn ? ', ' : '、')}</span> : null}
              <time dateTime={post.time}>{new Date(post.time).toLocaleTimeString(isEn ? 'en' : 'zh-CN', { hour: '2-digit', minute: '2-digit' })}</time>
            </div>
            <p>{post.text}</p>
          </li>
        ))}
      </ol>

      {!ended ? (
        confirmingEnd ? (
          <div className="ctx-collab-slot-actions">
            <span className="ctx-collab-note">{isEn ? 'Running members will be stopped. Their conversations are kept.' : '运行中的成员会被停止，会话记录保留。'}</span>
            <button type="button" className="btn btn-compact is-danger" disabled={busy} onClick={() => void send('end').then(() => setConfirmingEnd(false))}>{isEn ? 'End team' : '确认结束'}</button>
            <button type="button" className="btn btn-compact" onClick={() => setConfirmingEnd(false)}>{isEn ? 'Cancel' : '取消'}</button>
          </div>
        ) : (
          <div className="ctx-collab-slot-actions">
            <button type="button" className="btn btn-compact is-danger" onClick={() => setConfirmingEnd(true)}>{isEn ? 'End team' : '结束团队'}</button>
          </div>
        )
      ) : null}
    </div>
  );
}

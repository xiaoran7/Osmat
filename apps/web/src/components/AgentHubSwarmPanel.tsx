/**
 * Osmat — Native Antigravity Swarm Panel (`AgentHubSwarmPanel.tsx`).
 * Displays the live swarm goal, coordinator/worker roster and shared message board (`board.jsonl`).
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type RemoteDiscoveryCandidate,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { formatShortModelLabel, normalizeAgentProviderId } from '../lib/agenthubSessionTree';
import { canonicalSubagentLookupKeys } from '../lib/agenthubSubagentTree';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { IconChevronRight, IconSwarm } from './Icons';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface SwarmMemberInfo {
  name: string;
  conversationId: string;
  role: 'coordinator' | 'worker';
  desiredState: string;
  phase: string;
  wakeMode: string;
  model: string;
  killed: boolean;
  taskSummary?: string;
}

export interface SwarmBoardEntry {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: string;
}

export interface SwarmSnapshot {
  swarmId: string;
  coordinatorConversationId: string;
  title: string;
  backend: string;
  createdAt: string;
  goalTitle: string;
  goalLine: string;
  members: SwarmMemberInfo[];
  threads: Array<{ id: string; title: string; goal: string; tasks: string[] }>;
  board: SwarmBoardEntry[];
  totalBoardCount: number;
  activeCount: number;
  isCurrentWorker?: boolean;
  currentMemberName?: string;
}

function stripAgentPrefix(raw?: string | null): string {
  return (raw ?? '').trim().toLowerCase().replace(/^antigravity[_:-]/, '');
}

export type SwarmPhaseKind = 'ended' | 'working' | 'waiting' | 'stopped';

export function classifySwarmPhase(member: Pick<SwarmMemberInfo, 'killed' | 'phase'>): SwarmPhaseKind {
  if (member.killed || /KILL|END/i.test(member.phase)) return 'ended';
  if (/RUN|WORK|EXEC|ACTIVE/i.test(member.phase)) return 'working';
  if (/WAIT|IDLE|READY/i.test(member.phase)) return 'waiting';
  return 'stopped';
}

function phaseDotClass(member: SwarmMemberInfo): string {
  switch (classifySwarmPhase(member)) {
    case 'ended':
      return 'is-killed';
    case 'working':
      return 'is-running';
    case 'waiting':
      return 'is-waiting';
    case 'stopped':
      return 'is-stopped';
  }
}

function phaseLabel(member: SwarmMemberInfo, isEn: boolean): string {
  switch (classifySwarmPhase(member)) {
    case 'ended':
      return isEn ? 'Ended' : '已结束';
    case 'working':
      return isEn ? 'Working' : '执行中';
    case 'waiting':
      return isEn ? 'Waiting' : '待命中';
    case 'stopped':
      return isEn ? 'Stopped' : '已停止';
  }
}

type SwarmPanelError =
  | { kind: 'fetch' }
  | { kind: 'switch'; conversationId: string; titleHint: string; label: string };

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError')
  );
}

export interface AgentHubSwarmPanelProps {
  sessions: AgentHubGlobalStore['sessions'];
  selectRemoteSession: AgentHubGlobalStore['selectRemoteSession'];
  resumeCandidate: AgentHubGlobalStore['resumeCandidate'];
  session: RemoteSessionInfo;
  runner: RemoteRunnerInfo | null;
  isRemoteRunning: boolean;
  isEn: boolean;
}

export const AgentHubSwarmPanel = memo(function AgentHubSwarmPanel({
  sessions,
  selectRemoteSession,
  resumeCandidate,
  session,
  runner,
  isRemoteRunning,
  isEn,
}: AgentHubSwarmPanelProps) {
  const isAntigravity = normalizeAgentProviderId(session.agent) === 'antigravity';
  const isLocalHostRunner = !runner || runner.localDirect !== false;
  const lookupId = session.providerSessionId || '';
  const [swarm, setSwarm] = useState<SwarmSnapshot | null>(null);
  const [expanded, setExpanded] = useState<boolean>(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<SwarmPanelError | null>(null);
  const reqSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const swarmRef = useRef<SwarmSnapshot | null>(null);
  swarmRef.current = swarm;

  const fetchSwarm = useCallback(async () => {
    if (!isAntigravity || !isLocalHostRunner || !lookupId) {
      abortRef.current?.abort();
      swarmRef.current = null;
      setSwarm(null);
      setPanelError(null);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const seq = ++reqSeqRef.current;
    try {
      const url = resolveHubApiUrl(`/v1/antigravity/swarm/${encodeURIComponent(lookupId)}`);
      const res = await fetchWithAndroidLoopbackAuth(url, { method: 'GET', signal: ctrl.signal });
      if (seq !== reqSeqRef.current) return;
      if (res.status === 404) return;
      if (!res.ok) {
        if (swarmRef.current) setPanelError({ kind: 'fetch' });
        return;
      }
      const body = (await res.json()) as { ok?: boolean; swarm?: SwarmSnapshot | null };
      if (seq !== reqSeqRef.current) return;
      const next = body.swarm ?? null;
      swarmRef.current = next;
      setSwarm(next);
      setPanelError(null);
    } catch (err) {
      if (seq !== reqSeqRef.current || ctrl.signal.aborted || isAbortError(err)) return;
      if (swarmRef.current) setPanelError({ kind: 'fetch' });
    }
  }, [isAntigravity, isLocalHostRunner, lookupId]);

  useEffect(() => {
    swarmRef.current = null;
    setSwarm(null);
    setExpanded(false);
    setPanelError(null);
    void fetchSwarm();
    return () => {
      reqSeqRef.current += 1;
      abortRef.current?.abort();
    };
  }, [fetchSwarm]);

  const hasActiveSwarm = Boolean(swarm && swarm.activeCount > 0);
  useEffect(() => {
    if (!isAntigravity || !isLocalHostRunner || !lookupId) return;
    if (!isRemoteRunning && !hasActiveSwarm) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchSwarm();
    }, 6_000);
    return () => window.clearInterval(timer);
  }, [fetchSwarm, hasActiveSwarm, isAntigravity, isLocalHostRunner, isRemoteRunning, lookupId]);

  const currentNormId = useMemo(() => stripAgentPrefix(session.providerSessionId), [session.providerSessionId]);

  const openLinkedConversation = useCallback(
    async (targetConversationId: string, titleHint: string, targetLabel?: string) => {
      const normTarget = stripAgentPrefix(targetConversationId);
      if (!normTarget || normTarget === currentNormId) return;
      triggerTactileFeedback('tick');
      const label = targetLabel || titleHint;
      const targetKeys = new Set(canonicalSubagentLookupKeys(session.runnerId, targetConversationId, session.agent));
      const existing = sessions.find(
        (s) =>
          s.runnerId === session.runnerId &&
          (stripAgentPrefix(s.providerSessionId) === normTarget ||
            canonicalSubagentLookupKeys(s.runnerId, s.providerSessionId, s.agent).some((k) => targetKeys.has(k))),
      );
      if (existing) {
        setPanelError(null);
        selectRemoteSession(existing.runnerId, existing.hubSessionId);
        return;
      }
      if (!runner) {
        setPanelError({ kind: 'switch', conversationId: targetConversationId, titleHint, label });
        return;
      }
      setOpeningId(normTarget);
      try {
        const cand =
          runner.candidates.find(
            (c) =>
              stripAgentPrefix(c.providerSessionId) === normTarget ||
              canonicalSubagentLookupKeys(runner.id, c.providerSessionId, c.provider).some((k) => targetKeys.has(k)),
          ) ??
          ({
            providerSessionId: targetConversationId,
            workspacePath: session.workspacePath,
            title: titleHint,
            provider: session.agent || 'antigravity',
            resumable: false,
          } satisfies RemoteDiscoveryCandidate);
        const hubId = await resumeCandidate(runner, cand);
        if (hubId) {
          setPanelError(null);
          selectRemoteSession(runner.id, hubId);
        } else {
          setPanelError({ kind: 'switch', conversationId: targetConversationId, titleHint, label });
        }
      } catch {
        setPanelError({ kind: 'switch', conversationId: targetConversationId, titleHint, label });
      } finally {
        setOpeningId(null);
      }
    },
    [currentNormId, resumeCandidate, runner, selectRemoteSession, session.agent, session.runnerId, session.workspacePath, sessions],
  );

  if (!swarm) return null;
  const recentBoard = swarm.board.slice(-10).reverse();
  const errorNotice = panelError ? (
    <div className={`ah-swarm-error${expanded ? '' : ' is-collapsed'}`} role="alert">
      <span className="ah-swarm-error-text">
        {panelError.kind === 'fetch'
          ? (isEn ? 'Could not refresh swarm status' : '无法刷新 Swarm 状态')
          : (isEn ? `Could not switch to ${panelError.label}` : `无法切换到 ${panelError.label}`)}
      </span>
      <button
        type="button"
        className="ah-swarm-error-retry"
        disabled={panelError.kind === 'switch' && openingId === stripAgentPrefix(panelError.conversationId)}
        onClick={() => {
          if (panelError.kind === 'fetch') {
            void fetchSwarm();
          } else {
            void openLinkedConversation(panelError.conversationId, panelError.titleHint, panelError.label);
          }
        }}
      >
        {isEn ? 'Retry' : '重试'}
      </button>
    </div>
  ) : null;
  return (
      <section className="ah-swarm-panel" aria-label={isEn ? 'Antigravity Swarm' : 'Antigravity Swarm 协同'}>
        <div className="ah-swarm-head-row">
          <button
            type="button"
            className="ah-swarm-head"
            aria-expanded={expanded}
            onClick={() => setExpanded(prev => !prev)}
          >
            <span className="ah-swarm-head-left">
              <IconSwarm size={14} className="ah-swarm-icon" />
              <strong className="ah-swarm-title">
                {swarm.isCurrentWorker && swarm.currentMemberName ? `@${swarm.currentMemberName}` : swarm.title || 'Antigravity Swarm'}
              </strong>
              <span className={`ah-swarm-pill${swarm.activeCount > 0 ? ' is-live' : ''}`}>
                {swarm.activeCount > 0
                  ? (isEn ? `${swarm.activeCount} active` : `${swarm.activeCount} 运行中`)
                  : (isEn ? `${swarm.members.length} members` : `${swarm.members.length} 成员`)}
              </span>
            </span>
            <span className="ah-swarm-head-right">
              {!swarm.isCurrentWorker && swarm.totalBoardCount > 0 ? (
                <span className="ah-swarm-meta tabular">
                  {isEn ? `${swarm.totalBoardCount} posts` : `任务板 ${swarm.totalBoardCount}`}
                </span>
              ) : null}
              <IconChevronRight size={13} className={`ah-swarm-caret${expanded ? ' is-open' : ''}`} />
            </span>
          </button>
          {swarm.isCurrentWorker && swarm.coordinatorConversationId ? (
            <button
              type="button"
              className="ah-swarm-back-btn"
              disabled={openingId === stripAgentPrefix(swarm.coordinatorConversationId)}
              onClick={() => void openLinkedConversation(
                swarm.coordinatorConversationId,
                swarm.title || 'Coordinator',
                isEn ? 'coordinator' : '主会话',
              )}
            >
              {isEn ? 'Back to coordinator' : '返回主会话'}
            </button>
          ) : null}
        </div>

        {!expanded ? errorNotice : null}

        {expanded ? (
          <ScrollableCodeRegion
            as="div"
            className="ah-swarm-body"
            aria-label={isEn ? 'Swarm details' : 'Swarm 协同详情'}
          >
            {swarm.goalTitle || swarm.goalLine ? (
              <div className="ah-swarm-goal">
                {swarm.goalTitle ? <strong>{swarm.goalTitle}</strong> : null}
                {swarm.goalLine ? <p>{swarm.goalLine}</p> : null}
              </div>
            ) : null}

            <div className="ah-swarm-members">
              {swarm.members.map((m) => {
                const normCid = stripAgentPrefix(m.conversationId);
                const isSelf = normCid !== '' && normCid === currentNormId;
                const isOpening = openingId === normCid;
                const isEnded = classifySwarmPhase(m) === 'ended';
                const shortModel = formatShortModelLabel(m.model);
                return (
                  <button
                    key={m.name}
                    type="button"
                    className={`ah-swarm-member${isSelf ? ' is-current' : ''}${isEnded ? ' is-killed' : ''}`}
                    aria-current={isSelf ? 'true' : undefined}
                    disabled={isSelf || !m.conversationId || isOpening}
                    title={m.taskSummary || `${m.name} (${m.phase})`}
                    onClick={() => void openLinkedConversation(m.conversationId, `${swarm.title} · @${m.name}`, `@${m.name}`)}
                  >
                    <span className="ah-swarm-member-top">
                      <span className={`ah-swarm-dot ${phaseDotClass(m)}`} aria-hidden="true" />
                      <span className="ah-swarm-member-name">@{m.name}</span>
                      <span className="ah-swarm-member-role">
                        {m.role === 'coordinator'
                          ? (isEn ? 'Coordinator' : '协调者')
                          : isSelf
                            ? (isEn ? 'Current' : '当前')
                            : phaseLabel(m, isEn)}
                      </span>
                    </span>
                    <span className="ah-swarm-member-sub">
                      {isOpening
                        ? (isEn ? 'Opening…' : '正在打开…')
                        : m.taskSummary || shortModel || m.model || (isEn ? 'Click to inspect thread' : '点击查看子会话')}
                    </span>
                  </button>
                );
              })}
            </div>

            {errorNotice}

            {recentBoard.length > 0 ? (
              <details className="ah-swarm-board">
                <summary>
                  <span>{isEn ? `Shared Message Board (${swarm.totalBoardCount})` : `共享任务板 (${swarm.totalBoardCount} 条动态)`}</span>
                </summary>
                <ScrollableCodeRegion
                  as="div"
                  className="ah-swarm-board-list"
                  aria-label={isEn ? 'Shared message board' : '共享任务板'}
                >
                  {recentBoard.map((entry) => (
                    <div key={`${entry.seq}-${entry.agent}`} className="ah-swarm-board-item">
                      <div className="ah-swarm-board-meta">
                        <strong className="mono">@{entry.agent}</strong>
                        {entry.kind ? <span className="ah-swarm-pill">{entry.kind}</span> : null}
                      </div>
                      <p className="ah-swarm-board-text">{entry.text}</p>
                    </div>
                  ))}
                </ScrollableCodeRegion>
              </details>
            ) : null}
          </ScrollableCodeRegion>
        ) : null}
      </section>
  );
});

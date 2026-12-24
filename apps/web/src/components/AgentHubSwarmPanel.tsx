/**
 * Osmat v2.7.4 — Native Antigravity Swarm & Multi-Agent Subagent Panel (`AgentHubSwarmPanel.tsx`).
 * Displays live Antigravity Swarm goal, coordinator/worker roster, shared message board (`board.jsonl`),
 * and Claude Code / Codex / Antigravity subagent threads with 1-click navigation between conversations.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type RemoteDiscoveryCandidate,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { formatShortModelLabel, normalizeAgentProviderId } from '../lib/agenthubSessionTree';
import { canonicalSubagentLookupKeys, resolveRemoteSubagentFamily } from '../lib/agenthubSubagentTree';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { IconChevronRight, IconSwarm } from './Icons';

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

function phaseDotClass(member: SwarmMemberInfo): string {
  if (member.killed || member.phase === 'KILLED') return 'is-killed';
  if (/RUN|WORK|EXEC/i.test(member.phase)) return 'is-running';
  if (/WAIT|IDLE|READY/i.test(member.phase)) return 'is-waiting';
  return 'is-stopped';
}

function phaseLabel(member: SwarmMemberInfo, isEn: boolean): string {
  if (member.killed || member.phase === 'KILLED') return isEn ? 'Ended' : '已结束';
  if (/RUN|WORK|EXEC/i.test(member.phase)) return isEn ? 'Working' : '执行中';
  if (/WAIT/i.test(member.phase)) return isEn ? 'Waiting' : '待命中';
  return isEn ? 'Stopped' : '已停止';
}

export interface AgentHubSwarmPanelProps {
  agentHub: AgentHubGlobalStore;
  session: RemoteSessionInfo;
  runner: RemoteRunnerInfo | null;
  isRemoteRunning: boolean;
  isEn: boolean;
}

export const AgentHubSwarmPanel = memo(function AgentHubSwarmPanel({
  agentHub,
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
  const reqSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const userToggledRef = useRef<boolean>(false);

  const fetchSwarm = useCallback(async () => {
    if (!isAntigravity || !isLocalHostRunner || !lookupId) {
      abortRef.current?.abort();
      setSwarm(null);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const seq = ++reqSeqRef.current;
    try {
      const url = resolveHubApiUrl(`/v1/antigravity/swarm/${encodeURIComponent(lookupId)}`);
      const res = await fetch(url, withAndroidLoopbackAuth(url, { method: 'GET', signal: ctrl.signal }));
      if (!res.ok || seq !== reqSeqRef.current) return;
      const body = (await res.json()) as { ok?: boolean; swarm?: SwarmSnapshot | null };
      if (seq !== reqSeqRef.current) return;
      const next = body.swarm ?? null;
      setSwarm(next);
      if (next && next.activeCount > 0 && !userToggledRef.current) {
        setExpanded(true);
      }
    } catch {
      /* read-only optional swarm panel */
    }
  }, [isAntigravity, isLocalHostRunner, lookupId]);

  useEffect(() => {
    userToggledRef.current = false;
    setSwarm(null);
    setExpanded(false);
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
    async (targetConversationId: string, titleHint: string, explicitHubSessionId?: string) => {
      const normTarget = stripAgentPrefix(targetConversationId);
      if (!normTarget || normTarget === currentNormId) return;
      triggerTactileFeedback('tick');
      if (explicitHubSessionId) {
        agentHub.selectRemoteSession(session.runnerId, explicitHubSessionId);
        return;
      }
      const targetKeys = new Set(canonicalSubagentLookupKeys(session.runnerId, targetConversationId, session.agent));
      const existing = agentHub.sessions.find(
        (s) =>
          s.runnerId === session.runnerId &&
          (stripAgentPrefix(s.providerSessionId) === normTarget ||
            canonicalSubagentLookupKeys(s.runnerId, s.providerSessionId, s.agent).some((k) => targetKeys.has(k))),
      );
      if (existing) {
        agentHub.selectRemoteSession(existing.runnerId, existing.hubSessionId);
        return;
      }
      if (!runner) return;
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
            resumable: true,
          } satisfies RemoteDiscoveryCandidate);
        const hubId = await agentHub.resumeCandidate(runner, cand);
        if (hubId) {
          agentHub.selectRemoteSession(runner.id, hubId);
        }
      } finally {
        setOpeningId(null);
      }
    },
    [agentHub, currentNormId, runner, session.agent, session.runnerId, session.workspacePath],
  );

  const family = useMemo(
    () => resolveRemoteSubagentFamily(agentHub.runners, agentHub.sessions, session),
    [agentHub.runners, agentHub.sessions, session],
  );
  if (!swarm && !family) return null;

  if (swarm) {
    const recentBoard = swarm.board.slice(-10).reverse();
    return (
      <section className="ah-swarm-panel" aria-label={isEn ? 'Antigravity Swarm' : 'Antigravity Swarm 协同'}>
        <button
          type="button"
          className="ah-swarm-head"
          aria-expanded={expanded}
          onClick={() => {
            userToggledRef.current = true;
            setExpanded((prev) => !prev);
          }}
        >
          <span className="ah-swarm-head-left">
            <IconSwarm size={14} className="ah-swarm-icon" />
            <strong className="ah-swarm-title">{swarm.title || 'Antigravity Swarm'}</strong>
            <span className={`ah-swarm-pill${swarm.activeCount > 0 ? ' is-live' : ''}`}>
              {swarm.activeCount > 0
                ? (isEn ? `${swarm.activeCount} active` : `${swarm.activeCount} 运行中`)
                : (isEn ? `${swarm.members.length} members` : `${swarm.members.length} 成员`)}
            </span>
            {swarm.isCurrentWorker && swarm.currentMemberName ? (
              <span className="ah-swarm-pill is-role">@{swarm.currentMemberName}</span>
            ) : null}
          </span>
          <span className="ah-swarm-head-right">
            {swarm.totalBoardCount > 0 ? (
              <span className="ah-swarm-meta tabular">
                {isEn ? `${swarm.totalBoardCount} posts` : `任务板 ${swarm.totalBoardCount}`}
              </span>
            ) : null}
            <IconChevronRight size={13} className={`ah-swarm-caret${expanded ? ' is-open' : ''}`} />
          </span>
        </button>

        {expanded ? (
          <div className="ah-swarm-body">
            {swarm.goalTitle || swarm.goalLine ? (
              <div className="ah-swarm-goal">
                {swarm.goalTitle ? <strong>{swarm.goalTitle}</strong> : null}
                {swarm.goalLine ? <p>{swarm.goalLine}</p> : null}
              </div>
            ) : null}

            {swarm.isCurrentWorker && swarm.coordinatorConversationId ? (
              <div className="ah-swarm-return-bar">
                <button
                  type="button"
                  className="ah-swarm-back-btn"
                  disabled={openingId === stripAgentPrefix(swarm.coordinatorConversationId)}
                  onClick={() => void openLinkedConversation(swarm.coordinatorConversationId, swarm.title || 'Coordinator')}
                >
                  {isEn ? 'Back to coordinator' : '返回主会话'}
                </button>
              </div>
            ) : null}

            <div className="ah-swarm-members">
              {swarm.members.map((m) => {
                const normCid = stripAgentPrefix(m.conversationId);
                const isSelf = normCid !== '' && normCid === currentNormId;
                const isOpening = openingId === normCid;
                const shortModel = formatShortModelLabel(m.model);
                return (
                  <button
                    key={m.name}
                    type="button"
                    className={`ah-swarm-member${isSelf ? ' is-current' : ''}${m.killed ? ' is-killed' : ''}`}
                    disabled={isSelf || !m.conversationId || isOpening}
                    title={m.taskSummary || `${m.name} (${m.phase})`}
                    onClick={() => void openLinkedConversation(m.conversationId, `${swarm.title} · @${m.name}`)}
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

            {recentBoard.length > 0 ? (
              <details className="ah-swarm-board">
                <summary>
                  <span>{isEn ? `Shared Message Board (${swarm.totalBoardCount})` : `共享任务板 (${swarm.totalBoardCount} 条动态)`}</span>
                </summary>
                <div className="ah-swarm-board-list">
                  {recentBoard.map((entry) => (
                    <div key={`${entry.seq}-${entry.agent}`} className="ah-swarm-board-item">
                      <div className="ah-swarm-board-meta">
                        <strong className="mono">@{entry.agent}</strong>
                        {entry.kind ? <span className="ah-swarm-pill">{entry.kind}</span> : null}
                      </div>
                      <p className="ah-swarm-board-text">{entry.text}</p>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
          </div>
        ) : null}
      </section>
    );
  }

  const activeFamily = family!;
  const isFamilyExpanded = userToggledRef.current ? expanded : (expanded || activeFamily.isViewingSubagent);
  const activeSubKeys = new Set(canonicalSubagentLookupKeys(session.runnerId, session.providerSessionId, session.agent));
  return (
    <section className="ah-swarm-panel" aria-label={isEn ? 'Subagents' : '子代理会话'}>
      <div className="ah-swarm-head-row">
        <button
          type="button"
          className="ah-swarm-head"
          aria-expanded={isFamilyExpanded}
          onClick={() => {
            userToggledRef.current = true;
            setExpanded(!isFamilyExpanded);
          }}
        >
          <span className="ah-swarm-head-left">
            <IconSwarm size={14} className="ah-swarm-icon" />
            <strong className="ah-swarm-title">
              {activeFamily.isViewingSubagent
                ? (isEn ? `Subagent of ${activeFamily.parentTitle}` : `子代理 · ${activeFamily.parentTitle}`)
                : (isEn ? 'Subagents' : '并行子代理')}
            </strong>
            <span className={`ah-swarm-pill tabular${activeFamily.runningCount > 0 ? ' is-live' : ''}`}>
              {activeFamily.runningCount > 0
                ? (isEn ? `${activeFamily.runningCount}/${activeFamily.subagents.length} live` : `${activeFamily.runningCount}/${activeFamily.subagents.length} 运行中`)
                : activeFamily.subagents.length}
            </span>
          </span>
          <IconChevronRight size={13} className={`ah-swarm-caret${isFamilyExpanded ? ' is-open' : ''}`} />
        </button>
        {activeFamily.isViewingSubagent ? (
          <button
            type="button"
            className="ah-swarm-back-btn"
            disabled={openingId === stripAgentPrefix(activeFamily.parentProviderSessionId)}
            onClick={() =>
              void openLinkedConversation(
                activeFamily.parentProviderSessionId,
                activeFamily.parentTitle,
                activeFamily.parentHubSessionId,
              )
            }
          >
            {isEn ? 'Back to parent' : '返回主会话'}
          </button>
        ) : null}
      </div>
      {isFamilyExpanded ? (
        <div className="ah-swarm-body">
          <div className="ah-swarm-members">
            {activeFamily.subagents.map((sub) => {
              const normCid = stripAgentPrefix(sub.providerSessionId);
              const isSelf = canonicalSubagentLookupKeys(session.runnerId, sub.providerSessionId, activeFamily.parentProvider, sub.rawId)
                .some((k) => activeSubKeys.has(k));
              const isOpening = openingId === normCid;
              const dotClass = sub.isRunning ? 'is-running' : sub.isWaiting ? 'is-waiting' : 'is-stopped';
              const roleText = isSelf
                ? (isEn ? 'Current' : '当前')
                : sub.isWaiting
                  ? (isEn ? 'Waiting' : '待处理')
                  : sub.isRunning
                    ? (isEn ? 'Working' : '运行中')
                    : (sub.kind || (isEn ? 'Idle' : '已结束'));
              return (
                <button
                  key={sub.providerSessionId}
                  type="button"
                  className={`ah-swarm-member${isSelf ? ' is-current' : ''}`}
                  disabled={isSelf || isOpening}
                  onClick={() => void openLinkedConversation(sub.providerSessionId, sub.title, sub.hubSessionId)}
                >
                  <span className="ah-swarm-member-top">
                    <span className={`ah-swarm-dot ${dotClass}`} aria-hidden="true" />
                    <span className="ah-swarm-member-name">{sub.title}</span>
                    <span className="ah-swarm-member-role">{roleText}</span>
                  </span>
                  <span className="ah-swarm-member-sub">
                    {isOpening
                      ? (isEn ? 'Opening…' : '正在打开…')
                      : (formatShortModelLabel(sub.model) || sub.kind || (isEn ? 'Open subagent' : '查看子代理'))}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
});

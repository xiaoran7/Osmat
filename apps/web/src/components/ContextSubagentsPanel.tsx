import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type UIEvent } from 'react';
import { dispatchRemoteCommand, makeClientCmdId, splitThinkingContent, type RemoteSessionInfo, type RemoteTranscriptItem } from '../lib/agenthubRemoteClient';
import {
  buildAgentHubSidebarModel,
  isRemoteSessionRunning,
  resolveCandidateConnectPlan,
  sameProviderSessionId,
  type AgentHubSidebarSubItem,
} from '../lib/agenthubSessionTree';
import { subagentLabels } from '../lib/agenthubSubagentHelpers';
import { conversationSelectionKey } from '../lib/conversationList';
import { createOptimisticCandidateSession } from '../lib/remoteCandidateConnect';
import { currentHistory, readSyncedTranscript } from '../lib/searchSyncedMessages';
import { SessionUnreadDot } from '../state/sessionReadState';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { IconChevronRight, IconRefresh, IconSwarm } from './Icons';
import { MarkdownView } from './MarkdownView';
import { registerOverlayBackHandler } from './Primitives';
import { JumpToLatest } from './TimelineMessageActions';

const DEFAULT_VISIBLE_COUNT = 16;
const BOTTOM_FOLLOW_THRESHOLD_PX = 24;

type AnchorSnapshot = {
  id: string;
  scrollTop: number;
  offset: number;
};

function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.clientHeight - el.scrollTop <= BOTTOM_FOLLOW_THRESHOLD_PX;
}

function measureEntryOffset(container: HTMLElement, entry: HTMLElement): number {
  const cRect = container.getBoundingClientRect();
  const eRect = entry.getBoundingClientRect();
  if (eRect.top !== 0 || eRect.height !== 0 || cRect.top !== 0 || cRect.height !== 0) {
    return eRect.top - cRect.top + container.scrollTop;
  }
  return entry.offsetTop;
}

function findEntryById(container: HTMLElement, id: string): HTMLElement | null {
  const nodes = container.querySelectorAll<HTMLElement>('[data-subagent-entry-id]');
  for (const node of nodes) {
    if (node.dataset.subagentEntryId === id) return node;
  }
  return null;
}

type PanelProps = {
  hub: AgentHubGlobalStore;
  parentKey?: string;
  isEn: boolean;
  backButtonRef?: RefObject<HTMLButtonElement | null>;
  onOpenSession?: (runnerId: string, hubSessionId: string) => void;
};

function subagentBindingKey(runnerId: string, providerSessionId: string) {
  return `${runnerId}::${providerSessionId.trim().toLowerCase()}`;
}

export async function readSubagentPreviewWithSession(
  hub: AgentHubGlobalStore,
  child: AgentHubSidebarSubItem,
  signal: AbortSignal,
): Promise<{ items: RemoteTranscriptItem[]; session: RemoteSessionInfo } | undefined> {
  const runner = hub.runners.find(item => item.id === child.runnerId);
  if (!runner?.online || !runner.hostGeneration || hub.fromCache || !hub.browserOnline || signal.aborted) return;
  let session = child.boundSession;
  if (!session && child.candidate && child.canOpen) {
    const candidate = child.candidate;
    const plan = resolveCandidateConnectPlan({ runner, candidate, sessions: hub.sessions, makeFallbackHubId: makeClientCmdId });
    if (plan.kind === 'existing') {
      session = hub.sessions.find(item => item.runnerId === runner.id && item.hubSessionId === plan.hubSessionId);
    } else {
      const result = await dispatchRemoteCommand(runner.id, plan.hubSessionId, runner.hostGeneration,
        { ...plan.command, mode: 'preview' }, undefined, signal);
      if (signal.aborted || !result.ok) return;
      const binding = result.data?.receipt?.result?.binding;
      if ((binding?.provider_session_id && !sameProviderSessionId(candidate.providerSessionId, binding.provider_session_id)) ||
          (binding?.host_generation && binding.host_generation !== runner.hostGeneration) ||
          (binding?.hub_session_id && result.data?.hub_session_id && binding.hub_session_id !== result.data.hub_session_id)) return;
      session = createOptimisticCandidateSession(runner, candidate,
        binding?.hub_session_id || result.data?.hub_session_id || plan.hubSessionId);
    }
  }
  if (!session || session.runnerId !== runner.id || runner.hostGeneration !== session.hostGeneration ||
      !sameProviderSessionId(session.providerSessionId, child.providerSessionId)) return;
  const items = await readSyncedTranscript(hub, session, signal);
  if (!items || signal.aborted) return;
  return { items, session };
}

export async function readSubagentPreview(hub: AgentHubGlobalStore, child: AgentHubSidebarSubItem, signal: AbortSignal) {
  return (await readSubagentPreviewWithSession(hub, child, signal))?.items;
}

function statusText(child: AgentHubSidebarSubItem, isEn: boolean) {
  if (child.status.badgeLabel) return child.status.badgeLabel;
  if (/fail|error/.test(child.executionState)) return isEn ? 'Failed' : '失败';
  if (/cancel|interrupt/.test(child.executionState)) return isEn ? 'Stopped' : '已停止';
  if (/complete|done|finish/.test(child.executionState)) return isEn ? 'Finished' : '已结束';
  return isEn ? 'Idle' : '空闲';
}

export function ContextSubagentsPanel({ hub, parentKey, isEn, backButtonRef, onOpenSession }: PanelProps) {
  const parents = useMemo(() => buildAgentHubSidebarModel({
    runners: hub.runners, sessions: hub.sessions, selectedRunnerId: 'all', selectedAgentId: 'all',
    searchQuery: '', pendingCountForSession: hub.pendingCountForSession, isEn,
  }).items, [hub.runners, hub.sessions, hub.pendingCountForSession, isEn]);
  const active = hub.activeSession;
  const parent = parents.find(item => parentKey ? conversationSelectionKey(item) === parentKey :
    active && item.runnerId === active.runnerId && (item.hubSessionId === active.hubSessionId ||
      item.childItems?.some(child => child.hubSessionId === active.hubSessionId)));
  const children = parent?.childItems ?? [];
  const labels = subagentLabels(children);
  const generation = hub.runners.find(runner => runner.id === parent?.runnerId)?.hostGeneration;
  const [selected, setSelected] = useState<{ id: string; generation?: string }>();
  const index = selected && generation === selected.generation
    ? children.findIndex(child => sameProviderSessionId(child.providerSessionId, selected.id)) : -1;
  const child = children[index];
  const [preview, setPreview] = useState<{ items?: readonly RemoteTranscriptItem[]; loading: boolean; stale?: boolean }>({ loading: false });
  const [rememberedSessions, setRememberedSessions] = useState<Record<string, RemoteSessionInfo>>({});
  const request = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const previewRef = useRef<HTMLElement | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusId = useRef<string | null>(null);
  const rememberedFor = (target: AgentHubSidebarSubItem) => {
    if (!generation) return undefined;
    const saved = rememberedSessions[subagentBindingKey(target.runnerId, target.providerSessionId)];
    return saved && saved.runnerId === target.runnerId && saved.hostGeneration === generation ? saved : undefined;
  };
  const selectedKey = child ? `${child.runnerId}:${child.providerSessionId}` : '';
  const [windowState, setWindowState] = useState<{ key: string; count: number }>({ key: '', count: DEFAULT_VISIBLE_COUNT });
  const [stickToBottom, setStickToBottom] = useState(true);
  const logRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const prevMetaRef = useRef<{ key: string; len: number }>({ key: '', len: 0 });
  const pendingAnchorRef = useRef<AnchorSnapshot | null>(null);

  const rememberedSession = child ? rememberedFor(child) : undefined;
  const effectiveHubSessionId = child ? (child.hubSessionId ?? rememberedSession?.hubSessionId) : undefined;
  const isActive = Boolean(child && active && effectiveHubSessionId && active.runnerId === child.runnerId && active.hubSessionId === effectiveHubSessionId);
  const isLiveStreaming = Boolean(isActive && isRemoteSessionRunning(active));
  const transcript = child ? (isActive ? hub.activeItems : preview.items) : undefined;
  const allEntries = useMemo(() => (
    transcript
      ?.filter(item => item.kind === 'user' || item.kind === 'assistant')
      .map(item => ({ ...item, text: splitThinkingContent(item.text, true).cleanText.trim() }))
      .filter(item => item.text) ?? []
  ), [transcript]);

  const baseVisibleCount = windowState.key === selectedKey ? windowState.count : DEFAULT_VISIBLE_COUNT;
  const appendedWhilePaused = Boolean(
    selectedKey &&
    prevMetaRef.current.key === selectedKey &&
    prevMetaRef.current.len > 0 &&
    allEntries.length > prevMetaRef.current.len &&
    !stickToBottomRef.current,
  );
  const incomingDelta = appendedWhilePaused ? allEntries.length - prevMetaRef.current.len : 0;
  const effectiveVisibleCount = baseVisibleCount + incomingDelta;
  const hiddenCount = Math.max(0, allEntries.length - effectiveVisibleCount);
  const visibleEntries = hiddenCount > 0 ? allEntries.slice(-effectiveVisibleCount) : allEntries;
  const lastEntry = visibleEntries[visibleEntries.length - 1];
  useEffect(() => {
    if (!child) {
      setSelected(undefined);
      const restoreId = returnFocusId.current;
      if (restoreId) {
        returnFocusId.current = null;
        const row = children.find(item => sameProviderSessionId(item.providerSessionId, restoreId)) ?? children[0];
        const target = row && rowRefs.current.get(conversationSelectionKey(row));
        (target ?? backButtonRef?.current ?? listRef.current)?.focus({ preventScroll: true });
      }
      return;
    }
    returnFocusId.current = child.providerSessionId;
    (backButtonRef?.current ?? refreshButtonRef.current ?? previewRef.current)?.focus({ preventScroll: true });
    const unregister = registerOverlayBackHandler(() => setSelected(undefined));
    return () => {
      unregister();
      request.current?.abort();
    };
  }, [child && selected?.id]);

  useLayoutEffect(() => {
    stickToBottomRef.current = true;
    setStickToBottom(true);
    pendingAnchorRef.current = null;
    setWindowState({ key: selectedKey, count: DEFAULT_VISIBLE_COUNT });
  }, [selectedKey]);

  useLayoutEffect(() => {
    if (incomingDelta > 0) {
      setWindowState(prev => ({
        key: selectedKey,
        count: (prev.key === selectedKey ? prev.count : DEFAULT_VISIBLE_COUNT) + incomingDelta,
      }));
    }
    prevMetaRef.current = { key: selectedKey, len: allEntries.length };
    const logEl = logRef.current;
    if (!selectedKey || !logEl) return;
    const pending = pendingAnchorRef.current;
    if (pending) {
      pendingAnchorRef.current = null;
      const anchorEl = findEntryById(logEl, pending.id);
      if (anchorEl) {
        const delta = measureEntryOffset(logEl, anchorEl) - pending.offset;
        logEl.scrollTop = Math.max(0, pending.scrollTop + delta);
      }
      const nearBottom = isNearBottom(logEl);
      stickToBottomRef.current = nearBottom;
      setStickToBottom(prev => (prev === nearBottom ? prev : nearBottom));
      return;
    }
    if (stickToBottomRef.current && visibleEntries.length > 0) {
      logEl.scrollTop = logEl.scrollHeight;
    }
  }, [selectedKey, incomingDelta, allEntries.length, visibleEntries.length, lastEntry?.id, lastEntry?.text, preview.loading]);

  const read = async (target: AgentHubSidebarSubItem) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSelected({ id: target.providerSessionId, generation });
    const remembered = rememberedFor(target);
    const session = target.boundSession ?? remembered;
    const cached = child === target ? preview.items : session && session.hostGeneration === generation
      ? currentHistory(session)?.prepared?.transcript.items : undefined;
    setPreview({ items: cached, loading: true });
    const readTarget = !target.boundSession && remembered ? { ...target, boundSession: remembered } : target;
    const result = await readSubagentPreviewWithSession(hub, readTarget, controller.signal).catch(() => undefined);
    if (controller.signal.aborted) return;
    if (!target.boundSession) {
      const key = subagentBindingKey(target.runnerId, target.providerSessionId);
      if (result) {
        setRememberedSessions(prev => prev[key] === result.session ? prev : { ...prev, [key]: result.session });
      } else if (remembered) {
        setRememberedSessions(prev => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
    setPreview({ items: result?.items ?? cached, loading: false, stale: !result && !!cached });
  };

  const expandWindow = (nextCount: number) => {
    const logEl = logRef.current;
    const firstEntry = logEl?.querySelector<HTMLElement>('[data-subagent-entry-id]');
    const anchorId = firstEntry?.dataset.subagentEntryId;
    if (logEl && firstEntry && anchorId) {
      pendingAnchorRef.current = {
        id: anchorId,
        scrollTop: logEl.scrollTop,
        offset: measureEntryOffset(logEl, firstEntry),
      };
    }
    stickToBottomRef.current = false;
    setStickToBottom(false);
    setWindowState({ key: selectedKey, count: nextCount });
  };

  const handleLogScroll = (event: UIEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    const nearBottom = isNearBottom(event.currentTarget);
    stickToBottomRef.current = nearBottom;
    setStickToBottom(prev => (prev === nearBottom ? prev : nearBottom));
  };

  const jumpToLatest = () => {
    stickToBottomRef.current = true;
    setStickToBottom(true);
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  };

  if (!child) return (
    <section ref={listRef} tabIndex={-1} className="ctx-subagents">
      {parent && <strong className="ctx-subagent-parent">{parent.title}</strong>}
      {children.length === 0 && <div className="ctx-subagent-empty">
        <IconSwarm size={24} />{isEn ? 'No subagents in this session' : '此会话暂无子代理'}
      </div>}
      {children.map((item, position) => {
        const rowKey = conversationSelectionKey(item);
        return (
        <button type="button" key={rowKey} ref={el => { if (el) rowRefs.current.set(rowKey, el); else rowRefs.current.delete(rowKey); }} className="ah-tree-subrow" onClick={() => void read(item)}>
          <span className={`ah-tree-subdot is-${item.status.dotClass}`} aria-hidden="true" />
          <span className="ah-tree-subcopy">
            <span className="ah-tree-subtitle">{labels[position]}</span>
            <span className="ah-tree-submeta">{[statusText(item, isEn), item.model,
              item.depth > 1 && (isEn ? `Level ${item.depth}` : `第 ${item.depth} 层`)].filter(Boolean).join(' · ')}</span>
          </span>
          {item.hubSessionId && <SessionUnreadDot sessionKey={`ah:${item.runnerId}::${item.hubSessionId}`} isEn={isEn} />}
          <IconChevronRight size={16} />
        </button>
        );
      })}
    </section>
  );
  const loadStep = Math.min(DEFAULT_VISIBLE_COUNT, hiddenCount);
  return (
    <section ref={previewRef} tabIndex={-1} className="ctx-subagents is-preview">
      <div className="ah-preview-footer">
        <span>{statusText(child, isEn)} · {isEn ? 'Read only' : '只读'}</span>
        <button ref={refreshButtonRef} type="button" className="remote-icon-btn" aria-disabled={preview.loading || undefined}
          onClick={() => { if (!preview.loading) void read(child); }}
          aria-label={isEn ? 'Refresh preview' : '刷新预览'}><IconRefresh size={16} /></button>
      </div>
      <strong className="ctx-subagent-parent">{labels[index]}</strong>
      <div className="ctx-subagent-log-stage">
        <div ref={logRef} className="ctx-subagent-log" role="log" tabIndex={0} aria-busy={preview.loading}
          aria-label={isEn ? `${labels[index]} transcript` : `${labels[index]} 代理日志`} onScroll={handleLogScroll}>
          {hiddenCount > 0 && (
            <div className="ctx-subagent-window-bar">
              <span className="ctx-subagent-window-count">
                {isEn
                  ? `${hiddenCount} earlier ${hiddenCount === 1 ? 'message' : 'messages'} hidden`
                  : `已隐藏 ${hiddenCount} 条更早消息`}
              </span>
              <div className="ctx-subagent-window-actions">
                <button type="button" className="ctx-subagent-window-btn"
                  onClick={() => expandWindow(effectiveVisibleCount + DEFAULT_VISIBLE_COUNT)}>
                  {isEn ? `Load earlier (+${loadStep})` : `加载更早 (+${loadStep})`}
                </button>
                <button type="button" className="ctx-subagent-window-btn"
                  onClick={() => expandWindow(allEntries.length)}>
                  {isEn ? 'Show all' : '显示全部'}
                </button>
              </div>
            </div>
          )}
          {visibleEntries.map((item, entryIndex) => (
            <div key={item.id} className="ctx-subagent-entry" data-subagent-entry-id={item.id}>
              {item.kind === 'user' ? <p className="sidechat-question">{item.text}</p> :
                <MarkdownView content={item.text} isStreaming={isLiveStreaming && entryIndex === visibleEntries.length - 1} />}
            </div>
          ))}
          {preview.stale && !isActive && <span>{isEn ? 'Refresh failed. Showing cached messages.' : '刷新失败，显示已缓存消息。'}</span>}
          {preview.loading ? <span className="osmat-text-shimmer">{isEn ? 'Loading…' : '正在读取…'}</span> :
            !visibleEntries.length && <span>{transcript ? (isEn ? 'No visible messages' : '暂无可显示的消息') :
              (isEn ? 'Preview unavailable. Refresh to retry.' : '预览不可用，请刷新重试。')}</span>}
        </div>
        {!stickToBottom && visibleEntries.length > 0 && (
          <JumpToLatest isEn={isEn} running={isLiveStreaming} onClick={jumpToLatest} />
        )}
      </div>
      {onOpenSession && effectiveHubSessionId && child.canOpen && <button type="button" className="btn btn-subtle ctx-subagent-open-btn"
        onClick={() => onOpenSession(child.runnerId, effectiveHubSessionId)}>{isEn ? 'Open full session' : '打开完整会话'}</button>}
    </section>
  );
}

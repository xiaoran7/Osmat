import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  fetchRemoteEventsPage, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { firstPromptTitle } from '../lib/codexTranscript';
import { hasTranscriptContent } from './agentHubDiff';
import type { AgentHubPollerGate } from './agentHubPollerGate';
import { getPromptTitleVersion, setCachedRemoteSessionEvents, subscribePromptTitleVersion } from './agentHubPreload';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export function usePromptTitleVersion(): number {
  return useSyncExternalStore(subscribePromptTitleVersion, getPromptTitleVersion, getPromptTitleVersion);
}

const MAX_TITLE_PROBES = 12;

export const titleKey = (runnerId: string, nativeId: string) => `${runnerId}::${nativeId.toLowerCase()}`;

export function promptTitleFromEvents(events: readonly RemoteEventEnvelope[]) {
  for (const envelope of events) {
    const native = envelope.payload.event as { kind?: string; raw?: { params?: Record<string, unknown> } } | undefined;
    const params = native?.raw?.params;
    if (!params) continue;
    const messages = native?.kind === 'history/snapshot' && Array.isArray(params.items) ? params.items : [params.item];
    for (const message of messages) {
      if (message?.role !== 'user' && message?.type !== 'userMessage') continue;
      const content = Array.isArray(message.content)
        ? message.content.map((part: { text?: string }) => part.text).filter(Boolean).join('\n') : message.content;
      const text = message.text || content;
      if (typeof text !== 'string') continue;
      const title = firstPromptTitle(text);
      if (title) return title;
    }
  }
  return undefined;
}

export type RemoteSessionTitlesGuard = Pick<
  AgentHubPollerGate,
  'isPaused' | 'isCoolingDown' | 'onAuthError' | 'onRateLimited'
>;

export function useRemoteSessionTitles(
  endpoint: string, sessions: RemoteSessionInfo[], runners: RemoteRunnerInfo[], online: boolean,
  peek: (target: ActiveRemoteTarget) => { promptTitle?: string } | undefined,
  active: ActiveRemoteTarget | null,
  guard?: RemoteSessionTitlesGuard,
) {
  const [titles, setTitles] = useState(() => new Map<string, string>());
  const guardRef = useRef(guard);
  guardRef.current = guard;
  const pending = useMemo(() => {
    if (!online) return [];
    const byNative = new Map(sessions.map(session => [
      titleKey(session.runnerId, session.providerSessionId ?? ''), session,
    ]));
    return runners.flatMap(runner => runner.online ? runner.candidates.flatMap(candidate => {
      if (runner.localDirect && candidate.provider === 'osmat') return [];
      if (candidate.archived || (candidate.title && !candidate.title.trimStart().startsWith('[附件'))) return [];
      const providerSessionId = candidate.providerSessionId;
      const session = byNative.get(titleKey(runner.id, providerSessionId));
      if (active?.runnerId === runner.id && active.hubSessionId === (session?.hubSessionId ?? providerSessionId)) return [];
      if ((!session && !runner.localDirect) || (session?.hasExplicitTitle && !session.title.startsWith('[附件'))) return [];
      return [{ runnerId: runner.id, hubSessionId: session?.hubSessionId ?? providerSessionId,
        provider: candidate.provider, providerSessionId, localDirect: Boolean(runner.localDirect) }];
    }) : []);
  }, [sessions, runners, online, active]);
  const saveData = Boolean(typeof navigator !== 'undefined' && (navigator as unknown as { connection?: { saveData?: boolean } }).connection?.saveData);
  const pausedOrCooling = Boolean(guard?.isPaused() || guard?.isCoolingDown());
  const target = pausedOrCooling || saveData || titles.size >= MAX_TITLE_PROBES
    ? undefined
    : pending.find(item => !titles.has(titleKey(item.runnerId, item.providerSessionId)));
  const { runnerId, hubSessionId, provider, providerSessionId, localDirect } = target ?? {};
  useEffect(() => {
    setTitles(new Map());
  }, [endpoint]);
  useEffect(() => {
    if (!runnerId || !hubSessionId || !providerSessionId) return;
    if (guardRef.current?.isPaused() || guardRef.current?.isCoolingDown()) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const timer = window.setTimeout(async () => {
      if (signal.aborted || guardRef.current?.isPaused() || guardRef.current?.isCoolingDown()) return;
      const key = titleKey(runnerId, providerSessionId);
      const existing = peek({ runnerId, hubSessionId });
      let title = existing?.promptTitle;
      if (!title) {
        const response = await fetchRemoteEventsPage(
          runnerId, hubSessionId, 0, undefined, signal,
          { provider, providerSessionId, snapshotOnly: localDirect }, false, true,
        ).catch(() => null);
        if (signal.aborted) return;
        if (response?.status === 401 || response?.status === 403) {
          guardRef.current?.onAuthError();
          return;
        }
        if (response?.status === 429) {
          guardRef.current?.onRateLimited(response.retryAfterMs);
          return;
        }
        const events = response?.data?.events ?? [];
        if (response?.ok) {
          title = promptTitleFromEvents(events);
          if (!peek({ runnerId, hubSessionId }) && events[0] && response.data?.local_direct) {
            const snapEvent = { ...events[0], cursor: 0 };
            if (hasTranscriptContent([snapEvent])) {
              setCachedRemoteSessionEvents(runnerId, hubSessionId, [snapEvent], 0, { direct: true });
            }
          }
        }
      }
      setTitles(previous => new Map(previous).set(key, title ?? ''));
    }, titles.size ? 100 : 900);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, runnerId, hubSessionId, provider, providerSessionId, localDirect, titles.size, peek]);
  return titles;
}

import { useEffect, useMemo, useState } from 'react';
import {
  fetchRemoteEventsPage, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { firstPromptTitle } from '../lib/codexTranscript';
import type { ActiveRemoteTarget } from './useAgentHubActions';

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

export function useRemoteSessionTitles(
  endpoint: string, sessions: RemoteSessionInfo[], runners: RemoteRunnerInfo[], online: boolean,
  peek: (target: ActiveRemoteTarget) => { promptTitle?: string } | undefined,
) {
  const [titles, setTitles] = useState(() => new Map<string, string>());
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
      if ((!session && !runner.localDirect) || (session?.hasExplicitTitle && !session.title.startsWith('[附件'))) return [];
      return [{ runnerId: runner.id, hubSessionId: session?.hubSessionId ?? providerSessionId,
        provider: candidate.provider, providerSessionId }];
    }) : []);
  }, [sessions, runners, online]);
  const target = pending.find(item => !titles.has(titleKey(item.runnerId, item.providerSessionId)));
  const { runnerId, hubSessionId, provider, providerSessionId } = target ?? {};
  useEffect(() => {
    setTitles(new Map());
  }, [endpoint, online]);
  useEffect(() => {
    if (!runnerId || !hubSessionId || !providerSessionId) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const timer = window.setTimeout(async () => {
      const key = titleKey(runnerId, providerSessionId);
      let title = peek({ runnerId, hubSessionId })?.promptTitle;
      if (!title) {
        const response = await fetchRemoteEventsPage(runnerId, hubSessionId, 0, undefined, signal, { provider, providerSessionId })
          .catch(() => null);
        if (signal.aborted) return;
        if (response?.ok) title = promptTitleFromEvents(response.data?.events ?? []);
      }
      setTitles(previous => new Map(previous).set(key, title ?? ''));
    }, titles.size ? 100 : 900);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, runnerId, hubSessionId, provider, providerSessionId, titles.size, peek]);
  return titles;
}

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { isAnyLiveExecutionState, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import type { OsmatProductStore } from '../types/product';
import { safeGetStorage, safeSetStorage } from '../utils/experienceContinuity';
import { knownSessionEntryCount } from './productSessionTree';
import type { AgentHubGlobalStore } from './useAgentHubStore';

type Marker = { at: number; unread: boolean; running: boolean; replyId?: string };
const Unread = createContext<ReadonlySet<string>>(new Set());

export function nextMarker(previous: Marker | undefined, at: number, running: boolean, read: boolean, replyId = previous?.replyId): Marker {
  const replaced = previous?.replyId && replyId && previous.replyId !== replyId;
  if (previous && !read && !replaced && (at < previous.at || (previous.running && running))) return previous;
  const updated = previous && !running && (replaced || at > previous.at || previous.running);
  const unread = !read && !!(previous?.unread || updated);
  return { at: replaced ? at : Math.max(previous?.at ?? 0, at), running, unread, replyId };
}

function loadMarkers(key: string) {
  const markers = new Map<string, Marker>();
  try {
    for (const [id, marker] of JSON.parse(safeGetStorage('local', key) ?? '[]')) {
      if (typeof id === 'string' && Number.isFinite(marker?.at) && typeof marker.unread === 'boolean' && typeof marker.running === 'boolean') markers.set(id, marker);
    }
  } catch { return markers; }
  return markers;
}

export function SessionReadProvider({ store, hub, activeKey, children }: {
  store: OsmatProductStore; hub: AgentHubGlobalStore; activeKey: string; children: ReactNode;
}) {
  const scope = JSON.stringify([store.gatewayBaseUrl, hub.draftScope?.endpoint, hub.draftScope?.account]);
  const key = useMemo(() => `osmat:session-read:${computeDeterministicPrefixHash(scope)}`, [scope]);
  const markers = useMemo(() => loadMarkers(key), [key]);
  const [unread, setUnread] = useState(new Set<string>());

  useEffect(
    () =>
      registerPlatformTenantCacheResetHook(() => {
        markers.clear();
        setUnread((previous) => (previous.size === 0 ? previous : new Set()));
      }),
    [markers],
  );
  const remote = !!hub.activeSession;
  const visible = activeKey && !store.drawerOpen && !store.settingsOpen && !store.commandPaletteOpen &&
    (remote ? hub.historyVerified && !hub.loadingHistory && !hub.historyFailed && !hub.fromCache : !store.sessionHistory && !hub.activeTarget);

  useEffect(() => {
    let changed = false;
    const present = new Set<string>();
    const update = (id: string, at: number, running: boolean, read = false, replyId?: string) => {
      const previous = markers.get(id);
      const next = nextMarker(previous, at, running, read, replyId);
      if (previous && previous.at === next.at && previous.replyId === next.replyId && previous.running === next.running && previous.unread === next.unread) return;
      markers.set(id, next);
      changed = true;
    };
    const publish = () => {
      const ids = new Set<string>();
      for (const id of present) if (markers.get(id)?.unread) ids.add(id);
      setUnread(previous => previous.size === ids.size && [...previous].every(id => ids.has(id)) ? previous : ids);
      if (!changed) return;
      changed = false;
      safeSetStorage('local', key, JSON.stringify([...markers]));
    };
    for (const session of store.sessions) {
      if (session.archived) continue;
      present.add(session.sessionId);
      const count = knownSessionEntryCount(session);
      const activeLeafId = session.activeLeafId || undefined;
      const last = activeLeafId
        ? session.entries.find((entry) => entry.id === activeLeafId)
        : session.entries.at(-1);
      if (last && last.kind !== 'assistant' && markers.has(session.sessionId)) continue;
      update(session.sessionId, count, false, false, last?.id ?? activeLeafId);
    }
    for (const session of hub.sessions) {
      const id = `ah:${session.runnerId}::${session.hubSessionId}`;
      present.add(id);
      if (hub.fromCache || !session.online) continue;
      const running = isRemoteSessionRunning(session) || isAnyLiveExecutionState(session.executionState);
      if (!running && !/^(idle|done|completed|failed|error)$/i.test(session.executionState)) continue;
      update(id, session.lastActivityAtMs ?? markers.get(id)?.at ?? 0, running);
    }
    publish();
    if (!visible || !markers.get(activeKey)?.unread) return;
    const markVisible = () => {
      if (document.visibilityState !== 'visible' || !markers.get(activeKey)?.unread) return;
      const area = document.querySelector<HTMLElement>('.osmat-stage-pane:not(.is-cached-hidden) .remote-scroll-area');
      if (!area?.clientHeight || area.closest('[inert]') || area.scrollHeight - area.clientHeight - area.scrollTop > 32) return;
      const marker = markers.get(activeKey)!;
      update(activeKey, marker.at, marker.running, true);
      publish();
    };
    const frame = requestAnimationFrame(markVisible);
    document.addEventListener('visibilitychange', markVisible);
    document.addEventListener('scroll', markVisible, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', markVisible);
      document.removeEventListener('scroll', markVisible, true);
    };
  }, [key, markers, activeKey, visible, store.rightSidebarOpen, store.sessions, hub.sessions, hub.fromCache]);
  return <Unread.Provider value={unread}>{children}</Unread.Provider>;
}

export function SessionUnreadDot({ sessionKey, isEn }: { sessionKey?: string; isEn: boolean }) {
  const unread = useContext(Unread);
  const label = isEn ? 'Unread' : '未读';
  return (sessionKey ? unread.has(sessionKey) : unread.size > 0)
    ? <span role="img" className="session-unread-dot" title={label} aria-label={label} /> : null;
}

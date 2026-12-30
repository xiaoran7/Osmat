/**
 * Remote session deep-link query parsing, service worker message parsing,
 * target resolution, and URL query synchronization (`remoteDeepLink.ts`).
 * Author: Tanner
 */

export const OSMAT_OPEN_REMOTE_SESSION_MESSAGE = 'osmat:open-remote-session';

export interface RemoteDeepLinkTarget {
  runnerId: string;
  sessionId: string;
}

export interface RemoteSessionRef {
  runnerId: string;
  hubSessionId: string;
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function parseRemoteDeepLinkSearch(search: string): RemoteDeepLinkTarget | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search);
    const sessionId = trimmed(params.get('session'));
    if (!sessionId) return null;
    const runnerId = trimmed(params.get('runner'));
    return { runnerId, sessionId };
  } catch {
    return null;
  }
}

export function parseRemoteDeepLinkUrl(rawUrl: string, origin: string): RemoteDeepLinkTarget | null {
  const text = trimmed(rawUrl);
  if (!text) return null;
  try {
    const parsed = new URL(text, origin);
    if (parsed.origin !== origin) return null;
    return parseRemoteDeepLinkSearch(parsed.search);
  } catch {
    return null;
  }
}

export function parseServiceWorkerDeepLinkMessage(data: unknown, origin: string): RemoteDeepLinkTarget | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (record.type !== OSMAT_OPEN_REMOTE_SESSION_MESSAGE) return null;

  let runnerId = trimmed(record.runnerId) || trimmed(record.runner_id);
  let sessionId =
    trimmed(record.sessionId) ||
    trimmed(record.session_id) ||
    trimmed(record.hubSessionId) ||
    trimmed(record.hub_session_id);

  const fromUrl = typeof record.url === 'string' ? parseRemoteDeepLinkUrl(record.url, origin) : null;
  if (!runnerId && fromUrl?.runnerId) runnerId = fromUrl.runnerId;
  if (!sessionId && fromUrl?.sessionId) sessionId = fromUrl.sessionId;
  if (!sessionId) return null;
  return { runnerId, sessionId };
}

export type RunnerlessSessionResolution =
  | { status: 'unique'; session: RemoteSessionRef }
  | { status: 'missing' }
  | { status: 'ambiguous' };

export function resolveRunnerlessRemoteSession(
  hubSessionId: string,
  sessions: ReadonlyArray<RemoteSessionRef>,
): RunnerlessSessionResolution {
  const sessionId = trimmed(hubSessionId);
  if (!sessionId) return { status: 'missing' };
  let uniqueMatch: RemoteSessionRef | null = null;
  for (const s of sessions) {
    if (s.hubSessionId !== sessionId) continue;
    const rid = trimmed(s.runnerId);
    if (!rid) continue;
    if (!uniqueMatch) {
      uniqueMatch = { runnerId: rid, hubSessionId: s.hubSessionId };
    } else if (uniqueMatch.runnerId !== rid) {
      return { status: 'ambiguous' };
    }
  }
  return uniqueMatch ? { status: 'unique', session: uniqueMatch } : { status: 'missing' };
}

export function resolveRemoteDeepLinkTarget(
  target: RemoteDeepLinkTarget,
  sessions: ReadonlyArray<RemoteSessionRef>,
): RemoteSessionRef | null {
  const sessionId = trimmed(target.sessionId);
  if (!sessionId) return null;
  const runnerId = trimmed(target.runnerId);
  if (runnerId) {
    const exact = sessions.find((s) => s.runnerId === runnerId && s.hubSessionId === sessionId);
    return exact ? { runnerId: exact.runnerId, hubSessionId: exact.hubSessionId } : null;
  }
  const resolved = resolveRunnerlessRemoteSession(sessionId, sessions);
  return resolved.status === 'unique' ? resolved.session : null;
}

export function buildRemoteDeepLinkSearch(currentSearch: string, target: RemoteSessionRef | null): string {
  const params = new URLSearchParams(currentSearch);
  if (target && trimmed(target.runnerId) && trimmed(target.hubSessionId)) {
    params.set('runner', target.runnerId.trim());
    params.set('session', target.hubSessionId.trim());
  } else {
    params.delete('runner');
    params.delete('session');
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

export function buildRemoteDeepLinkTargetSearch(
  currentSearch: string,
  target: RemoteDeepLinkTarget | null,
): string {
  const params = new URLSearchParams(currentSearch);
  const sessionId = target ? trimmed(target.sessionId) : '';
  const runnerId = target ? trimmed(target.runnerId) : '';
  if (sessionId) {
    if (runnerId) {
      params.set('runner', runnerId);
    } else {
      params.delete('runner');
    }
    params.set('session', sessionId);
  } else {
    params.delete('runner');
    params.delete('session');
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

function replaceWindowSearch(
  nextSearch: string,
  win: Pick<Window, 'location' | 'history'> | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  if (!win?.location || !win.history?.replaceState) return;
  if (nextSearch === win.location.search) return;
  const nextUrl = `${win.location.pathname}${nextSearch}${win.location.hash}`;
  try {
    win.history.replaceState(win.history.state, '', nextUrl);
  } catch {
    // ignore history errors in sandboxed/opaque origins
  }
}

export function syncRemoteDeepLinkToWindow(
  target: RemoteSessionRef | null,
  win: Pick<Window, 'location' | 'history'> | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  if (!win?.location) return;
  replaceWindowSearch(buildRemoteDeepLinkSearch(win.location.search, target), win);
}

export function syncRemoteDeepLinkTargetToWindow(
  target: RemoteDeepLinkTarget | null,
  win: Pick<Window, 'location' | 'history'> | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  if (!win?.location) return;
  replaceWindowSearch(buildRemoteDeepLinkTargetSearch(win.location.search, target), win);
}

let activeWebPushDeepLinkConsumers = 0;

export function claimWebPushDeepLinkConsumer(): () => void {
  activeWebPushDeepLinkConsumers += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeWebPushDeepLinkConsumers = Math.max(0, activeWebPushDeepLinkConsumers - 1);
  };
}

export function isWebPushDeepLinkConsumerActive(): boolean {
  return activeWebPushDeepLinkConsumers > 0;
}

export function attachPreAppWebPushDeepLinkSync(
  win: Pick<Window, 'location' | 'history'> | undefined = typeof window !== 'undefined' ? window : undefined,
  nav: Partial<Pick<Navigator, 'serviceWorker'>> | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): () => void {
  const sw = nav && 'serviceWorker' in nav ? nav.serviceWorker : undefined;
  if (!win?.location || !sw) {
    return () => {};
  }
  const onMessage = (event: MessageEvent) => {
    if (isWebPushDeepLinkConsumerActive()) return;
    const target = parseServiceWorkerDeepLinkMessage(event.data, win.location.origin);
    if (!target) return;
    syncRemoteDeepLinkTargetToWindow(target, win);
  };
  sw.addEventListener('message', onMessage);
  return () => sw.removeEventListener('message', onMessage);
}

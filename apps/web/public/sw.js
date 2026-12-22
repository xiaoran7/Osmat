/*
 * Osmat Cloud Platform Service Worker (`sw.js`).
 * Push delivery only — intentionally no fetch handler or offline cache so live
 * remote sessions and deployments never serve stale assets.
 */

const WAITING_TITLES = {
  WAITING_PERMISSION: '等待权限批准',
  WAITING_INPUT: '等待输入',
};

const AGENT_LABELS = {
  osmat: 'Osmat',
  claude_code: 'Claude Code',
  claude_desktop: 'Claude Desktop',
  codex: 'Codex',
  antigravity: 'Antigravity',
  zcode: 'ZCode',
  gemini_cli: 'Gemini CLI',
  grok_build: 'Grok',
};

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

const OPEN_REMOTE_SESSION_MESSAGE = 'osmat:open-remote-session';

function readTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeSameOriginUrl(rawUrl) {
  const text = readTrimmedString(rawUrl);
  if (!text) return '/';
  try {
    const parsed = new URL(text, self.location.origin);
    if (parsed.origin !== self.location.origin) return '/';
    return `${parsed.pathname || '/'}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

function buildNotificationDeepLink(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  let url = normalizeSameOriginUrl(source.url);
  let runnerId = readTrimmedString(source.runnerId) || readTrimmedString(source.runner_id);
  let sessionId =
    readTrimmedString(source.sessionId) ||
    readTrimmedString(source.session_id) ||
    readTrimmedString(source.hubSessionId) ||
    readTrimmedString(source.hub_session_id);
  try {
    const parsed = new URL(url, self.location.origin);
    if (!runnerId) runnerId = readTrimmedString(parsed.searchParams.get('runner'));
    if (!sessionId) sessionId = readTrimmedString(parsed.searchParams.get('session'));
  } catch {
    // ignore malformed url
  }
  if (url === '/' && sessionId) {
    const params = new URLSearchParams();
    if (runnerId) params.set('runner', runnerId);
    params.set('session', sessionId);
    url = `/?${params.toString()}`;
  }
  return { url, runnerId, sessionId };
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const agent = AGENT_LABELS[payload.agent] || payload.agent || 'Osmat';
  const stateLabel = WAITING_TITLES[payload.status] || payload.title || '会话状态更新';
  const title = payload.title ? `${payload.title}` : `${agent} · ${stateLabel}`;
  const body =
    payload.body ||
    payload.summary ||
    (payload.workspace ? `${payload.workspace} · ${stateLabel}` : stateLabel);
  const tag = payload.tag || payload.session_id || payload.hub_session_id || 'osmat-platform-alert';
  const deepLink = buildNotificationDeepLink(payload);

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: '/icons/osma-icon-192.png',
      badge: '/icons/osma-icon-64.png',
      data: deepLink,
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const deepLink = buildNotificationDeepLink(event.notification.data);
  const targetUrl = normalizeSameOriginUrl(deepLink.url);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const sameOriginClients = clients.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      const targetClient =
        sameOriginClients.find((client) => client.focused) ||
        sameOriginClients.find((client) => client.visibilityState === 'visible') ||
        sameOriginClients[0];
      if (targetClient) {
        if (typeof targetClient.postMessage === 'function') {
          targetClient.postMessage({
            type: OPEN_REMOTE_SESSION_MESSAGE,
            url: targetUrl,
            runnerId: deepLink.runnerId,
            sessionId: deepLink.sessionId,
          });
        }
        return 'focus' in targetClient ? targetClient.focus() : undefined;
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});

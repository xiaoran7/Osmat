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

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: '/icons/osma-icon-192.png',
      badge: '/icons/osma-icon-64.png',
      data: { url: payload.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});

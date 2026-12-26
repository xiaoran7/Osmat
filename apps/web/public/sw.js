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
const PUSH_SUBSCRIPTION_CHANGED_MESSAGE = 'osmat:push-subscription-changed';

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
    if (sessionId) {
      if (runnerId) {
        parsed.searchParams.set('runner', runnerId);
      }
      parsed.searchParams.set('session', sessionId);
      url = `${parsed.pathname || '/'}${parsed.search}${parsed.hash}`;
    }
  } catch {
    // ignore malformed url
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
      renotify: true,
      icon: '/icons/osma-icon-192.png',
      badge: '/icons/osma-icon-64.png',
      data: deepLink,
    }),
  );
});

function isAuthSubRouteUrl(rawUrl) {
  try {
    const { pathname } = new URL(rawUrl, self.location.origin);
    return (
      pathname === '/verify-email' ||
      pathname.startsWith('/verify-email/') ||
      pathname === '/reset-password' ||
      pathname.startsWith('/reset-password/')
    );
  } catch {
    return false;
  }
}

function pickPreferredClient(clients) {
  return (
    clients.find((client) => client.focused) ||
    clients.find((client) => client.visibilityState === 'visible') ||
    clients[0]
  );
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const deepLink = buildNotificationDeepLink(event.notification.data);
  const targetUrl = normalizeSameOriginUrl(deepLink.url);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      const sameOriginClients = clients.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      const workbenchClients = [];
      const authSubRouteClients = [];
      for (const client of sameOriginClients) {
        if (isAuthSubRouteUrl(client.url)) {
          authSubRouteClients.push(client);
        } else {
          workbenchClients.push(client);
        }
      }
      const workbenchClient = pickPreferredClient(workbenchClients);
      if (workbenchClient) {
        if (typeof workbenchClient.postMessage === 'function') {
          workbenchClient.postMessage({
            type: OPEN_REMOTE_SESSION_MESSAGE,
            url: targetUrl,
            runnerId: deepLink.runnerId,
            sessionId: deepLink.sessionId,
          });
        }
        return typeof workbenchClient.focus === 'function' ? workbenchClient.focus() : undefined;
      }
      const authClient = pickPreferredClient(authSubRouteClients);
      if (authClient && typeof authClient.navigate === 'function') {
        try {
          const navigatedClient = await authClient.navigate(targetUrl);
          const clientToFocus = navigatedClient || authClient;
          return typeof clientToFocus.focus === 'function' ? clientToFocus.focus() : undefined;
        } catch {
          // Fall back to openWindow when navigate throws or rejects.
        }
      }
      if (typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});

function base64UrlToUint8Array(base64Url) {
  const padded = base64Url.padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

async function resolveApplicationServerKey(event) {
  const existingKey =
    event &&
    event.oldSubscription &&
    event.oldSubscription.options &&
    event.oldSubscription.options.applicationServerKey;
  if (existingKey) {
    if (typeof existingKey === 'string') {
      const trimmed = existingKey.trim();
      if (trimmed) return base64UrlToUint8Array(trimmed);
    } else if (typeof existingKey.byteLength === 'number' && existingKey.byteLength > 0) {
      return existingKey;
    }
  }
  const keyRes = await fetch('/v1/push/key', { credentials: 'same-origin' });
  if (!keyRes.ok) return null;
  const data = await keyRes.json();
  const publicKey = readTrimmedString(data && data.public_key);
  if (!publicKey) return null;
  return base64UrlToUint8Array(publicKey);
}

async function rollbackSubscription(sub) {
  if (sub && typeof sub.unsubscribe === 'function') {
    await sub.unsubscribe().catch(() => {});
  }
}

async function handlePushSubscriptionChange(event) {
  const oldEndpoint = readTrimmedString(event && event.oldSubscription && event.oldSubscription.endpoint);
  let nextSub = event && event.newSubscription ? event.newSubscription : null;

  if (!nextSub) {
    const pushManager = self.registration && self.registration.pushManager;
    if (!pushManager || typeof pushManager.subscribe !== 'function') return;
    try {
      const applicationServerKey = await resolveApplicationServerKey(event);
      if (!applicationServerKey) return;
      nextSub = await pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    } catch {
      return;
    }
  }
  if (!nextSub) return;

  let serialized = {};
  if (typeof nextSub.toJSON === 'function') {
    try {
      serialized = nextSub.toJSON() || {};
    } catch {
      serialized = {};
    }
  }
  const endpoint = readTrimmedString(serialized.endpoint || nextSub.endpoint);
  const keys = serialized.keys && typeof serialized.keys === 'object' ? serialized.keys : {};
  const p256dh = readTrimmedString(keys.p256dh);
  const auth = readTrimmedString(keys.auth);
  if (!endpoint) {
    await rollbackSubscription(nextSub);
    return;
  }

  const synced = await fetch('/v1/push/subscriptions', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      endpoint,
      keys: { p256dh, auth },
    }),
  })
    .then((res) => Boolean(res && res.ok))
    .catch(() => false);
  if (!synced) {
    await rollbackSubscription(nextSub);
    return;
  }

  if (oldEndpoint && oldEndpoint !== endpoint) {
    await fetch('/v1/push/subscriptions', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: oldEndpoint }),
    }).catch(() => {});
  }

  if (self.clients && typeof self.clients.matchAll === 'function') {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      try {
        if (new URL(client.url).origin !== self.location.origin) continue;
      } catch {
        continue;
      }
      if (typeof client.postMessage === 'function') {
        client.postMessage({
          type: PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
          endpoint,
          oldEndpoint,
        });
      }
    }
  }
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(handlePushSubscriptionChange(event));
});

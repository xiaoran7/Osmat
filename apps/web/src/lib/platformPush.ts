/**
 * Osmat Cloud Platform Web Push Subscription Client (`platformPush.ts`).
 * Manages `/sw.js` Service Worker registration and `/v1/push/*` VAPID subscriptions.
 * Author: Tanner
 */

import { platformFetch } from './platformGateway';

export type PlatformWebPushStatus =
  | 'unsupported'
  | 'disabled'
  | 'denied'
  | 'subscribed'
  | 'unsubscribed'
  | 'error';

export interface DisablePlatformWebPushOptions {
  skipServerDelete?: boolean;
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.padEnd(Math.ceil(base64Url.length / 4) * 4, '=');
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

async function fetchVapidPublicKey(): Promise<string | null> {
  const res = await platformFetch('/v1/push/key');
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`push_key_${res.status}`);
  const data = (await res.json()) as { public_key?: unknown };
  return typeof data.public_key === 'string' && data.public_key.trim() ? data.public_key.trim() : null;
}

export async function inspectPlatformWebPush(): Promise<PlatformWebPushStatus> {
  if (!isWebPushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  try {
    const key = await fetchVapidPublicKey();
    if (!key) return 'disabled';
    const reg = await navigator.serviceWorker.getRegistration('/sw.js') ?? (await navigator.serviceWorker.getRegistration());
    if (!reg) return 'unsubscribed';
    const sub = await reg.pushManager.getSubscription();
    return sub ? 'subscribed' : 'unsubscribed';
  } catch {
    return 'error';
  }
}

export async function enablePlatformWebPush(): Promise<PlatformWebPushStatus> {
  if (!isWebPushSupported()) return 'unsupported';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    return perm === 'denied' ? 'denied' : 'unsubscribed';
  }
  const vapidKey = await fetchVapidPublicKey();
  if (!vapidKey) return 'disabled';
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  let createdLocally = false;
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(vapidKey),
    });
    createdLocally = true;
  }
  try {
    const serialized = sub.toJSON();
    const payload = {
      endpoint: serialized.endpoint,
      keys: {
        p256dh: serialized.keys?.p256dh ?? '',
        auth: serialized.keys?.auth ?? '',
      },
    };
    const res = await platformFetch('/v1/push/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`push_save_${res.status}`);
    return 'subscribed';
  } catch (err) {
    if (createdLocally) {
      await sub.unsubscribe().catch(() => {});
    }
    throw err;
  }
}

export async function disablePlatformWebPush(
  options?: DisablePlatformWebPushOptions,
): Promise<PlatformWebPushStatus> {
  if (!isWebPushSupported()) return 'unsupported';
  const reg = await navigator.serviceWorker.getRegistration('/sw.js') ?? (await navigator.serviceWorker.getRegistration());
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) {
    if (!options?.skipServerDelete) {
      await platformFetch('/v1/push/subscriptions', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      }).catch(() => {});
    }
    await sub.unsubscribe().catch(() => {});
  }
  return Notification.permission === 'denied' ? 'denied' : 'unsubscribed';
}

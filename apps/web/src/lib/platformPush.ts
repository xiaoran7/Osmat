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

export const PLATFORM_PUSH_OWNER_STORAGE_KEY = 'osmat.v26.platform-push-owner';
export const OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE = 'osmat:push-subscription-changed';

interface StoredPushOwnerRecord {
  userId: string;
  endpoint: string;
}

function getLocalStorageSafe(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readStoredPushOwner(): StoredPushOwnerRecord | null {
  const storage = getLocalStorageSafe();
  if (!storage) return null;
  try {
    const raw = storage.getItem(PLATFORM_PUSH_OWNER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { userId?: unknown; endpoint?: unknown };
    const userId = typeof parsed.userId === 'string' ? parsed.userId.trim() : '';
    const endpoint = typeof parsed.endpoint === 'string' ? parsed.endpoint.trim() : '';
    return userId && endpoint ? { userId, endpoint } : null;
  } catch {
    return null;
  }
}

function writeStoredPushOwner(userId: string, endpoint: string): void {
  const storage = getLocalStorageSafe();
  if (!storage) return;
  try {
    storage.setItem(PLATFORM_PUSH_OWNER_STORAGE_KEY, JSON.stringify({ userId, endpoint }));
  } catch { /* ignore storage restrictions */ }
}

function clearStoredPushOwner(): void {
  const storage = getLocalStorageSafe();
  if (!storage) return;
  try {
    storage.removeItem(PLATFORM_PUSH_OWNER_STORAGE_KEY);
  } catch { /* ignore storage restrictions */ }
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

function extractApplicationServerKeyBytes(sub: PushSubscription): Uint8Array | null | undefined {
  const options = (sub as { options?: { applicationServerKey?: ArrayBuffer | ArrayBufferView | null } }).options;
  if (options === undefined) return undefined;
  const raw = options.applicationServerKey;
  if (raw == null) return null;
  if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
    return new Uint8Array(raw as ArrayBuffer);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function subscriptionMatchesVapidKey(sub: PushSubscription, vapidKey: string): boolean {
  const actual = extractApplicationServerKeyBytes(sub);
  if (actual === undefined) return true;
  if (actual === null) return false;
  try {
    return uint8ArraysEqual(actual, base64UrlToUint8Array(vapidKey));
  } catch {
    return false;
  }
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

export async function inspectPlatformWebPush(currentUserId?: string): Promise<PlatformWebPushStatus> {
  if (!isWebPushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  try {
    const key = await fetchVapidPublicKey();
    if (!key) return 'disabled';
    const reg = await navigator.serviceWorker.getRegistration('/sw.js') ?? (await navigator.serviceWorker.getRegistration());
    if (!reg) return 'unsubscribed';
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return 'unsubscribed';
    if (!subscriptionMatchesVapidKey(sub, key)) return 'unsubscribed';
    const cleanUserId = currentUserId?.trim() ?? '';
    if (cleanUserId) {
      const owner = readStoredPushOwner();
      if (!owner || owner.userId !== cleanUserId || owner.endpoint !== sub.endpoint) {
        return 'unsubscribed';
      }
    }
    return 'subscribed';
  } catch {
    return 'error';
  }
}

export async function enablePlatformWebPush(currentUserId?: string): Promise<PlatformWebPushStatus> {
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
  if (sub && !subscriptionMatchesVapidKey(sub, vapidKey)) {
    await sub.unsubscribe().catch(() => {});
    clearStoredPushOwner();
    sub = null;
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(vapidKey),
    });
    createdLocally = true;
  }
  try {
    const serialized = sub.toJSON();
    const endpoint = serialized.endpoint ?? sub.endpoint;
    const payload = {
      endpoint,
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
    const cleanUserId = currentUserId?.trim() ?? '';
    if (cleanUserId && endpoint) {
      writeStoredPushOwner(cleanUserId, endpoint);
    } else {
      clearStoredPushOwner();
    }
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
  clearStoredPushOwner();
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

function syncRotatedPlatformPushOwner(data: unknown, currentUserId: string): boolean {
  const cleanUserId = currentUserId.trim();
  if (!cleanUserId || !data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  if (record.type !== OSMAT_PUSH_SUBSCRIPTION_CHANGED_MESSAGE) return false;
  const endpoint = typeof record.endpoint === 'string' ? record.endpoint.trim() : '';
  if (!endpoint) return false;
  const oldEndpoint = typeof record.oldEndpoint === 'string' ? record.oldEndpoint.trim() : '';
  const owner = readStoredPushOwner();
  if (!owner || owner.userId !== cleanUserId) return false;
  if (oldEndpoint && owner.endpoint !== oldEndpoint) return false;
  writeStoredPushOwner(cleanUserId, endpoint);
  return true;
}

export function attachPlatformWebPushSubscriptionSync(
  currentUserId: string | null | undefined,
  nav: Partial<Pick<Navigator, 'serviceWorker'>> | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): () => void {
  const cleanUserId = currentUserId?.trim() ?? '';
  const sw = nav && 'serviceWorker' in nav ? nav.serviceWorker : undefined;
  if (!cleanUserId || !sw || typeof sw.addEventListener !== 'function') {
    return () => {};
  }
  const onMessage = (event: MessageEvent) => {
    syncRotatedPlatformPushOwner(event.data, cleanUserId);
  };
  sw.addEventListener('message', onMessage);
  return () => sw.removeEventListener('message', onMessage);
}

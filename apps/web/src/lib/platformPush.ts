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
export const PLATFORM_PUSH_ROTATION_HANDOFF_CACHE = 'osmat-push-rotation-handoff-v1';
export const PLATFORM_PUSH_ROTATION_HANDOFF_KEY = '/__osmat_push_rotation_handoff__';
export const PLATFORM_PUSH_OWNER_CACHE_KEY = '/__osmat_push_owner__';

interface StoredPushOwnerRecord {
  userId: string;
  endpoint: string;
}

interface PendingPushRotationRecord {
  oldEndpoint: string;
  endpoint: string;
  rotatedAt: number;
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

function writeStoredPushOwner(userId: string, endpoint: string): boolean {
  const storage = getLocalStorageSafe();
  if (!storage) return false;
  try {
    storage.setItem(PLATFORM_PUSH_OWNER_STORAGE_KEY, JSON.stringify({ userId, endpoint }));
    return true;
  } catch {
    return false;
  }
}

function clearStoredPushOwner(): void {
  const storage = getLocalStorageSafe();
  if (!storage) return;
  try {
    storage.removeItem(PLATFORM_PUSH_OWNER_STORAGE_KEY);
  } catch { /* ignore storage restrictions */ }
}

function getCacheStorageSafe(): CacheStorage | null {
  try {
    const storage =
      typeof caches !== 'undefined'
        ? caches
        : typeof window !== 'undefined'
          ? (window as Window & { caches?: CacheStorage }).caches
          : undefined;
    return storage && typeof storage.open === 'function' ? storage : null;
  } catch {
    return null;
  }
}

async function readPendingPushRotation(): Promise<PendingPushRotationRecord | null> {
  const storage = getCacheStorageSafe();
  if (!storage) return null;
  try {
    const cache = await storage.open(PLATFORM_PUSH_ROTATION_HANDOFF_CACHE);
    const res = await cache.match(PLATFORM_PUSH_ROTATION_HANDOFF_KEY);
    if (!res) return null;
    const parsed = (await res.json()) as {
      oldEndpoint?: unknown;
      endpoint?: unknown;
      rotatedAt?: unknown;
    };
    const endpoint = typeof parsed.endpoint === 'string' ? parsed.endpoint.trim() : '';
    if (!endpoint) return null;
    const oldEndpoint = typeof parsed.oldEndpoint === 'string' ? parsed.oldEndpoint.trim() : '';
    const rotatedAt = typeof parsed.rotatedAt === 'number' && Number.isFinite(parsed.rotatedAt) ? parsed.rotatedAt : 0;
    return { oldEndpoint, endpoint, rotatedAt };
  } catch {
    return null;
  }
}

async function clearPendingPushRotation(): Promise<void> {
  const storage = getCacheStorageSafe();
  if (!storage) return;
  try {
    const cache = await storage.open(PLATFORM_PUSH_ROTATION_HANDOFF_CACHE);
    await cache.delete(PLATFORM_PUSH_ROTATION_HANDOFF_KEY);
  } catch {
    /* ignore storage restrictions */
  }
}

async function writeSwPushOwnerCache(userId: string, endpoint: string): Promise<void> {
  const storage = getCacheStorageSafe();
  if (!storage || typeof Response === 'undefined') return;
  try {
    const cache = await storage.open(PLATFORM_PUSH_ROTATION_HANDOFF_CACHE);
    await cache.put(
      PLATFORM_PUSH_OWNER_CACHE_KEY,
      new Response(JSON.stringify({ userId, endpoint }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
  } catch {
    /* ignore storage restrictions */
  }
}

async function clearSwPushOwnerCache(): Promise<void> {
  const storage = getCacheStorageSafe();
  if (!storage) return;
  try {
    const cache = await storage.open(PLATFORM_PUSH_ROTATION_HANDOFF_CACHE);
    await cache.delete(PLATFORM_PUSH_OWNER_CACHE_KEY);
  } catch {
    /* ignore storage restrictions */
  }
}

async function reconcilePendingPushRotation(
  currentUserId: string,
  activeEndpoint: string,
  isDisposed?: () => boolean,
): Promise<boolean> {
  const pending = await readPendingPushRotation();
  if (!pending || isDisposed?.()) return false;
  const cleanActiveEndpoint = activeEndpoint.trim();
  if (!cleanActiveEndpoint || pending.endpoint !== cleanActiveEndpoint) {
    await clearPendingPushRotation();
    return false;
  }
  const cleanUserId = currentUserId.trim();
  const owner = readStoredPushOwner();
  if (!cleanUserId || !owner || owner.userId !== cleanUserId) {
    return false;
  }
  if (owner.endpoint === pending.endpoint) {
    await clearPendingPushRotation();
    return true;
  }
  if (pending.oldEndpoint && owner.endpoint !== pending.oldEndpoint) {
    return false;
  }
  if (!writeStoredPushOwner(cleanUserId, pending.endpoint)) {
    return false;
  }
  await writeSwPushOwnerCache(cleanUserId, pending.endpoint);
  await clearPendingPushRotation();
  return true;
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
    if (!sub) {
      await clearPendingPushRotation();
      return 'unsubscribed';
    }
    if (!subscriptionMatchesVapidKey(sub, key)) return 'unsubscribed';
    const cleanUserId = currentUserId?.trim() ?? '';
    if (cleanUserId) {
      await reconcilePendingPushRotation(cleanUserId, sub.endpoint);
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

export async function teardownForeignPlatformWebPush(
  currentUserId: string | null | undefined,
): Promise<boolean> {
  const cleanUserId = currentUserId?.trim() ?? '';
  if (!cleanUserId) return false;
  const owner = readStoredPushOwner();
  if (owner && owner.userId === cleanUserId) {
    await writeSwPushOwnerCache(owner.userId, owner.endpoint);
    return false;
  }
  clearStoredPushOwner();
  await clearPendingPushRotation();
  await clearSwPushOwnerCache();
  if (!isWebPushSupported()) return false;
  try {
    const reg =
      (await navigator.serviceWorker.getRegistration('/sw.js')) ??
      (await navigator.serviceWorker.getRegistration());
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (!sub) return false;
    await sub.unsubscribe().catch(() => {});
    return true;
  } catch {
    return false;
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
  const cleanUserId = currentUserId?.trim() ?? '';
  let sub = await reg.pushManager.getSubscription();
  let createdLocally = false;
  if (sub) {
    if (cleanUserId) {
      await reconcilePendingPushRotation(cleanUserId, sub.endpoint);
    }
    const owner = readStoredPushOwner();
    const ownerMatches =
      !cleanUserId ||
      (owner !== null && owner.userId === cleanUserId && owner.endpoint === sub.endpoint);
    if (!subscriptionMatchesVapidKey(sub, vapidKey) || !ownerMatches) {
      await sub.unsubscribe().catch(() => {});
      clearStoredPushOwner();
      await clearPendingPushRotation();
      await clearSwPushOwnerCache();
      sub = null;
    }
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
    if (cleanUserId && endpoint) {
      writeStoredPushOwner(cleanUserId, endpoint);
      await writeSwPushOwnerCache(cleanUserId, endpoint);
    } else {
      clearStoredPushOwner();
      await clearSwPushOwnerCache();
    }
    await clearPendingPushRotation();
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
  await clearPendingPushRotation();
  await clearSwPushOwnerCache();
  if (!isWebPushSupported()) return 'unsupported';
  const reg = await navigator.serviceWorker.getRegistration('/sw.js') ?? (await navigator.serviceWorker.getRegistration());
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) {
    if (!options?.skipServerDelete) {
      try {
        await platformFetch('/v1/push/subscriptions', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
      } catch {
        /* always proceed to local browser unsubscribe */
      }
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
  if (!writeStoredPushOwner(cleanUserId, endpoint)) return false;
  void writeSwPushOwnerCache(cleanUserId, endpoint);
  return true;
}

async function reconcilePendingPushRotationFromServiceWorker(
  cleanUserId: string,
  sw: ServiceWorkerContainer,
  isDisposed: () => boolean,
): Promise<void> {
  if (typeof sw.getRegistration !== 'function') return;
  try {
    const reg = (await sw.getRegistration('/sw.js')) ?? (await sw.getRegistration());
    if (isDisposed() || !reg || !reg.pushManager || typeof reg.pushManager.getSubscription !== 'function') {
      return;
    }
    const sub = await reg.pushManager.getSubscription();
    if (isDisposed()) return;
    await reconcilePendingPushRotation(cleanUserId, sub?.endpoint ?? '', isDisposed);
  } catch {
    /* ignore SW lookup errors during background sync */
  }
}

export function formatPlatformWebPushToast(
  result: PlatformWebPushStatus,
  next: boolean,
  isEn: boolean,
): string {
  if (result === 'subscribed') {
    return isEn ? 'Browser push notifications enabled' : '已开启浏览器后台推送';
  }
  if (result === 'denied') {
    return isEn
      ? 'Notification permission denied in browser settings'
      : '浏览器通知权限被拒绝，请在站点设置中允许';
  }
  if (result === 'disabled') {
    return isEn ? 'Server Web Push is not configured' : '服务器未启用 Web Push 推送';
  }
  if (next && result === 'unsubscribed') {
    return isEn ? 'Notification permission was not granted' : '未授予浏览器通知权限';
  }
  return isEn ? 'Browser push notifications disabled' : '已关闭浏览器后台推送';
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
  let disposed = false;
  const onMessage = (event: MessageEvent) => {
    if (syncRotatedPlatformPushOwner(event.data, cleanUserId)) {
      void clearPendingPushRotation();
    }
  };
  sw.addEventListener('message', onMessage);
  void reconcilePendingPushRotationFromServiceWorker(cleanUserId, sw, () => disposed);
  return () => {
    disposed = true;
    sw.removeEventListener('message', onMessage);
  };
}

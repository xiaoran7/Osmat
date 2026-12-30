import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { vi } from 'vitest';
import { PLATFORM_PUSH_OWNER_CACHE_KEY, PLATFORM_PUSH_ROTATION_HANDOFF_CACHE } from '../../src/lib/platformPush';

export function loadOwnedPushWorker(origin = 'https://gateway.osmat.example') {
  const source = readFileSync(resolve(process.cwd(), 'apps/web/public/sw.js'), 'utf8');
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const showNotification = vi.fn<(title: string, options: NotificationOptions) => Promise<void>>().mockResolvedValue(undefined);
  const matchAll = vi.fn(async () => [] as Array<Record<string, unknown>>);
  const openWindow = vi.fn(async () => null);
  const owner = { userId: 'user-a', endpoint: 'https://push.example/sub/a' };
  const caches = {
    open: async (name: string) => ({
      match: async (key: string) => name === PLATFORM_PUSH_ROTATION_HANDOFF_CACHE && key === PLATFORM_PUSH_OWNER_CACHE_KEY
        ? Response.json(owner) : undefined,
    }),
  };
  const self = {
    location: { origin },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll, openWindow },
    registration: { showNotification, pushManager: { getSubscription: async () => ({ endpoint: owner.endpoint }) } },
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      const handlers = listeners.get(type) ?? [];
      handlers.push(handler);
      listeners.set(type, handlers);
    },
  };
  vm.runInNewContext(source, { self, URL, URLSearchParams, caches, Response });
  return { listeners, showNotification, matchAll, openWindow };
}

import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { createServerShutdown } from '../src/server-shutdown.js';

describe('@osmat/server shutdown teardown', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function createStartedServerWithWal() {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-shutdown-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-shutdown-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    const hub = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    await hub.start(0, '127.0.0.1');

    const session = hub.productStore.createSession({ title: 'shutdown-wal-test', workspaceRoot: wsDir });
    const entries = Array.from({ length: 8 }, (_, idx) => ({
      id: `entry_${idx}`,
      parentId: idx === 0 ? null : `entry_${idx - 1}`,
      kind: 'message' as const,
      role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `wal payload ${idx} `.repeat(300),
      timestamp: new Date().toISOString(),
    }));
    hub.productStore.appendSessionEntries(session.sessionId, entries);
    await hub.productStore.flush();

    const walPath = join(dataDir, 'osmat-product.db-wal');
    const walBefore = existsSync(walPath) ? statSync(walPath).size : 0;
    expect(walBefore).toBeGreaterThan(0);

    return { hub, walPath, walBefore };
  }

  it('closes productStore and collab and truncates SQLite WAL when store.flush() rejects', async () => {
    const { hub, walPath } = await createStartedServerWithWal();
    const flushErr = new Error('store.flush disk failure');
    vi.spyOn(hub.store, 'flush').mockRejectedValueOnce(flushErr);
    const productFlushSpy = vi.spyOn(hub.productStore, 'flush');
    const productCloseSpy = vi.spyOn(hub.productStore, 'close');
    const collabCloseSpy = vi.spyOn(hub.collab, 'close');

    const firstCall = hub.shutdown();
    const secondCall = hub.shutdown();
    expect(secondCall).toBe(firstCall);

    await expect(firstCall).rejects.toBe(flushErr);
    expect(productFlushSpy).toHaveBeenCalledTimes(1);
    expect(productCloseSpy).toHaveBeenCalledTimes(1);
    expect(collabCloseSpy).toHaveBeenCalledTimes(1);

    const walAfter = existsSync(walPath) ? statSync(walPath).size : 0;
    expect(walAfter).toBe(0);
  });

  it('closes productStore and collab and truncates SQLite WAL when productStore.flush() rejects', async () => {
    const { hub, walPath } = await createStartedServerWithWal();
    const flushErr = new Error('productStore.flush failure');
    const storeFlushSpy = vi.spyOn(hub.store, 'flush');
    vi.spyOn(hub.productStore, 'flush').mockRejectedValueOnce(flushErr);
    const productCloseSpy = vi.spyOn(hub.productStore, 'close');
    const collabCloseSpy = vi.spyOn(hub.collab, 'close');

    await expect(hub.shutdown()).rejects.toBe(flushErr);
    expect(storeFlushSpy).toHaveBeenCalledTimes(1);
    expect(productCloseSpy).toHaveBeenCalledTimes(1);
    expect(collabCloseSpy).toHaveBeenCalledTimes(1);

    const walAfter = existsSync(walPath) ? statSync(walPath).size : 0;
    expect(walAfter).toBe(0);
  });

  it('runs every close hook and rethrows the first error in precedence order on simultaneous failures', async () => {
    const closeErr = new Error('server.close failure');
    const sidecarErr = new Error('sidecar.shutdown failure');
    const storeFlushErr = new Error('store.flush failure');
    const productFlushErr = new Error('productStore.flush failure');
    const productCloseErr = new Error('productStore.close failure');
    const collabCloseErr = new Error('collab.close failure');
    const callOrder: string[] = [];

    const fakeServer = {
      listening: true,
      closeAllConnections: vi.fn(() => callOrder.push('closeAllConnections')),
      close: vi.fn((cb?: (err?: Error) => void) => {
        callOrder.push('server.close');
        cb?.(closeErr);
      }),
    } as unknown as Server;

    const sseCleanup = vi.fn(() => callOrder.push('sseCleanup'));
    const disposeQuickJsPool = vi.fn(() => callOrder.push('disposeQuickJsPool'));
    const shutdown = createServerShutdown({
      server: fakeServer,
      sseCleanups: new Set([sseCleanup]),
      stopRemoteControlAnnounce: vi.fn(() => callOrder.push('stopRemoteControlAnnounce')),
      automation: { dispose: vi.fn(() => callOrder.push('automation.dispose')) },
      runnerSidecar: {
        shutdown: vi.fn(async () => {
          callOrder.push('runnerSidecar.shutdown');
          throw sidecarErr;
        }),
      },
      store: {
        flush: vi.fn(async () => {
          callOrder.push('store.flush');
          throw storeFlushErr;
        }),
      },
      productStore: {
        abortAllActiveRuns: vi.fn(() => callOrder.push('abortAllActiveRuns')),
        flush: vi.fn(async () => {
          callOrder.push('productStore.flush');
          throw productFlushErr;
        }),
        close: vi.fn(() => {
          callOrder.push('productStore.close');
          throw productCloseErr;
        }),
      },
      collab: {
        close: vi.fn(() => {
          callOrder.push('collab.close');
          throw collabCloseErr;
        }),
      },
      stopBackgroundProcesses: vi.fn(async () => {
        callOrder.push('stopBackgroundProcesses');
      }),
      disposeMcpPool: vi.fn(async () => {
        callOrder.push('disposeMcpPool');
      }),
      disposeQuickJsPool,
    });

    const p1 = shutdown();
    const p2 = shutdown();
    expect(p2).toBe(p1);
    await expect(p1).rejects.toBe(closeErr);

    expect(disposeQuickJsPool).toHaveBeenCalledTimes(1);
    expect(callOrder).toContain('productStore.close');
    expect(callOrder).toContain('collab.close');
    expect(callOrder).toContain('disposeQuickJsPool');
  });

  it('continues remaining close hooks when an earlier close hook throws', async () => {
    const productCloseErr = new Error('productStore.close failure');
    const collabClose = vi.fn();
    const disposeQuickJsPool = vi.fn();
    const fakeServer = {
      listening: false,
      closeAllConnections: vi.fn(),
      close: vi.fn((cb?: (err?: Error) => void) => cb?.()),
    } as unknown as Server;

    const shutdown = createServerShutdown({
      server: fakeServer,
      sseCleanups: new Set(),
      stopRemoteControlAnnounce: vi.fn(),
      automation: { dispose: vi.fn() },
      runnerSidecar: { shutdown: vi.fn(async () => {}) },
      store: { flush: vi.fn(async () => {}) },
      productStore: {
        abortAllActiveRuns: vi.fn(),
        flush: vi.fn(async () => {}),
        close: vi.fn(() => {
          throw productCloseErr;
        }),
      },
      collab: { close: collabClose },
      stopBackgroundProcesses: vi.fn(async () => {}),
      disposeMcpPool: vi.fn(async () => {}),
      disposeQuickJsPool,
    });

    await expect(shutdown()).rejects.toBe(productCloseErr);
    expect(collabClose).toHaveBeenCalledTimes(1);
    expect(disposeQuickJsPool).toHaveBeenCalledTimes(1);
  });
});

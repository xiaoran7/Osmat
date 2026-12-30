import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { ProductRunRegistry } from '../src/product-run-registry.js';
import { createServerShutdown, runShutdownWithHardExit } from '../src/server-shutdown.js';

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

  it.each([
    'runnerSidecar.shutdown',
    'stopBackgroundProcesses',
    'disposeMcpPool',
  ] as const)('times out stalled %s within budget and still flushes and closes stores', async (stalledHook) => {
    const callOrder: string[] = [];
    const never = () => new Promise<void>(() => {});
    const fakeServer = {
      listening: false,
      closeAllConnections: vi.fn(),
      close: vi.fn((cb?: (err?: Error) => void) => cb?.()),
    } as unknown as Server;

    const storeFlush = vi.fn(async () => {
      callOrder.push('store.flush');
    });
    const productFlush = vi.fn(async () => {
      callOrder.push('productStore.flush');
    });
    const productClose = vi.fn(() => {
      callOrder.push('productStore.close');
    });
    const collabClose = vi.fn(() => {
      callOrder.push('collab.close');
    });
    const disposeQuickJsPool = vi.fn(() => {
      callOrder.push('disposeQuickJsPool');
    });

    const shutdown = createServerShutdown({
      server: fakeServer,
      sseCleanups: new Set(),
      stopRemoteControlAnnounce: vi.fn(),
      automation: { dispose: vi.fn() },
      runnerSidecar: {
        shutdown: stalledHook === 'runnerSidecar.shutdown' ? never : vi.fn(async () => {}),
      },
      stopBackgroundProcesses: stalledHook === 'stopBackgroundProcesses' ? never : vi.fn(async () => {}),
      disposeMcpPool: stalledHook === 'disposeMcpPool' ? never : vi.fn(async () => {}),
      store: { flush: storeFlush },
      productStore: {
        abortAllActiveRuns: vi.fn(),
        flush: productFlush,
        close: productClose,
      },
      collab: { close: collabClose },
      disposeQuickJsPool,
      childCleanupTimeoutMs: 30,
    });

    const startedAt = Date.now();
    await expect(shutdown()).rejects.toThrow(new RegExp(`timed out after 30ms.*${stalledHook.replace('.', '\\.')}`));
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(storeFlush).toHaveBeenCalledTimes(1);
    expect(productFlush).toHaveBeenCalledTimes(1);
    expect(productClose).toHaveBeenCalledTimes(1);
    expect(collabClose).toHaveBeenCalledTimes(1);
    expect(disposeQuickJsPool).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual([
      'store.flush',
      'productStore.flush',
      'productStore.close',
      'collab.close',
      'disposeQuickJsPool',
    ]);
  });

  it('abortAndDrainActiveRuns waits for finishRun within budget and force-terminates on timeout', async () => {
    const registry = new ProductRunRegistry();
    const fastRun = registry.registerRun('run_fast', 'sess_fast');
    fastRun.abortController.signal.addEventListener('abort', () => {
      setTimeout(() => {
        registry.finishRun(fastRun.runId, fastRun);
      }, 15);
    });

    const drainedRes = await registry.abortAndDrainActiveRuns(250);
    expect(drainedRes).toEqual({ drained: true, remaining: 0 });
    expect(registry.listActiveRuns()).toHaveLength(0);

    const hungRun = registry.registerRun('run_hung', 'sess_hung');
    const startedAt = Date.now();
    const expiredRes = await registry.abortAndDrainActiveRuns(30);
    expect(expiredRes).toEqual({ drained: false, remaining: 1 });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(hungRun.abortController.signal.aborted).toBe(true);
    expect(registry.listActiveRuns()).toHaveLength(0);
  });

  it('POST /v1/internal/shutdown drains active runs before flushing stores', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-shutdown-drain-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-shutdown-drain-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    const hub = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      onShutdownRequested: () => {},
    });
    const { url } = await hub.start(0, '127.0.0.1');
    cleanups.push(async () => {
      await hub.shutdown();
    });

    const session = hub.productStore.createSession({ title: 'drain-order-test', workspaceRoot: wsDir });
    const runCtrl = hub.productStore.registerRun('run_drain_http', session.sessionId);
    const events: string[] = [];

    runCtrl.abortController.signal.addEventListener('abort', () => {
      setTimeout(() => {
        events.push('handler-persist');
        hub.productStore.appendSessionEntries(session.sessionId, [
          {
            id: 'aborted-final-entry',
            parentId: null,
            kind: 'assistant',
            content: 'partial output preserved before flush',
            timestamp: new Date().toISOString(),
          },
        ]);
        events.push('handler-finish');
        hub.productStore.finishRun(runCtrl.runId, runCtrl);
      }, 25);
    });

    const origStoreFlush = hub.store.flush.bind(hub.store);
    const origProductFlush = hub.productStore.flush.bind(hub.productStore);
    vi.spyOn(hub.store, 'flush').mockImplementation(async () => {
      events.push('store.flush');
      return origStoreFlush();
    });
    vi.spyOn(hub.productStore, 'flush').mockImplementation(async () => {
      events.push('productStore.flush');
      return origProductFlush();
    });

    const res = await fetch(`${url}/v1/internal/shutdown`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, shuttingDown: true });

    expect(events.indexOf('handler-persist')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('handler-finish')).toBeGreaterThan(events.indexOf('handler-persist'));
    expect(events.indexOf('store.flush')).toBeGreaterThan(events.indexOf('handler-finish'));
    expect(events.indexOf('productStore.flush')).toBeGreaterThan(events.indexOf('handler-finish'));
    expect(hub.productStore.getSession(session.sessionId)?.entries.some((e) => e.id === 'aborted-final-entry')).toBe(true);
  });

  it('runShutdownWithHardExit forces exit on hung shutdown and clears timer on clean shutdown', async () => {
    vi.useFakeTimers();
    try {
      const hungExit = vi.fn();
      const hungError = vi.fn();
      void runShutdownWithHardExit(() => new Promise<void>(() => {}), {
        exitCode: 0,
        hardExitTimeoutMs: 100,
        shouldExit: true,
        exit: hungExit,
        onError: hungError,
      });

      await vi.advanceTimersByTimeAsync(99);
      expect(hungExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(hungExit).toHaveBeenCalledTimes(1);
      expect(hungExit).toHaveBeenCalledWith(1);
      expect(hungError).toHaveBeenCalledTimes(1);

      const cleanExit = vi.fn();
      const cleanError = vi.fn();
      await runShutdownWithHardExit(async () => {}, {
        exitCode: 0,
        hardExitTimeoutMs: 100,
        shouldExit: true,
        exit: cleanExit,
        onError: cleanError,
      });
      expect(cleanExit).toHaveBeenCalledTimes(1);
      expect(cleanExit).toHaveBeenCalledWith(0);
      expect(cleanError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(200);
      expect(cleanExit).toHaveBeenCalledTimes(1);
      expect(cleanError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Osmat Server Shutdown Teardown (`server-shutdown.ts`).
 * Settles sidecar/background/MCP cleanups and store flushes via `Promise.allSettled`,
 * isolates close hooks so every handle closes even on flush failure, and rethrows
 * the first error in deterministic precedence order.
 * Author: Tanner
 */
import type { Server } from 'node:http';
import { stopAllBackgroundProcesses } from './bg-process-manager.js';
import { disposeLocalMcpPool } from './mcp-client.js';
import { removeLocalHubRuntimeFile } from './osmat-acp-plugin-bridge.js';
import { disposeQuickJsWarmPool } from './quickjs-runner.js';

export interface ServerShutdownDeps {
  server: Server;
  dataDir?: string;
  sseCleanups: Set<() => void>;
  stopRemoteControlAnnounce: () => void;
  automation: { dispose: () => void };
  runnerSidecar: { shutdown: () => Promise<void> };
  store: { flush: () => Promise<void> };
  productStore: {
    abortAllActiveRuns: () => void;
    flush: () => Promise<void>;
    close: () => void;
  };
  collab: { close: () => void };
  waitForPendingStart?: () => Promise<void> | void;
  stopBackgroundProcesses?: () => Promise<unknown>;
  disposeMcpPool?: () => Promise<unknown>;
  disposeQuickJsPool?: () => void;
}

export function createServerShutdown(deps: ServerShutdownDeps): () => Promise<void> {
  const {
    server,
    dataDir,
    sseCleanups,
    stopRemoteControlAnnounce,
    automation,
    runnerSidecar,
    store,
    productStore,
    collab,
    waitForPendingStart,
    stopBackgroundProcesses = stopAllBackgroundProcesses,
    disposeMcpPool = disposeLocalMcpPool,
    disposeQuickJsPool = disposeQuickJsWarmPool,
  } = deps;

  let shutdownPromise: Promise<void> | null = null;

  return () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      stopRemoteControlAnnounce();
      automation.dispose();
      productStore.abortAllActiveRuns();
      if (waitForPendingStart) await waitForPendingStart();
      removeLocalHubRuntimeFile(dataDir);
      for (const cleanup of [...sseCleanups]) cleanup();
      server.closeAllConnections?.();

      let hasErr = false;
      let firstErr: unknown;
      const recordError = (err: unknown): void => {
        if (!hasErr) {
          hasErr = true;
          firstErr = err;
        }
      };

      try {
        if (server.listening) {
          await new Promise<void>((resolveStop, rejectStop) => {
            server.close((err) => (
              err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
                ? rejectStop(err)
                : resolveStop()
            ));
          });
        }
      } catch (err) {
        recordError(err);
      } finally {
        productStore.abortAllActiveRuns();
        const cleanupResults = await Promise.allSettled([
          Promise.resolve().then(() => runnerSidecar.shutdown()),
          Promise.resolve().then(() => stopBackgroundProcesses()),
          Promise.resolve().then(() => disposeMcpPool()),
        ]);
        const flushResults = await Promise.allSettled([
          Promise.resolve().then(() => store.flush()),
          Promise.resolve().then(() => productStore.flush()),
        ]);
        for (const result of cleanupResults) {
          if (result.status === 'rejected') recordError(result.reason);
        }
        for (const result of flushResults) {
          if (result.status === 'rejected') recordError(result.reason);
        }
        for (const closeHook of [
          () => productStore.close(),
          () => collab.close(),
          () => disposeQuickJsPool(),
        ]) {
          try {
            closeHook();
          } catch (err) {
            recordError(err);
          }
        }
      }

      if (hasErr) throw firstErr;
    })();
    return shutdownPromise;
  };
}

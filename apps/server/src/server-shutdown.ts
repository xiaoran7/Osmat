import type { Server } from 'node:http';
import { stopAllBackgroundProcesses } from './bg-process-manager.js';
import { disposeLocalMcpPool } from './mcp-client.js';
import { removeLocalHubRuntimeFile } from './osmat-acp-plugin-bridge.js';
import { DEFAULT_RUN_DRAIN_TIMEOUT_MS } from './product-run-registry.js';
import { disposeQuickJsWarmPool } from './quickjs-runner.js';

export const DEFAULT_CHILD_CLEANUP_TIMEOUT_MS = 1500;
export const DEFAULT_HARD_EXIT_TIMEOUT_MS = 5000;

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
    abortAndDrainActiveRuns?: (timeoutMs?: number) => Promise<unknown>;
    flush: () => Promise<void>;
    close: () => void;
  };
  collab: { close: () => void };
  waitForPendingStart?: () => Promise<void> | void;
  stopBackgroundProcesses?: () => Promise<unknown>;
  disposeMcpPool?: () => Promise<unknown>;
  disposeQuickJsPool?: () => void;
  runDrainTimeoutMs?: number;
  childCleanupTimeoutMs?: number;
}

export interface RunShutdownWithHardExitOptions {
  exitCode?: number;
  hardExitTimeoutMs?: number;
  shouldExit?: boolean;
  exit?: (code: number) => void;
  onError?: (err: unknown) => void;
}

async function awaitChildCleanupsWithBudget(
  tasks: Array<{ name: string; run: () => Promise<unknown> }>,
  timeoutMs: number,
  recordError: (err: unknown) => void,
): Promise<void> {
  const budgetMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : DEFAULT_CHILD_CLEANUP_TIMEOUT_MS;
  const settled = new Array<boolean>(tasks.length).fill(false);
  const reasons = new Array<unknown>(tasks.length);
  const hasReason = new Array<boolean>(tasks.length).fill(false);

  const wrapped = tasks.map((task, idx) =>
    Promise.resolve()
      .then(() => task.run())
      .then(
        () => {
          settled[idx] = true;
        },
        (err) => {
          settled[idx] = true;
          hasReason[idx] = true;
          reasons[idx] = err;
        },
      ),
  );

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(wrapped),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  for (let i = 0; i < tasks.length; i += 1) {
    if (hasReason[i]) recordError(reasons[i]);
  }
  if (timedOut) {
    const pendingNames = tasks.filter((_, idx) => !settled[idx]).map((task) => task.name);
    if (pendingNames.length > 0) {
      recordError(
        new Error(`Server shutdown child cleanup timed out after ${budgetMs}ms (${pendingNames.join(', ')})`),
      );
    }
  }
}

export function runShutdownWithHardExit(
  shutdown: () => Promise<void>,
  options: RunShutdownWithHardExitOptions = {},
): Promise<void> {
  const {
    exitCode = 0,
    hardExitTimeoutMs = DEFAULT_HARD_EXIT_TIMEOUT_MS,
    shouldExit = true,
    exit = (code: number) => process.exit(code),
    onError = (err: unknown) => {
      console.error('[osmat-hub] Shutdown failed', err);
    },
  } = options;

  const budgetMs = Number.isFinite(hardExitTimeoutMs) ? Math.max(0, hardExitTimeoutMs) : DEFAULT_HARD_EXIT_TIMEOUT_MS;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (shouldExit && budgetMs > 0) {
    timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      onError(new Error(`Server shutdown exceeded hard-exit budget (${budgetMs}ms); forcing exit.`));
      exit(1);
    }, budgetMs);
    timer.unref?.();
  }

  return Promise.resolve()
    .then(() => shutdown())
    .then(
      () => {
        if (timer) clearTimeout(timer);
        if (finished) return;
        finished = true;
        if (shouldExit) exit(exitCode);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        if (finished) return;
        finished = true;
        onError(err);
        if (shouldExit) exit(1);
      },
    );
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
    runDrainTimeoutMs = DEFAULT_RUN_DRAIN_TIMEOUT_MS,
    childCleanupTimeoutMs = DEFAULT_CHILD_CLEANUP_TIMEOUT_MS,
  } = deps;

  let shutdownPromise: Promise<void> | null = null;

  return () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      stopRemoteControlAnnounce();
      automation.dispose();
      const drainPromise = productStore.abortAndDrainActiveRuns
        ? Promise.resolve().then(() => productStore.abortAndDrainActiveRuns!(runDrainTimeoutMs))
        : null;
      if (!drainPromise) productStore.abortAllActiveRuns();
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
        if (drainPromise) {
          try {
            await drainPromise;
          } catch (err) {
            recordError(err);
          }
        }
        productStore.abortAllActiveRuns();
        await awaitChildCleanupsWithBudget(
          [
            { name: 'runnerSidecar.shutdown', run: () => runnerSidecar.shutdown() },
            { name: 'stopBackgroundProcesses', run: () => stopBackgroundProcesses() },
            { name: 'disposeMcpPool', run: () => disposeMcpPool() },
          ],
          childCleanupTimeoutMs,
          recordError,
        );
        const flushResults = await Promise.allSettled([
          Promise.resolve().then(() => store.flush()),
          Promise.resolve().then(() => productStore.flush()),
        ]);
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

/**
 * Osmat Hub Startup/Shutdown Lifecycle & Runtime URL Helpers (`hub-lifecycle.ts`).
 * Coordinates async `server.listen()` with `shutdown()`, canonicalizes emitted local hub
 * runtime URLs, and compares CLI entry module paths safely on Windows and POSIX.
 * Author: Tanner
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { posix, win32 } from 'node:path';
import { stopAllBackgroundProcesses } from './bg-process-manager.js';
import { disposeLocalMcpPool } from './mcp-client.js';
import {
  ensureOsmatAcpPluginInstalled,
  removeLocalHubRuntimeFile,
  writeLocalHubRuntimeFile,
} from './osmat-acp-plugin-bridge.js';
import { disposeQuickJsWarmPool } from './quickjs-runner.js';
import { SERVER_VERSION } from './routes-v2.js';

export function formatLocalHubRuntimeUrl(host: string, port: number): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === '0.0.0.0') {
    return `http://127.0.0.1:${port}`;
  }
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : trimmed;
  if (unwrapped === '::' || unwrapped === '::0' || unwrapped === '0:0:0:0:0:0:0:0') {
    return `http://[::1]:${port}`;
  }
  if (unwrapped.includes(':')) {
    return `http://[${unwrapped}]:${port}`;
  }
  return `http://${unwrapped}:${port}`;
}

export function isMatchingEntryPath(
  argvEntry: string | undefined,
  modulePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!argvEntry) return false;
  const resolvePath = platform === 'win32' ? win32.resolve : posix.resolve;
  const entryPath = resolvePath(argvEntry);
  const currentPath = resolvePath(modulePath);
  return platform === 'win32'
    ? entryPath.toLowerCase() === currentPath.toLowerCase()
    : entryPath === currentPath;
}

export interface HubLifecycleDeps {
  server: Server;
  configuredPort: number;
  dataDir?: string;
  apiToken?: string;
  autoStartRunner?: boolean;
  workspaceRootDir: string;
  sseCleanups: Set<() => void>;
  automation: { start(): void; dispose(): void };
  store: { flush(): Promise<void> };
  productStore: { abortAllActiveRuns(): void; flush(): Promise<void>; close(): void };
  collab: { close(): void };
  runnerSidecar: {
    shutdown(): Promise<void>;
    autoStartIfAvailable(workspaceDir: string): Promise<unknown>;
    getStatus(): Promise<{ deviceId: string | null }>;
  };
  crossDeviceBridge: {
    startPeriodicRemoteControlAnnounce(getDeviceId: () => Promise<string | null>): () => void;
  };
}

export function createHubLifecycle(deps: HubLifecycleDeps): {
  start: (port?: number, host?: string) => Promise<{ port: number; url: string }>;
  shutdown: () => Promise<void>;
} {
  let stopRemoteControlAnnounce: (() => void) | null = null;
  let pendingListen: Promise<void> | null = null;
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      stopRemoteControlAnnounce?.();
      stopRemoteControlAnnounce = null;
      deps.automation.dispose();
      deps.productStore.abortAllActiveRuns();
      if (pendingListen) await pendingListen;
      removeLocalHubRuntimeFile(deps.dataDir);
      for (const cleanup of [...deps.sseCleanups]) cleanup();
      deps.server.closeAllConnections?.();
      let closeErr: unknown = null;
      try {
        if (deps.server.listening) {
          await new Promise<void>((resolveStop, rejectStop) => {
            deps.server.close((err) => (
              err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
                ? rejectStop(err)
                : resolveStop()
            ));
          });
        }
      } catch (err) {
        closeErr = err;
      } finally {
        deps.productStore.abortAllActiveRuns();
        const cleanupResults = await Promise.allSettled([
          deps.runnerSidecar.shutdown(),
          stopAllBackgroundProcesses(),
          disposeLocalMcpPool(),
        ]);
        await Promise.all([deps.store.flush(), deps.productStore.flush()]);
        deps.productStore.close();
        deps.collab.close();
        disposeQuickJsWarmPool();
        if (closeErr) throw closeErr;
        for (const result of cleanupResults) {
          if (result.status === 'rejected') throw result.reason;
        }
      }
    })();
    return shutdownPromise;
  };

  const start = (port = deps.configuredPort, host = '127.0.0.1'): Promise<{ port: number; url: string }> => {
    if (shutdownPromise) {
      return Promise.reject(new Error('Osmat server is shutting down'));
    }
    if (pendingListen) {
      return Promise.reject(new Error('Osmat server is already starting'));
    }
    return new Promise<{ port: number; url: string }>((resolveStart, rejectStart) => {
      let settleListen!: () => void;
      pendingListen = new Promise<void>((resolveSettled) => {
        settleListen = resolveSettled;
      });
      const finishListen = () => {
        pendingListen = null;
        settleListen();
      };
      const onError = (err: Error) => {
        finishListen();
        rejectStart(err);
      };
      deps.server.once('error', onError);
      try {
        deps.server.listen(port, host, () => {
          deps.server.removeListener('error', onError);
          finishListen();
          if (shutdownPromise) {
            rejectStart(new Error('Osmat server shutdown during startup'));
            return;
          }
          const addr = deps.server.address() as AddressInfo | null;
          const boundPort = addr?.port ?? port;
          const boundUrl = formatLocalHubRuntimeUrl(host, boundPort);
          const hubToken = (deps.apiToken ?? process.env.OSMAT_API_TOKEN ?? '').trim();
          writeLocalHubRuntimeFile(deps.dataDir, {
            url: boundUrl,
            pid: process.pid,
            version: SERVER_VERSION,
            token: hubToken || undefined,
          });
          if (!process.env.VITEST && process.env.OSMAT_DISABLE_ACP_PLUGIN_SYNC !== '1') {
            ensureOsmatAcpPluginInstalled({ version: SERVER_VERSION, dataDir: deps.dataDir });
          }
          const shouldAutoStart =
            deps.autoStartRunner === true ||
            (deps.autoStartRunner !== false && process.env.OSMAT_AUTO_START_RUNNER === '1');
          if (shouldAutoStart) {
            void deps.runnerSidecar.autoStartIfAvailable(deps.workspaceRootDir).catch(() => { /* best effort */ });
          }
          if (!process.env.VITEST) {
            stopRemoteControlAnnounce = deps.crossDeviceBridge.startPeriodicRemoteControlAnnounce(
              async () => (await deps.runnerSidecar.getStatus()).deviceId,
            );
          }
          deps.automation.start();
          resolveStart({ port: boundPort, url: boundUrl });
        });
      } catch (err) {
        deps.server.removeListener('error', onError);
        finishListen();
        rejectStart(err);
      }
    });
  };

  return { start, shutdown };
}

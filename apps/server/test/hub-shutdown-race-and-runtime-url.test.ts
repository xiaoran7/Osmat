import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLocalHubRuntimeUrl, isMatchingEntryPath } from '../src/hub-lifecycle.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const tempDirs: string[] = [];
const activeHubs: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedHub(dataDir: string, workspaceDir: string): OsmatServerHandle {
  const hub = createOsmatServer({
    port: 0,
    dataDir,
    workspaceDir,
    autoStartRunner: false,
    skipAdbProbe: true,
    agentHubRunnerBin: join(dataDir, 'nonexistent-runner-bin'),
  });
  activeHubs.push(hub);
  return hub;
}

function isIpv6UnavailableError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT';
}

afterEach(async () => {
  while (activeHubs.length > 0) {
    const hub = activeHubs.pop()!;
    await hub.shutdown().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('hub-lifecycle helpers', () => {
  it('canonicalizes wildcard and IPv6 hosts into valid loopback runtime URLs', () => {
    expect(formatLocalHubRuntimeUrl('127.0.0.1', 4390)).toBe('http://127.0.0.1:4390');
    expect(formatLocalHubRuntimeUrl('localhost', 4390)).toBe('http://localhost:4390');
    expect(formatLocalHubRuntimeUrl('0.0.0.0', 4390)).toBe('http://127.0.0.1:4390');
    expect(formatLocalHubRuntimeUrl('', 4390)).toBe('http://127.0.0.1:4390');
    expect(formatLocalHubRuntimeUrl('::', 4390)).toBe('http://[::1]:4390');
    expect(formatLocalHubRuntimeUrl('[::]', 4390)).toBe('http://[::1]:4390');
    expect(formatLocalHubRuntimeUrl('::1', 4390)).toBe('http://[::1]:4390');
    expect(formatLocalHubRuntimeUrl('[::1]', 4390)).toBe('http://[::1]:4390');
    expect(formatLocalHubRuntimeUrl('fe80::1', 4390)).toBe('http://[fe80::1]:4390');

    for (const host of ['127.0.0.1', '0.0.0.0', '::', '[::]', '::1', '[::1]']) {
      expect(() => new URL(formatLocalHubRuntimeUrl(host, 4390))).not.toThrow();
    }
  });

  it('compares CLI entry paths case-insensitively on win32 and case-sensitively on POSIX', () => {
    expect(
      isMatchingEntryPath(
        'c:\\Users\\example\\Osmat\\apps\\server\\dist\\index.js',
        'C:\\Users\\Example\\Osmat\\apps\\server\\dist\\INDEX.JS',
        'win32',
      ),
    ).toBe(true);
    expect(
      isMatchingEntryPath(
        'c:/Users/example/Osmat/apps/server/dist/index.js',
        'C:\\Users\\example\\Osmat\\apps\\server\\dist\\index.js',
        'win32',
      ),
    ).toBe(true);
    expect(
      isMatchingEntryPath(
        'c:\\Users\\example\\Osmat\\apps\\server\\dist\\other.js',
        'C:\\Users\\example\\Osmat\\apps\\server\\dist\\index.js',
        'win32',
      ),
    ).toBe(false);

    expect(
      isMatchingEntryPath('/app/Osmat/apps/server/dist/index.js', '/app/Osmat/apps/server/dist/index.js', 'linux'),
    ).toBe(true);
    expect(
      isMatchingEntryPath('/app/Osmat/apps/server/dist/Index.js', '/app/Osmat/apps/server/dist/index.js', 'linux'),
    ).toBe(false);
    expect(isMatchingEntryPath(undefined, '/app/Osmat/apps/server/dist/index.js', 'linux')).toBe(false);
  });
});

describe('hub startup/shutdown race and runtime URL integration', () => {
  it('waits for in-flight listen, closes the socket, and skips local-hub-runtime.json when shutdown runs during start', async () => {
    const dataDir = makeTempDir('osmat-hub-race-data-');
    const wsDir = makeTempDir('osmat-hub-race-ws-');
    const hub = createIsolatedHub(dataDir, wsDir);

    let observedPort: number | null = null;
    hub.once('listening', () => {
      const addr = hub.address() as AddressInfo | null;
      if (addr && typeof addr.port === 'number') observedPort = addr.port;
    });

    const startPromise = hub.start(0, '127.0.0.1');
    const shutdownPromise = hub.shutdown();

    const [startResult, shutdownResult] = await Promise.allSettled([startPromise, shutdownPromise]);
    expect(shutdownResult.status).toBe('fulfilled');
    expect(startResult.status).toBe('rejected');
    expect(hub.listening).toBe(false);
    expect(existsSync(join(dataDir, 'local-hub-runtime.json'))).toBe(false);

    if (observedPort !== null) {
      await expect(fetch(`http://127.0.0.1:${observedPort}/v1/health`)).rejects.toThrow();
    }
  });

  it('still closes socket and runs productStore.close and collab.close when shutdown during start hits store.flush rejection', async () => {
    const dataDir = makeTempDir('osmat-hub-race-flush-err-data-');
    const wsDir = makeTempDir('osmat-hub-race-flush-err-ws-');
    const hub = createIsolatedHub(dataDir, wsDir);

    const flushErr = new Error('store.flush failure during startup race');
    vi.spyOn(hub.store, 'flush').mockRejectedValueOnce(flushErr);
    const productFlushSpy = vi.spyOn(hub.productStore, 'flush');
    const productCloseSpy = vi.spyOn(hub.productStore, 'close');
    const collabCloseSpy = vi.spyOn(hub.collab, 'close');

    const startPromise = hub.start(0, '127.0.0.1');
    const shutdownPromise = hub.shutdown();

    const [startResult, shutdownResult] = await Promise.allSettled([startPromise, shutdownPromise]);
    expect(startResult.status).toBe('rejected');
    expect(shutdownResult.status).toBe('rejected');
    if (shutdownResult.status === 'rejected') {
      expect(shutdownResult.reason).toBe(flushErr);
    }
    expect(hub.listening).toBe(false);
    expect(existsSync(join(dataDir, 'local-hub-runtime.json'))).toBe(false);
    expect(productFlushSpy).toHaveBeenCalledTimes(1);
    expect(productCloseSpy).toHaveBeenCalledTimes(1);
    expect(collabCloseSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects start immediately after shutdown has already begun', async () => {
    const dataDir = makeTempDir('osmat-hub-after-shutdown-data-');
    const wsDir = makeTempDir('osmat-hub-after-shutdown-ws-');
    const hub = createIsolatedHub(dataDir, wsDir);

    await hub.shutdown();
    await expect(hub.start(0, '127.0.0.1')).rejects.toThrow(/shutting down/i);
    expect(hub.listening).toBe(false);
    expect(existsSync(join(dataDir, 'local-hub-runtime.json'))).toBe(false);
  });

  it('emits canonical http://127.0.0.1:<port> when started on 0.0.0.0 and serves /v1/health with HTTP 200', async () => {
    const dataDir = makeTempDir('osmat-hub-v4-wildcard-data-');
    const wsDir = makeTempDir('osmat-hub-v4-wildcard-ws-');
    const hub = createIsolatedHub(dataDir, wsDir);

    const started = await hub.start(0, '0.0.0.0');
    expect(started.url).toBe(`http://127.0.0.1:${started.port}`);
    expect(() => new URL(started.url)).not.toThrow();

    const runtimeFile = JSON.parse(readFileSync(join(dataDir, 'local-hub-runtime.json'), 'utf8')) as { url: string };
    expect(runtimeFile.url).toBe(`http://127.0.0.1:${started.port}`);

    const res = await fetch(`${started.url}/v1/health`);
    expect(res.status).toBe(200);
  });

  it('emits canonical http://[::1]:<port> when started on ::1 or :: and serves /v1/health with HTTP 200', async () => {
    for (const host of ['::1', '::'] as const) {
      const dataDir = makeTempDir('osmat-hub-v6-data-');
      const wsDir = makeTempDir('osmat-hub-v6-ws-');
      const hub = createIsolatedHub(dataDir, wsDir);

      let started: { port: number; url: string };
      try {
        started = await hub.start(0, host);
      } catch (err) {
        if (isIpv6UnavailableError(err)) return;
        throw err;
      }

      expect(started.url).toBe(`http://[::1]:${started.port}`);
      expect(() => new URL(started.url)).not.toThrow();

      const runtimeFile = JSON.parse(readFileSync(join(dataDir, 'local-hub-runtime.json'), 'utf8')) as { url: string };
      expect(runtimeFile.url).toBe(`http://[::1]:${started.port}`);

      const res = await fetch(`${started.url}/v1/health`);
      expect(res.status).toBe(200);
      await hub.shutdown();
    }
  });
});

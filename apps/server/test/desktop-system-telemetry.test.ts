/**
 * Integration & Security Regression Tests for Host System Telemetry & OpenUU Discovery (`desktop-system-telemetry.test.ts`).
 * Verifies `/v1/desktop/system-status`, `.wasm` MIME type, and zero secret/PIN leakage from OpenUU config files.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOsmatServer,
  probeOpenUuConfigMetadata,
  type OsmatServerHandle,
} from '../src/index.js';
import { sanitizeRemoteControlUrl } from '../src/cross-device-bridge.js';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import {
  DEFAULT_TELEMETRY_STALE_AFTER_MS,
  DesktopSystemTelemetryService,
  isBlockedOpenuuRelayHost,
  normalizeHttpUrl,
  sampleLinuxPower,
  sampleNodeCpuUsagePct,
  sampleNodeDisk,
} from '../src/desktop-system-telemetry.js';

describe('@osmat/server /v1/desktop/system-status & OpenUU non-secret discovery', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('extracts only non-secret OpenUU metadata and never leaks PINs or passwords', () => {
    const dir = makeDir('osmat-openuu-');
    const cfgPath = join(dir, 'service-config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        device_code: '987654321',
        host_pin: 'TOP_SECRET_PIN_42',
        pin: 'ANOTHER_SECRET',
        secret_key_hex: 'deadbeef',
        coord_url: 'https://coord.example.com/',
        relay_url: 'http://100.64.0.42:3340/',
      }),
      'utf8',
    );

    const meta = probeOpenUuConfigMetadata([cfgPath]);
    expect(meta.installed).toBe(true);
    expect(meta.deviceCode).toBe('987654321');
    expect(meta.coordUrl).toBe('https://coord.example.com');
    expect(meta.relayUrl).toBe('http://100.64.0.42:3340');
    const serialized = JSON.stringify(meta);
    expect(serialized).not.toContain('TOP_SECRET_PIN_42');
    expect(serialized).not.toContain('ANOTHER_SECRET');
    expect(serialized).not.toContain('deadbeef');
  });

  it('returns real host system telemetry from GET /v1/desktop/system-status', async () => {
    const dataDir = makeDir('osmat-sys-data-');
    const wsDir = makeDir('osmat-sys-ws-');
    const server = createOsmatServer({ dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/desktop/system-status?force=1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(typeof body.hostname).toBe('string');
    expect(typeof body.osName).toBe('string');
    const cpu = body.cpu as { logicalCores: number; usagePct: number; model: string };
    expect(cpu.logicalCores).toBeGreaterThanOrEqual(1);
    expect(cpu.usagePct).toBeGreaterThanOrEqual(0);
    expect(cpu.usagePct).toBeLessThanOrEqual(100);
    expect(cpu.model.length).toBeGreaterThan(0);
    const mem = body.memory as { totalBytes: number; availableBytes: number; usedPct: number };
    expect(mem.totalBytes).toBeGreaterThan(0);
    expect(mem.availableBytes).toBeLessThanOrEqual(mem.totalBytes);
    const disk = body.disk as { totalBytes: number; freeBytes: number };
    expect(disk.totalBytes).toBeGreaterThan(0);
    const version = body.version as { currentVersion: string; upToDate?: boolean | null };
    expect(version.currentVersion.length).toBeGreaterThan(0);
    expect(version.upToDate).toBeNull();

    // Concurrent forced probes share in-flight sampling instead of stampeding the host.
    const [r1, r2] = await Promise.all([
      fetch(`${url}/v1/desktop/system-status?force=1`),
      fetch(`${url}/v1/desktop/system-status?force=1`),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const [b1, b2] = (await Promise.all([r1.json(), r2.json()])) as Array<Record<string, unknown>>;
    expect(b1.sampledAt).toBe(b2.sampledAt);
  });

  it('serves vendored .wasm assets with application/wasm MIME type', async () => {
    const dataDir = makeDir('osmat-wasm-data-');
    const wsDir = makeDir('osmat-wasm-ws-');
    const staticDir = makeDir('osmat-wasm-static-');
    writeFileSync(join(staticDir, 'sample.wasm'), new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
    const server = createOsmatServer({ dataDir, workspaceDir: wsDir, staticDir, skipAdbProbe: true });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const res = await fetch(`${url}/sample.wasm`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/wasm');
  });

  it('returns null instead of 0 on zero CPU tick delta, statfsSync failure, or zero total memory/disk', async () => {
    const frozenCpu = [{ model: 'Frozen CPU', speed: 3000, times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }];
    expect(await sampleNodeCpuUsagePct(5, () => frozenCpu)).toBeNull();

    const failedDisk = sampleNodeDisk(() => { throw new Error('EACCES'); });
    expect(failedDisk).toMatchObject({ totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null });

    const zeroTotalDisk = sampleNodeDisk(
      () => ({ type: 0, bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0 }),
    );
    expect(zeroTotalDisk.totalBytes).toBeNull();
    expect(zeroTotalDisk.usedPct).toBeNull();

    const svc = new DesktopSystemTelemetryService({
      serverVersion: '2.10.7',
      probes: {
        cpus: () => frozenCpu,
        totalmem: () => 0,
        freemem: () => 0,
        statfsSync: () => { throw new Error('EIO'); },
      },
    });
    const fresh = await svc.getSnapshot(true);
    expect(fresh.cpu.usagePct).toBeNull();
    expect(fresh.memory).toEqual({ totalBytes: null, availableBytes: null, usedBytes: null, usedPct: null });
    expect(fresh.disk.totalBytes).toBeNull();
    expect(fresh.disk.freeBytes).toBeNull();
    expect(fresh.cached).toBe(false);
    expect(fresh.staleAfterMs).toBe(DEFAULT_TELEMETRY_STALE_AFTER_MS);

    const cached = await svc.getSnapshot(false);
    expect(cached.cached).toBe(true);
    expect(cached.sampledAt).toBe(fresh.sampledAt);
    expect(cached.staleAfterMs).toBe(DEFAULT_TELEMETRY_STALE_AFTER_MS);
  });

  it('DesktopNativeBridge.systemStatus parses nullable metrics without clamping to 0 and preserves valid sampledAt', async () => {
    const dir = makeDir('osmat-driver-bin-');
    const fakeBin = join(dir, 'osmat-win-driver.exe');
    writeFileSync(fakeBin, 'stub', 'utf8');
    const driverSampledAt = '2026-12-22T09:12:34Z';
    const bridge = new DesktopNativeBridge({
      driverBinPath: fakeBin,
      runnerOverride: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          source: 'osmat-win-driver',
          hostname: 'WIN-WORKSTATION',
          osName: 'Windows',
          osVersion: '10.0.26100',
          arch: 'x86_64',
          activityState: 'active',
          idleSeconds: 12,
          power: { source: 'ac', batteryPct: null, charging: null },
          cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: null },
          memory: { totalBytes: 34359738368, availableBytes: 17179869184, usedBytes: 17179869184, usedPct: 50 },
          disk: { mount: 'C:\\', totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null },
          version: { component: 'osmat-desktop', currentVersion: '2.10.7' },
          remoteDesktop: { openuu: { installed: false, running: false, serviceInstalled: false }, sunshineDetected: false, rdpEnabled: false },
          sampledAt: driverSampledAt,
        }),
      }),
    });

    const snap = await bridge.systemStatus();
    expect(snap).not.toBeNull();
    expect(snap?.sampledAt).toBe(driverSampledAt);
    expect(snap?.cpu.usagePct).toBeNull();
    expect(snap?.memory.totalBytes).toBe(34359738368);
    expect(snap?.memory.usedPct).toBe(50);
    expect(snap?.disk).toEqual({ mount: 'C:\\', totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null });
  });

  it('probeOpenUuConfigMetadata rejects blocked/credentialed URLs and omits binaryPath while keeping installed=true', () => {
    const dir = makeDir('osmat-openuu-sanitize-');
    const fakeBin = join(dir, 'OpenUU.exe');
    writeFileSync(fakeBin, 'stub', 'utf8');
    const cfgPath = join(dir, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        device_code: '555666777',
        coord_url: 'https://user:pass@relay.1kb.ren:8443/?token=secret',
        relay_url: 'https://n1.iroh.link/relay',
      }),
      'utf8',
    );
    const prevBin = process.env.OSMAT_OPENUU_BIN;
    process.env.OSMAT_OPENUU_BIN = fakeBin;
    try {
      const meta = probeOpenUuConfigMetadata([cfgPath]);
      expect(meta.installed).toBe(true);
      expect(meta.deviceCode).toBe('555666777');
      expect(meta.coordUrl).toBeNull();
      expect(meta.relayUrl).toBeNull();
      expect(meta.binaryPath).toBeNull();

      // Binary-only installation (no config files) still reports installed: true with binaryPath: null.
      const binOnly = probeOpenUuConfigMetadata([]);
      expect(binOnly.installed).toBe(true);
      expect(binOnly.binaryPath).toBeNull();
    } finally {
      if (prevBin === undefined) delete process.env.OSMAT_OPENUU_BIN;
      else process.env.OSMAT_OPENUU_BIN = prevBin;
    }
  });

  it('DesktopNativeBridge.systemStatus and DesktopSystemTelemetryService.getSnapshot sanitize native OpenUU URLs and omit binaryPath', async () => {
    const dir = makeDir('osmat-driver-openuu-');
    const fakeBin = join(dir, 'osmat-win-driver.exe');
    writeFileSync(fakeBin, 'stub', 'utf8');
    const makeBridge = (openuuPayload: Record<string, unknown>) =>
      new DesktopNativeBridge({
        driverBinPath: fakeBin,
        runnerOverride: async () => ({
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            source: 'osmat-win-driver',
            hostname: 'WIN-WORKSTATION',
            osName: 'Windows',
            osVersion: '10.0.26100',
            arch: 'x86_64',
            activityState: 'active',
            idleSeconds: 4,
            power: { source: 'ac', batteryPct: null, charging: null },
            cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 12.5 },
            memory: { totalBytes: 34359738368, availableBytes: 17179869184, usedBytes: 17179869184, usedPct: 50 },
            disk: { mount: 'C:\\', totalBytes: 1000000000, freeBytes: 500000000, usedBytes: 500000000, usedPct: 50 },
            version: { component: 'osmat-desktop', currentVersion: '2.10.7' },
            remoteDesktop: { openuu: openuuPayload, sunshineDetected: false, rdpEnabled: false },
            sampledAt: '2026-12-23T08:00:00Z',
          }),
        }),
      });

    const leakingBridge = makeBridge({
      installed: true,
      running: true,
      serviceInstalled: true,
      deviceCode: '112233445',
      coordUrl: 'https://admin:hunter2@coord.example.com/?secret=1',
      relayUrl: 'https://sub.openuu.org/relay',
      binaryPath: 'C:\\Users\\Alice\\AppData\\Local\\OpenUU\\OpenUU.exe',
    });

    const directSnap = await leakingBridge.systemStatus();
    expect(directSnap?.remoteDesktop?.openuu).toEqual({
      installed: true,
      running: true,
      serviceInstalled: true,
      deviceCode: '112233445',
      coordUrl: null,
      relayUrl: null,
      binaryPath: null,
    });

    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const svc = new DesktopSystemTelemetryService({
        desktopBridge: leakingBridge,
        serverVersion: '2.10.7',
      });
      const snap = await svc.getSnapshot(true);
      expect(snap.source).toBe('osmat-win-driver');
      expect(snap.remoteDesktop?.openuu).toEqual({
        installed: true,
        running: true,
        serviceInstalled: true,
        deviceCode: '112233445',
        coordUrl: null,
        relayUrl: null,
        binaryPath: null,
      });

      const validBridge = makeBridge({
        installed: true,
        running: false,
        serviceInstalled: false,
        deviceCode: '112233445',
        coordUrl: 'http://100.64.0.42:3340/?token=strip#frag',
        relayUrl: 'wss://relay.internal.example:8443/',
        binaryPath: 'C:\\Users\\Alice\\AppData\\Local\\OpenUU\\OpenUU.exe',
      });
      const validSvc = new DesktopSystemTelemetryService({
        desktopBridge: validBridge,
        serverVersion: '2.10.7',
      });
      const validSnap = await validSvc.getSnapshot(true);
      expect(validSnap.remoteDesktop?.openuu).toEqual({
        installed: true,
        running: false,
        serviceInstalled: false,
        deviceCode: '112233445',
        coordUrl: 'http://100.64.0.42:3340',
        relayUrl: 'wss://relay.internal.example:8443',
        binaryPath: null,
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });

  it('isolates forced probes from non-forced inFlight, coalesces concurrent forced calls, and blocks stale cache overwrites', async () => {
    const frozenCpu = [{ model: 'Test CPU', speed: 3000, times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }];
    let memCall = 0;
    const freememByCall = [100 * 1024 ** 2, 200 * 1024 ** 2];
    const svc = new DesktopSystemTelemetryService({
      serverVersion: '2.10.7',
      probes: {
        cpus: () => frozenCpu,
        totalmem: () => 1024 * 1024 ** 2,
        freemem: () => freememByCall[memCall++] ?? 300 * 1024 ** 2,
        statfsSync: () => ({ type: 0, bsize: 4096, blocks: 1000, bfree: 500, bavail: 500, files: 0, ffree: 0 }),
      },
    });

    const origSetTimeout = globalThis.setTimeout;
    let sampleDelayIdx = 0;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === 140) {
        const adjusted = sampleDelayIdx++ === 0 ? 180 : 20;
        return origSetTimeout(fn, adjusted, ...args);
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;

    try {
      const nonForcedPromise = svc.getSnapshot(false);
      const forcedPromise1 = svc.getSnapshot(true);
      const forcedPromise2 = svc.getSnapshot(true);
      const [forced1, forced2] = await Promise.all([forcedPromise1, forcedPromise2]);
      expect(forced1.memory.availableBytes).toBe(100 * 1024 ** 2);
      expect(forced2.sampledAt).toBe(forced1.sampledAt);

      const slowerNonForced = await nonForcedPromise;
      expect(slowerNonForced.memory.availableBytes).toBe(200 * 1024 ** 2);
      expect(memCall).toBe(2);

      // Slower non-forced probe completing after the newer forced probe must not overwrite cached forced metrics.
      const cached = await svc.getSnapshot(false);
      expect(cached.cached).toBe(true);
      expect(cached.memory.availableBytes).toBe(100 * 1024 ** 2);
      expect(cached.sampledAt).toBe(forced1.sampledAt);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('returns null for cpu.logicalCores when os.cpus() is empty or win-driver omits/invalidates core count', async () => {
    const svc = new DesktopSystemTelemetryService({
      serverVersion: '2.10.9',
      probes: {
        cpus: () => [],
        totalmem: () => 8 * 1024 ** 3,
        freemem: () => 4 * 1024 ** 3,
        statfsSync: () => ({ type: 0, bsize: 4096, blocks: 1000, bfree: 500, bavail: 500, files: 0, ffree: 0 }),
      },
    });
    const nodeSnap = await svc.getSnapshot(true);
    expect(nodeSnap.cpu.logicalCores).toBeNull();

    const dir = makeDir('osmat-driver-null-cores-');
    const fakeBin = join(dir, 'osmat-win-driver.exe');
    writeFileSync(fakeBin, 'stub', 'utf8');
    for (const rawCores of [undefined, null, 0, -4, 'bad']) {
      const bridge = new DesktopNativeBridge({
        driverBinPath: fakeBin,
        runnerOverride: async () => ({
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            source: 'osmat-win-driver',
            hostname: 'WIN-NULL-CORES',
            osName: 'Windows',
            osVersion: '10.0.26100',
            arch: 'x86_64',
            activityState: 'active',
            idleSeconds: 0,
            power: { source: 'ac', batteryPct: null, charging: null },
            cpu: { model: 'Ryzen 9', ...(rawCores !== undefined ? { logicalCores: rawCores } : {}), usagePct: 10 },
            memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 8 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, usedPct: 50 },
            disk: { mount: 'C:\\', totalBytes: 500 * 1024 ** 3, freeBytes: 250 * 1024 ** 3, usedBytes: 250 * 1024 ** 3, usedPct: 50 },
            version: { component: 'osmat-desktop', currentVersion: '2.10.9' },
            remoteDesktop: { openuu: { installed: false, running: false, serviceInstalled: false }, sunshineDetected: false, rdpEnabled: false },
            sampledAt: '2026-12-24T10:00:00Z',
          }),
        }),
      });
      const driverSnap = await bridge.systemStatus();
      expect(driverSnap).not.toBeNull();
      expect(driverSnap?.cpu.logicalCores).toBeNull();
    }
  });

  it('blocks trailing-dot, multi-dot, and dot-only public relay hosts across normalizeHttpUrl and sanitizeRemoteControlUrl', () => {
    const blockedUrls = [
      'https://relay.1kb.ren./',
      'https://sub.openuu.org./',
      'https://relay.1kb.ren../',
      'HTTPS://RELAY.1KB.REN./relay',
      'https://./',
    ];
    for (const url of blockedUrls) {
      expect(normalizeHttpUrl(url)).toBeNull();
      expect(sanitizeRemoteControlUrl(url, 'relay', 'public').normalized).toBe('');
      expect(sanitizeRemoteControlUrl(url, 'coord').normalized).toBe('');
    }
    expect(isBlockedOpenuuRelayHost('relay.1kb.ren.')).toBe(true);
    expect(isBlockedOpenuuRelayHost('sub.openuu.org..')).toBe(true);
    expect(isBlockedOpenuuRelayHost('...')).toBe(true);
    expect(isBlockedOpenuuRelayHost('')).toBe(true);
    expect(isBlockedOpenuuRelayHost('coord.example.com')).toBe(false);

    // Valid private, Tailnet, and self-hosted coord/relay URLs remain accepted.
    expect(normalizeHttpUrl('https://coord.example.com/')).toBe('https://coord.example.com');
    expect(normalizeHttpUrl('http://100.64.1.2:8787/')).toBe('http://100.64.1.2:8787');
    expect(sanitizeRemoteControlUrl('http://100.64.1.2:8787/', 'coord', 'tailnet')).toEqual({
      isTailnet: true,
      normalized: 'http://100.64.1.2:8787',
    });
    expect(sanitizeRemoteControlUrl('https://host.tailnet.ts.net/', 'relay', 'tailnet')).toEqual({
      isTailnet: true,
      normalized: 'https://host.tailnet.ts.net',
    });
    expect(sanitizeRemoteControlUrl('wss://relay.internal.example:8443/', 'relay', 'public')).toEqual({
      isTailnet: false,
      normalized: 'wss://relay.internal.example:8443',
    });
  });

  it('DesktopNativeBridge.systemStatus rejects trailing-dot relay URLs, negative idleSeconds, and out-of-range batteryPct to null', async () => {
    const dir = makeDir('osmat-driver-bounds-');
    const fakeBin = join(dir, 'osmat-win-driver.exe');
    writeFileSync(fakeBin, 'stub', 'utf8');
    const runWith = async (overrides: Record<string, unknown>) => {
      const bridge = new DesktopNativeBridge({
        driverBinPath: fakeBin,
        runnerOverride: async () => ({
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            source: 'osmat-win-driver',
            hostname: 'WIN-WORKSTATION',
            osName: 'Windows',
            osVersion: '10.0.26100',
            arch: 'x86_64',
            activityState: 'active',
            idleSeconds: 0,
            power: { source: 'battery', batteryPct: 85, charging: false },
            cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 120 },
            memory: { totalBytes: 34359738368, availableBytes: 17179869184, usedBytes: 17179869184, usedPct: 50 },
            disk: { mount: 'C:\\', totalBytes: 1000000000, freeBytes: 500000000, usedBytes: 500000000, usedPct: 50 },
            version: { component: 'osmat-desktop', currentVersion: '2.10.9' },
            remoteDesktop: {
              openuu: {
                installed: true,
                running: true,
                serviceInstalled: true,
                deviceCode: '112233445',
                coordUrl: 'https://relay.1kb.ren./',
                relayUrl: 'https://sub.openuu.org../',
              },
              sunshineDetected: false,
              rdpEnabled: false,
            },
            sampledAt: '2026-12-24T08:00:00Z',
            ...overrides,
          }),
        }),
      });
      return bridge.systemStatus();
    };

    const invalidSnap = await runWith({
      idleSeconds: -5,
      power: { source: 'battery', batteryPct: 255, charging: false },
      memory: { totalBytes: 34359738368, availableBytes: 17179869184, usedBytes: 17179869184, usedPct: -1 },
      disk: { mount: 'C:\\', totalBytes: 1000000000, freeBytes: 500000000, usedBytes: 500000000, usedPct: 150 },
    });
    expect(invalidSnap?.idleSeconds).toBeNull();
    expect(invalidSnap?.power.batteryPct).toBeNull();
    expect(invalidSnap?.cpu.usagePct).toBeNull();
    expect(invalidSnap?.memory.usedPct).toBeNull();
    expect(invalidSnap?.disk.usedPct).toBeNull();
    expect(invalidSnap?.remoteDesktop?.openuu?.coordUrl).toBeNull();
    expect(invalidSnap?.remoteDesktop?.openuu?.relayUrl).toBeNull();

    const negBatterySnap = await runWith({
      power: { source: 'battery', batteryPct: -1, charging: false },
    });
    expect(negBatterySnap?.power.batteryPct).toBeNull();

    const validBoundarySnap = await runWith({
      idleSeconds: 0,
      power: { source: 'battery', batteryPct: 100, charging: true },
      remoteDesktop: {
        openuu: {
          installed: true,
          running: true,
          serviceInstalled: true,
          deviceCode: '112233445',
          coordUrl: 'https://coord.example.com/',
          relayUrl: 'http://100.64.0.42:3340/',
        },
        sunshineDetected: false,
        rdpEnabled: false,
      },
    });
    expect(validBoundarySnap?.idleSeconds).toBe(0);
    expect(validBoundarySnap?.power.batteryPct).toBe(100);
    expect(validBoundarySnap?.remoteDesktop?.openuu?.coordUrl).toBe('https://coord.example.com');
    expect(validBoundarySnap?.remoteDesktop?.openuu?.relayUrl).toBe('http://100.64.0.42:3340');
  });

  it('sampleNodeDisk reports 0 free bytes and 100% used when bavail is 0 despite positive bfree, while preserving nullish fallback', () => {
    const fullDisk = sampleNodeDisk(
      () => ({ type: 0, bsize: 4096, blocks: 1_000_000, bfree: 50_000, bavail: 0, files: 0, ffree: 0 }),
    );
    expect(fullDisk.totalBytes).toBe(4_096_000_000);
    expect(fullDisk.freeBytes).toBe(0);
    expect(fullDisk.usedBytes).toBe(4_096_000_000);
    expect(fullDisk.usedPct).toBe(100);

    const fallbackDisk = sampleNodeDisk(
      () =>
        ({
          type: 0,
          bsize: 4096,
          blocks: 1_000_000,
          bfree: 50_000,
          bavail: undefined as unknown as number,
          files: 0,
          ffree: 0,
        }),
    );
    expect(fallbackDisk.freeBytes).toBe(204_800_000);
    expect(fallbackDisk.usedPct).toBe(95);
  });

  it('sampleLinuxPower and DesktopSystemTelemetryService ignore scope=Device peripherals and OR multiple Mains supplies', async () => {
    const writeSupply = (root: string, name: string, files: Record<string, string>) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      for (const [k, v] of Object.entries(files)) {
        writeFileSync(join(dir, k), v, 'utf8');
      }
    };

    const peripheralOnlyDir = makeDir('osmat-power-device-only-');
    writeSupply(peripheralOnlyDir, 'hidpp_battery_0', {
      type: 'Battery\n',
      scope: 'Device\n',
      capacity: '20\n',
      status: 'Discharging\n',
    });

    const multiSupplyDir = makeDir('osmat-power-multi-');
    // AC0 omits scope file (common for Linux host AC supplies) and is online; AC1 is offline.
    writeSupply(multiSupplyDir, 'AC0', { type: 'Mains\n', online: '1\n' });
    writeSupply(multiSupplyDir, 'AC1', { type: 'Mains\n', scope: 'System\n', online: '0\n' });
    writeSupply(multiSupplyDir, 'BAT0', {
      type: 'Battery\n',
      scope: 'System\n',
      capacity: '85\n',
      status: 'Charging\n',
    });
    writeSupply(multiSupplyDir, 'hidpp_battery_0', {
      type: 'Battery\n',
      scope: 'Device\n',
      capacity: '20\n',
      status: 'Discharging\n',
    });

    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      expect(sampleLinuxPower(peripheralOnlyDir)).toEqual({
        source: 'unknown',
        batteryPct: null,
        charging: null,
      });

      const usbDir = makeDir('osmat-usb-power-');
      writeSupply(usbDir, 'BAT0', { type: 'Battery', capacity: '25', status: 'Charging' });
      writeSupply(usbDir, 'AC0', { type: 'Mains', online: '0' });
      writeSupply(usbDir, 'usbc', { type: 'USB_PD', scope: 'System', online: '1' });
      expect(sampleLinuxPower(usbDir)).toEqual({ source: 'ac', batteryPct: 25, charging: true });

      expect(sampleLinuxPower(multiSupplyDir)).toEqual({
        source: 'ac',
        batteryPct: 85,
        charging: true,
      });

      const frozenCpu = [{ model: 'Linux CPU', speed: 3000, times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }];
      const svcDeviceOnly = new DesktopSystemTelemetryService({
        serverVersion: '2.10.9',
        probes: {
          cpus: () => frozenCpu,
          totalmem: () => 8 * 1024 ** 3,
          freemem: () => 4 * 1024 ** 3,
          statfsSync: () => ({ type: 0, bsize: 4096, blocks: 1_000_000, bfree: 50_000, bavail: 0, files: 0, ffree: 0 }),
          powerSupplyDir: peripheralOnlyDir,
        },
      });
      const deviceOnlySnap = await svcDeviceOnly.getSnapshot(true);
      expect(deviceOnlySnap.disk.freeBytes).toBe(0);
      expect(deviceOnlySnap.disk.usedPct).toBe(100);
      expect(deviceOnlySnap.power).toEqual({
        source: 'unknown',
        batteryPct: null,
        charging: null,
      });

      const svcMulti = new DesktopSystemTelemetryService({
        serverVersion: '2.10.9',
        probes: {
          cpus: () => frozenCpu,
          totalmem: () => 8 * 1024 ** 3,
          freemem: () => 4 * 1024 ** 3,
          statfsSync: () => ({ type: 0, bsize: 4096, blocks: 1_000_000, bfree: 500_000, bavail: 500_000, files: 0, ffree: 0 }),
          powerSupplyDir: multiSupplyDir,
        },
      });
      const multiSnap = await svcMulti.getSnapshot(true);
      expect(multiSnap.power).toEqual({
        source: 'ac',
        batteryPct: 85,
        charging: true,
      });

      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      expect(sampleLinuxPower(multiSupplyDir)).toEqual({
        source: 'unknown',
        batteryPct: null,
        charging: null,
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });

  it('survives throwing OS probes and returns null instead of clamping negative freemem or bavail to 0', async () => {
    const validCpu = [{ model: 'Host CPU', speed: 3000, times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }];
    const validStatfs = () => ({ type: 0, bsize: 4096, blocks: 1_000_000, bfree: 500_000, bavail: 500_000, files: 0, ffree: 0 });

    // Throwing cpus() must not crash snapshot; memory and disk remain intact.
    const cpuThrowSvc = new DesktopSystemTelemetryService({
      serverVersion: '2.10.9',
      probes: {
        cpus: () => { throw new Error('EPERM cpus'); },
        totalmem: () => 8 * 1024 ** 3,
        freemem: () => 4 * 1024 ** 3,
        statfsSync: validStatfs,
      },
    });
    const cpuThrowSnap = await cpuThrowSvc.getSnapshot(true);
    expect(cpuThrowSnap.ok).toBe(true);
    expect(cpuThrowSnap.cpu.logicalCores).toBeNull();
    expect(cpuThrowSnap.cpu.usagePct).toBeNull();
    expect(cpuThrowSnap.memory.totalBytes).toBe(8 * 1024 ** 3);
    expect(cpuThrowSnap.memory.usedPct).toBe(50);
    expect(cpuThrowSnap.disk.usedPct).toBe(50);

    // Throwing totalmem() and freemem() degrade memory fields cleanly without crashing snapshot.
    const totalMemThrowSvc = new DesktopSystemTelemetryService({
      serverVersion: '2.10.9',
      probes: {
        cpus: () => validCpu,
        totalmem: () => { throw new Error('EIO totalmem'); },
        freemem: () => 4 * 1024 ** 3,
        statfsSync: validStatfs,
      },
    });
    const totalMemThrowSnap = await totalMemThrowSvc.getSnapshot(true);
    expect(totalMemThrowSnap.ok).toBe(true);
    expect(totalMemThrowSnap.memory).toEqual({ totalBytes: null, availableBytes: null, usedBytes: null, usedPct: null });
    expect(totalMemThrowSnap.cpu.logicalCores).toBe(1);

    const freeMemThrowSvc = new DesktopSystemTelemetryService({
      serverVersion: '2.10.9',
      probes: {
        cpus: () => validCpu,
        totalmem: () => 8 * 1024 ** 3,
        freemem: () => { throw new Error('EIO freemem'); },
        statfsSync: validStatfs,
      },
    });
    const freeMemThrowSnap = await freeMemThrowSvc.getSnapshot(true);
    expect(freeMemThrowSnap.ok).toBe(true);
    expect(freeMemThrowSnap.memory).toEqual({ totalBytes: 8 * 1024 ** 3, availableBytes: null, usedBytes: null, usedPct: null });

    // Negative freemem and negative bavail return null instead of clamping to 0 (which falsely reports 100% used).
    const negFreeSvc = new DesktopSystemTelemetryService({
      serverVersion: '2.10.9',
      probes: {
        cpus: () => validCpu,
        totalmem: () => 8 * 1024 ** 3,
        freemem: () => -1024,
        statfsSync: () => ({ type: 0, bsize: 4096, blocks: 1_000_000, bfree: 500_000, bavail: -10, files: 0, ffree: 0 }),
      },
    });
    const negFreeSnap = await negFreeSvc.getSnapshot(true);
    expect(negFreeSnap.memory).toEqual({ totalBytes: 8 * 1024 ** 3, availableBytes: null, usedBytes: null, usedPct: null });
    expect(negFreeSnap.disk.totalBytes).toBe(4_096_000_000);
    expect(negFreeSnap.disk.freeBytes).toBeNull();
    expect(negFreeSnap.disk.usedBytes).toBeNull();
    expect(negFreeSnap.disk.usedPct).toBeNull();

    expect(await sampleNodeCpuUsagePct(5, () => { throw new Error('EACCES'); })).toBeNull();
  });

  it('sampleLinuxPower preserves null for Unknown/unrecognized status and prevents later batteries from clobbering charging=true', () => {
    const writeBattery = (root: string, name: string, capacity: string, status: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'type'), 'Battery\n', 'utf8');
      writeFileSync(join(dir, 'capacity'), `${capacity}\n`, 'utf8');
      writeFileSync(join(dir, 'status'), `${status}\n`, 'utf8');
    };

    const unknownDir = makeDir('osmat-power-unknown-');
    writeBattery(unknownDir, 'BAT0', '60', 'Unknown');

    const unrecognizedDir = makeDir('osmat-power-unrec-');
    writeBattery(unrecognizedDir, 'BAT0', '55', 'CustomVendorState');

    const chargingPlusUnknownDir = makeDir('osmat-power-chg-unk-');
    writeBattery(chargingPlusUnknownDir, 'BAT0', '80', 'Charging');
    writeBattery(chargingPlusUnknownDir, 'BAT1', '50', 'Unknown');

    const chargingPlusDischargingDir = makeDir('osmat-power-chg-dis-');
    writeBattery(chargingPlusDischargingDir, 'BAT0', '80', 'Charging');
    writeBattery(chargingPlusDischargingDir, 'BAT1', '40', 'Discharging');

    const unknownPlusNotChargingDir = makeDir('osmat-power-unk-not-');
    writeBattery(unknownPlusNotChargingDir, 'BAT0', '70', 'Unknown');
    writeBattery(unknownPlusNotChargingDir, 'BAT1', '90', 'Not charging');

    const fullPlusUnknownDir = makeDir('osmat-power-full-unk-');
    writeBattery(fullPlusUnknownDir, 'BAT0', '100', 'Full');
    writeBattery(fullPlusUnknownDir, 'BAT1', '95', 'Unknown');

    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      expect(sampleLinuxPower(unknownDir)).toEqual({ source: 'battery', batteryPct: 60, charging: null });
      expect(sampleLinuxPower(unrecognizedDir)).toEqual({ source: 'battery', batteryPct: 55, charging: null });
      expect(sampleLinuxPower(chargingPlusUnknownDir).charging).toBe(true);
      expect(sampleLinuxPower(chargingPlusDischargingDir).charging).toBe(true);
      expect(sampleLinuxPower(unknownPlusNotChargingDir).charging).toBe(false);
      expect(sampleLinuxPower(fullPlusUnknownDir).charging).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });
});

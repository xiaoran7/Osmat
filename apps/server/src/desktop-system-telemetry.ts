/**
 * Cross-Platform Host System Telemetry Collector & Read-Only OpenUU Discovery (`desktop-system-telemetry.ts`).
 * - Windows: prefers native `osmat-win-driver.exe system-status` (real Win32 power, idle time, OS build, CPU/RAM/disk),
 *   and falls back cleanly to real Node `os` + `statfsSync` metrics when driver binary is not built.
 * - Linux / macOS: reads real Node `os` + `statfsSync` (+ Linux `/sys/class/power_supply`).
 * - Strictly read-only OpenUU config metadata extraction: NEVER reads or emits plaintext PINs/passwords.
 * Author: Tanner
 */
import { existsSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { arch, cpus, freemem, homedir, hostname, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import type {
  DeviceDiskTelemetry,
  DeviceMemoryTelemetry,
  DevicePowerTelemetry,
  DeviceRemoteDesktopHostInfo,
  DeviceSystemSnapshot,
} from '@osmat/protocol';
import type { DesktopNativeBridge } from './desktop-bridge.js';

const CACHE_TTL_MS = 2_500;
export const DEFAULT_TELEMETRY_STALE_AFTER_MS = 30_000;

export type RemoteControlHostMetadata = DeviceRemoteDesktopHostInfo['openuu'];

export interface SystemTelemetryProbes {
  cpus?: typeof cpus;
  statfsSync?: typeof statfsSync;
  totalmem?: typeof totalmem;
  freemem?: typeof freemem;
  powerSupplyDir?: string;
}

export interface SystemTelemetryCollectorOptions {
  desktopBridge?: DesktopNativeBridge;
  serverVersion: string;
  openUuConfigPaths?: string[];
  probes?: SystemTelemetryProbes;
}

function round1(val: number): number {
  return Math.round(Math.max(0, Math.min(100, val)) * 10) / 10;
}

export async function sampleNodeCpuUsagePct(
  delayMs = 150,
  readCpus: typeof cpus = cpus,
): Promise<number | null> {
  const snap = (): { idle: number; total: number } | null => {
    try {
      const list = readCpus();
      if (!Array.isArray(list) || list.length === 0) return null;
      let idle = 0;
      let total = 0;
      for (const c of list) {
        idle += c.times.idle;
        total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
      }
      return { idle, total };
    } catch {
      return null;
    }
  };
  const a = snap();
  if (!a) return null;
  await new Promise((r) => setTimeout(r, delayMs));
  const b = snap();
  if (!b) return null;
  const dTotal = Math.max(0, b.total - a.total);
  const dIdle = Math.max(0, b.idle - a.idle);
  if (dTotal === 0) return null;
  return round1(((dTotal - dIdle) / dTotal) * 100);
}

export function sampleNodeDisk(readStatfs: typeof statfsSync = statfsSync): DeviceDiskTelemetry {
  const mount =
    process.platform === 'win32'
      ? `${(process.env.SystemDrive || 'C:').replace(/\\+$/, '')}\\`
      : '/';
  try {
    const st = readStatfs(mount);
    const bsize = Number(st.bsize || 0);
    const totalBytes = Number(st.blocks || 0) * bsize;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      return { mount, totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null };
    }
    const rawBlocks = st.bavail ?? st.bfree;
    const rawFree = rawBlocks === undefined || rawBlocks === null ? Number.NaN : Number(rawBlocks) * bsize;
    const freeBytes = Number.isFinite(rawFree) && rawFree >= 0 ? Math.min(totalBytes, rawFree) : null;
    const usedBytes = freeBytes !== null ? Math.max(0, totalBytes - freeBytes) : null;
    const usedPct = usedBytes !== null ? round1((usedBytes / totalBytes) * 100) : null;
    return { mount, totalBytes, freeBytes, usedBytes, usedPct };
  } catch {
    return { mount, totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null };
  }
}

function sampleNodeMemory(
  readTotalMem: typeof totalmem = totalmem,
  readFreeMem: typeof freemem = freemem,
): DeviceMemoryTelemetry {
  let totalMem: number;
  try {
    totalMem = readTotalMem();
  } catch {
    return { totalBytes: null, availableBytes: null, usedBytes: null, usedPct: null };
  }
  if (!Number.isFinite(totalMem) || totalMem <= 0) {
    return { totalBytes: null, availableBytes: null, usedBytes: null, usedPct: null };
  }
  let rawFree: number;
  try {
    rawFree = readFreeMem();
  } catch {
    return { totalBytes: totalMem, availableBytes: null, usedBytes: null, usedPct: null };
  }
  const availMem = Number.isFinite(rawFree) && rawFree >= 0 ? Math.min(rawFree, totalMem) : null;
  const usedMem = availMem !== null ? Math.max(0, totalMem - availMem) : null;
  const usedPct = usedMem !== null ? round1((usedMem / totalMem) * 100) : null;
  return { totalBytes: totalMem, availableBytes: availMem, usedBytes: usedMem, usedPct };
}

export function sampleLinuxPower(baseDir = '/sys/class/power_supply'): DevicePowerTelemetry {
  if (process.platform !== 'linux') {
    return { source: 'unknown', batteryPct: null, charging: null };
  }
  if (!existsSync(baseDir)) {
    return { source: 'unknown', batteryPct: null, charging: null };
  }
  let acOnline: boolean | null = null;
  let batteryPct: number | null = null;
  let charging: boolean | null = null;
  try {
    for (const entry of readdirSync(baseDir)) {
      try {
        const dir = join(baseDir, entry);
        const scopePath = join(dir, 'scope');
        if (existsSync(scopePath) && readFileSync(scopePath, 'utf8').trim().toLowerCase() === 'device') {
          continue;
        }
        const typePath = join(dir, 'type');
        if (!existsSync(typePath)) continue;
        const type = readFileSync(typePath, 'utf8').trim().toLowerCase();
        if ((type === 'mains' || type === 'usb' || type.startsWith('usb_')) && existsSync(join(dir, 'online'))) {
          const isOnline = readFileSync(join(dir, 'online'), 'utf8').trim() === '1';
          acOnline = acOnline === true || isOnline;
        } else if (type === 'battery') {
          if (existsSync(join(dir, 'capacity'))) {
            const cap = Number.parseInt(readFileSync(join(dir, 'capacity'), 'utf8').trim(), 10);
            if (Number.isFinite(cap) && cap >= 0 && cap <= 100) batteryPct = cap;
          }
          if (existsSync(join(dir, 'status'))) {
            const st = readFileSync(join(dir, 'status'), 'utf8').trim().toLowerCase();
            if (st === 'charging') {
              charging = true;
            } else if (st === 'discharging' || st === 'not charging' || st === 'full') {
              if (charging !== true) charging = false;
            }
          }
        }
      } catch {
        /* ignore individual unreadable sysfs power_supply entries */
      }
    }
  } catch {
    return { source: 'unknown', batteryPct: null, charging: null };
  }
  const source = acOnline === true ? 'ac' : acOnline === false ? 'battery' : batteryPct !== null ? 'battery' : 'unknown';
  return { source, batteryPct, charging };
}

const BLOCKED_OPENUU_RELAY_HOSTS = [
  '1kb.ren',
  'openuu.org',
  'iroh.network',
  'iroh.link',
  'iroh.computer',
  'n0.computer',
  'stun.l.google.com',
  'stun.cloudflare.com',
];

export function isBlockedOpenuuRelayHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  return BLOCKED_OPENUU_RELAY_HOSTS.some((b) => normalized === b || normalized.endsWith(`.${b}`));
}

export function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
      return null;
    }
    if (isBlockedOpenuuRelayHost(parsed.hostname)) {
      return null;
    }
    const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${proto}//${parsed.host}${cleanPath}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Strictly extracts ONLY non-secret OpenUU host discovery metadata (`deviceCode`, `coordUrl`, `relayUrl`).
 * Never reads or forwards `pin`, `host_pin`, `password`, `secret_key`, or `token` fields.
 */
export function probeOpenUuConfigMetadata(candidatePaths?: string[]): DeviceRemoteDesktopHostInfo['openuu'] {
  const paths = candidatePaths ?? buildDefaultOpenUuConfigPaths();
  let deviceCode: string | null = null;
  let coordUrl: string | null = null;
  let relayUrl: string | null = null;
  let configFound = false;

  for (const filePath of paths) {
    if (!existsSync(filePath)) continue;
    configFound = true;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') continue;
      if (!deviceCode) {
        const rawCode = parsed.device_code ?? parsed.deviceCode;
        if (typeof rawCode === 'string') {
          const clean = rawCode.trim();
          if (clean.length >= 6 && clean.length <= 32) deviceCode = clean;
        }
      }
      if (!coordUrl) {
        coordUrl = normalizeHttpUrl(parsed.coord_url ?? parsed.coordUrl);
      }
      if (!relayUrl) {
        relayUrl = normalizeHttpUrl(parsed.relay_url ?? parsed.relayUrl);
      }
    } catch {
      /* ignore malformed/locked config files */
    }
  }

  const binaryPath = findOpenUuBinaryPath();
  return {
    installed: Boolean(binaryPath || configFound),
    running: null,
    serviceInstalled: false,
    deviceCode,
    coordUrl,
    relayUrl,
    binaryPath: null,
  };
}

function buildDefaultOpenUuConfigPaths(): string[] {
  const out: string[] = [];
  if (process.platform === 'win32') {
    const pd = process.env.ProgramData;
    const roaming = process.env.APPDATA;
    const local = process.env.LOCALAPPDATA;
    if (pd) {
      out.push(join(pd, 'OpenUU', 'service_host_config.json'), join(pd, 'OpenUU', 'identity.json'), join(pd, 'OpenUU', 'config.json'));
    }
    if (roaming) {
      out.push(join(roaming, 'OpenUU', 'identity.json'), join(roaming, 'OpenUU', 'config.json'), join(roaming, 'OpenUU', 'settings.json'));
    }
    if (local) {
      out.push(join(local, 'OpenUU', 'config.json'), join(local, 'OpenUU', 'settings.json'), join(local, 'OpenUU', 'identity.json'));
    }
  } else if (process.platform === 'darwin') {
    const base = join(homedir(), 'Library', 'Application Support', 'OpenUU');
    out.push(join(base, 'config.json'), join(base, 'identity.json'));
  } else {
    const base = join(homedir(), '.config', 'openuu');
    out.push(join(base, 'config.json'), join(base, 'identity.json'));
  }
  return out;
}

function findOpenUuBinaryPath(): string | null {
  const candidates: string[] = [];
  if (process.env.OSMAT_OPENUU_BIN?.trim()) candidates.push(process.env.OSMAT_OPENUU_BIN.trim());
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'OpenUU', 'OpenUU.exe'));
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'OpenUU', 'OpenUU.exe'));
      candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'OpenUU', 'OpenUU.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/OpenUU.app/Contents/MacOS/OpenUU');
  }
  return candidates.find((p) => existsSync(p)) ?? null;
}

function friendlyOsName(): string {
  const p = platform();
  if (p === 'win32') return 'Windows';
  if (p === 'darwin') return 'macOS';
  if (p === 'linux') return 'Linux';
  return p;
}

export class DesktopSystemTelemetryService {
  private cached: { at: number; snapshot: DeviceSystemSnapshot } | null = null;
  private inFlight: Promise<DeviceSystemSnapshot> | null = null;
  private forcedInFlight: Promise<DeviceSystemSnapshot> | null = null;
  private collectSeq = 0;
  private cachedSeq = 0;
  private readonly desktopBridge?: DesktopNativeBridge;
  private readonly serverVersion: string;
  private readonly openUuConfigPaths?: string[];
  private readonly probes?: SystemTelemetryProbes;

  constructor(options: SystemTelemetryCollectorOptions) {
    this.desktopBridge = options.desktopBridge;
    this.serverVersion = options.serverVersion;
    this.openUuConfigPaths = options.openUuConfigPaths;
    this.probes = options.probes;
  }

  /** Fast synchronous read-only remote-control host metadata without spawning driver subprocesses. */
  public getRemoteControlHostInfo(): RemoteControlHostMetadata {
    if (this.cached && Date.now() - this.cached.at < CACHE_TTL_MS && this.cached.snapshot.remoteDesktop?.openuu) {
      return this.cached.snapshot.remoteDesktop.openuu;
    }
    return probeOpenUuConfigMetadata(this.openUuConfigPaths);
  }

  async getSnapshot(force = false): Promise<DeviceSystemSnapshot> {
    const now = Date.now();
    if (!force && this.cached && now - this.cached.at < CACHE_TTL_MS) {
      return {
        ...this.cached.snapshot,
        cached: true,
        staleAfterMs: this.cached.snapshot.staleAfterMs ?? DEFAULT_TELEMETRY_STALE_AFTER_MS,
      };
    }
    if (force) {
      if (this.forcedInFlight) {
        return this.forcedInFlight;
      }
      const seq = ++this.collectSeq;
      const run = this.collectFreshSnapshot(seq).finally(() => {
        if (this.forcedInFlight === run) {
          this.forcedInFlight = null;
        }
      });
      this.forcedInFlight = run;
      return run;
    }
    if (this.forcedInFlight) {
      return this.forcedInFlight;
    }
    if (this.inFlight) {
      return this.inFlight;
    }

    const seq = ++this.collectSeq;
    const run = this.collectFreshSnapshot(seq).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    });
    this.inFlight = run;
    return run;
  }

  private recordSnapshot(seq: number, snapshot: DeviceSystemSnapshot): DeviceSystemSnapshot {
    if (seq >= this.cachedSeq) {
      this.cachedSeq = seq;
      this.cached = { at: Date.now(), snapshot };
    }
    return snapshot;
  }

  private async collectFreshSnapshot(seq: number): Promise<DeviceSystemSnapshot> {
    if (process.platform === 'win32' && this.desktopBridge) {
      const nativeSnap = await this.desktopBridge.systemStatus().catch(() => null);
      if (nativeSnap && nativeSnap.ok) {
        const merged: DeviceSystemSnapshot = {
          ...nativeSnap,
          version: {
            component: 'osmat-desktop',
            currentVersion: this.serverVersion || nativeSnap.version.currentVersion,
            latestVersion: null,
            upToDate: null,
          },
          cached: false,
          staleAfterMs: nativeSnap.staleAfterMs ?? DEFAULT_TELEMETRY_STALE_AFTER_MS,
        };
        return this.recordSnapshot(seq, merged);
      }
    }

    const readCpus = this.probes?.cpus ?? cpus;
    let cpuList: ReturnType<typeof cpus> = [];
    try {
      const raw = readCpus();
      if (Array.isArray(raw)) cpuList = raw;
    } catch {
      cpuList = [];
    }
    const cpuUsagePct = cpuList.length > 0 ? await sampleNodeCpuUsagePct(140, readCpus) : null;
    const memory = sampleNodeMemory(this.probes?.totalmem ?? totalmem, this.probes?.freemem ?? freemem);
    const disk = sampleNodeDisk(this.probes?.statfsSync ?? statfsSync);
    const power = sampleLinuxPower(this.probes?.powerSupplyDir);
    const openuu = probeOpenUuConfigMetadata(this.openUuConfigPaths);

    const snapshot: DeviceSystemSnapshot = {
      ok: true,
      source: 'osmat-node',
      hostname: hostname(),
      osName: friendlyOsName(),
      osVersion: release(),
      arch: arch(),
      activityState: 'unknown',
      idleSeconds: null,
      power,
      cpu: {
        model: cpuList[0]?.model?.trim() || `${friendlyOsName()} Processor`,
        logicalCores: cpuList.length > 0 ? cpuList.length : null,
        usagePct: cpuUsagePct,
      },
      memory,
      disk,
      version: {
        component: 'osmat-server',
        currentVersion: this.serverVersion,
        latestVersion: null,
        upToDate: null,
      },
      remoteDesktop: {
        openuu,
      },
      sampledAt: new Date().toISOString(),
      cached: false,
      staleAfterMs: DEFAULT_TELEMETRY_STALE_AFTER_MS,
    };
    return this.recordSnapshot(seq, snapshot);
  }
}

/**
 * Osmat Windows Native Desktop Driver Bridge (`DesktopNativeBridge`).
 * Executes real `osmat-win-driver.exe` strictly with `windowsHide: true`, 4 MiB buffer cap,
 * and 10s timeout. ZERO simulated windows, ZERO simulated BMPs, ZERO fake FloorJob reports:
 * if the native driver binary is missing, returns honest `DRIVER_BINARY_NOT_FOUND`.
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopActError } from '@osmat/harness';
import type {
  DesktopActAction,
  DesktopHostDoctorReport,
  DesktopPrintWindowResult,
  DesktopUiaInspectionResult,
  DesktopUiaNodeSummary,
  DeviceSystemSnapshot,
  FloorJobVerificationResult,
  LiveDesktopWindowInfo,
  WindowsIntegrityLabel,
} from '@osmat/protocol';
import { normalizeHttpUrl } from './desktop-system-telemetry.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_DRIVER_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_RECORDED_INVOCATIONS = 32;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, '../../..');

export const DRIVER_NOT_FOUND_CODE = 'DRIVER_BINARY_NOT_FOUND';
export const ACTION_RECEIPT_INDETERMINATE_CODE = 'ACTION_RECEIPT_INDETERMINATE';
const DRIVER_NOT_FOUND_MSG =
  'DRIVER_BINARY_NOT_FOUND: Native osmat-win-driver.exe is not built or unavailable on this host. Build apps/desktop-win/crates/win-driver with `cargo build --release -p osmat-win-driver`.';

const asNum = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export interface DriverExecInvocation {
  command: string;
  args: string[];
  driverBinPath: string;
  subcommand: string;
  windowsHide: true;
  timeoutMs: number;
  maxBufferBytes: number;
}

export type DesktopDriverRunner = (
  invocation: DriverExecInvocation,
) => Promise<{ stdout: string; stderr: string; exitCode: number; timedOut?: boolean }>;

export interface DesktopNativeBridgeOptions {
  driverBinPath?: string;
  repoRoot?: string;
  timeoutMs?: number;
  runnerOverride?: DesktopDriverRunner;
}

function tryParseDriverJson(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const parseCandidate = (raw: string): Record<string, unknown> | null => {
    const val: unknown = JSON.parse(raw);
    if (val && typeof val === 'object' && !Array.isArray(val)) return val as Record<string, unknown>;
    return Array.isArray(val) ? { ok: true, windows: val } : null;
  };
  try {
    return parseCandidate(trimmed);
  } catch {
    for (const line of trimmed.split(/\r?\n/).reverse()) {
      const c = line.trim();
      if (!c.startsWith('{') && !c.startsWith('[')) continue;
      try {
        const hit = parseCandidate(c);
        if (hit) return hit;
      } catch {
        /* scan earlier lines */
      }
    }
    return null;
  }
}

export interface WinDriverCandidateOptions {
  explicitBin?: string;
  envBin?: string;
  moduleDir?: string;
  repoRoot?: string;
  execPath?: string;
}

const isHubDir = (dir: string): boolean => basename(dir).toLowerCase() === 'hub';

export function buildWinDriverCandidatePaths(options: WinDriverCandidateOptions = {}): string[] {
  const out: string[] = [];
  const pushUnique = (candidate: string): void => {
    if (!out.includes(candidate)) out.push(candidate);
  };
  const explicitBin = options.explicitBin?.trim();
  if (explicitBin) pushUnique(resolve(explicitBin));
  const envBin = options.envBin?.trim();
  if (envBin) pushUnique(resolve(envBin));

  const moduleDir = resolve(options.moduleDir?.trim() || MODULE_DIR);
  const repoRoot = resolve(options.repoRoot?.trim() || DEFAULT_REPO_ROOT);
  const execDir = dirname(resolve(options.execPath?.trim() || process.execPath));

  if (isHubDir(moduleDir)) {
    pushUnique(resolve(moduleDir, '..', 'osmat-win-driver.exe'));
    pushUnique(resolve(moduleDir, 'osmat-win-driver.exe'));
  } else {
    pushUnique(resolve(moduleDir, 'osmat-win-driver.exe'));
    pushUnique(resolve(moduleDir, 'hub/osmat-win-driver.exe'));
    pushUnique(resolve(moduleDir, '..', 'osmat-win-driver.exe'));
    pushUnique(resolve(moduleDir, '..', 'hub/osmat-win-driver.exe'));
  }
  pushUnique(resolve(moduleDir, '..', '..', 'osmat-win-driver.exe'));

  pushUnique(resolve(repoRoot, 'apps/desktop-win/target/release/osmat-win-driver.exe'));
  pushUnique(resolve(repoRoot, 'apps/desktop-win/target/debug/osmat-win-driver.exe'));

  if (isHubDir(execDir)) {
    pushUnique(resolve(execDir, '..', 'osmat-win-driver.exe'));
    pushUnique(resolve(execDir, 'osmat-win-driver.exe'));
  } else {
    pushUnique(resolve(execDir, 'osmat-win-driver.exe'));
    pushUnique(resolve(execDir, 'hub/osmat-win-driver.exe'));
  }
  pushUnique(resolve(execDir, 'resources/osmat-win-driver.exe'));
  pushUnique(resolve(execDir, 'bin/osmat-win-driver.exe'));
  return out;
}

export class DesktopNativeBridge {
  private readonly explicitBin?: string;
  private readonly repoRoot: string;
  private readonly timeoutMs: number;
  private readonly runnerOverride?: DesktopDriverRunner;
  private readonly recentInvocations: DriverExecInvocation[] = [];
  private epochCounter = 1;

  constructor(options: DesktopNativeBridgeOptions = {}) {
    this.explicitBin = options.driverBinPath?.trim() ? resolve(options.driverBinPath.trim()) : undefined;
    this.repoRoot = options.repoRoot?.trim() ? resolve(options.repoRoot.trim()) : DEFAULT_REPO_ROOT;
    this.timeoutMs = Math.max(250, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 30_000));
    this.runnerOverride = options.runnerOverride;
  }

  getCandidatePaths(): string[] {
    return buildWinDriverCandidatePaths({
      explicitBin: this.explicitBin,
      envBin: process.env.OSMAT_WIN_DRIVER_BIN,
      moduleDir: MODULE_DIR,
      repoRoot: this.repoRoot,
      execPath: process.execPath,
    });
  }

  private cachedDriverPath: { at: number; envVal: string; value: string | null } | null = null;

  resolveDriverBinaryPath(): string | null {
    if (this.explicitBin) return existsSync(this.explicitBin) ? this.explicitBin : null;
    const envBin = process.env.OSMAT_WIN_DRIVER_BIN?.trim() ?? '';
    const now = Date.now();
    if (this.cachedDriverPath && this.cachedDriverPath.envVal === envBin && now - this.cachedDriverPath.at < 30_000) {
      return this.cachedDriverPath.value;
    }
    let resolved: string | null = null;
    if (envBin) {
      const resolvedEnv = resolve(envBin);
      resolved = existsSync(resolvedEnv) ? resolvedEnv : null;
    } else if (process.platform === 'win32') {
      resolved = this.getCandidatePaths().find((candidate) => existsSync(candidate)) ?? null;
    }
    this.cachedDriverPath = { at: now, envVal: envBin, value: resolved };
    return resolved;
  }

  getRecentInvocations(): DriverExecInvocation[] {
    return [...this.recentInvocations];
  }

  private async runDriverSubcommand(
    binPath: string,
    subcommand: string,
    subArgs: string[] = [],
  ): Promise<{ json: Record<string, unknown> | null; errorMessage?: string; timedOut?: boolean }> {
    const ext = extname(binPath).toLowerCase();
    let command = binPath;
    let args = [subcommand, ...subArgs];
    let verbatim = false;

    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      command = process.execPath;
      args = [binPath, subcommand, ...subArgs];
    } else if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
      command = process.env.ComSpec || 'cmd.exe';
      const quoted = [binPath, subcommand, ...subArgs].map((a) => `"${a.replaceAll('"', '""')}"`).join(' ');
      args = ['/d', '/s', '/c', `"${quoted}"`];
      verbatim = true;
    }

    const invocation: DriverExecInvocation = {
      command,
      args,
      driverBinPath: binPath,
      subcommand,
      windowsHide: true,
      timeoutMs: this.timeoutMs,
      maxBufferBytes: MAX_DRIVER_BUFFER_BYTES,
    };
    this.recentInvocations.push(invocation);
    if (this.recentInvocations.length > MAX_RECORDED_INVOCATIONS) this.recentInvocations.shift();

    if (this.runnerOverride) {
      const res = await this.runnerOverride(invocation);
      return {
        json: tryParseDriverJson(res.stdout),
        errorMessage: res.exitCode === 0 ? undefined : (res.stderr.trim() || `Driver exited with ${res.exitCode}`),
        ...(res.timedOut ? { timedOut: true } : {}),
      };
    }

    return new Promise((resolveRun) => {
      execFile(
        command,
        args,
        {
          windowsHide: true,
          windowsVerbatimArguments: verbatim,
          timeout: this.timeoutMs,
          maxBuffer: MAX_DRIVER_BUFFER_BYTES,
        },
        (err, stdout, stderr) => {
          const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          const timedOut = Boolean(err && (err.killed === true || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT'));
          resolveRun({
            json: tryParseDriverJson(outStr),
            errorMessage: err ? (errStr.trim() || err.message) : undefined,
            ...(timedOut ? { timedOut: true } : {}),
          });
        },
      );
    });
  }

  async desktopSession() {
    this.cachedDriverPath = null;
    const bin = this.resolveDriverBinaryPath();
    if (!bin) return { ok: false, state: 'missing', error: '未找到 Osmat Windows 驱动，请修复安装后重试。' };
    const { json } = await this.runDriverSubcommand(bin, 'desktop-session');
    if (json?.ok === true && json.state === 'ready') return { ok: true, state: 'ready' };
    if (json?.state === 'locked' || json?.state === 'disconnected' || json?.state === 'unknown') {
      return { ok: false, state: json.state, error: optStr(json.error) ?? '请重新检测 Windows 桌面。' };
    }
    return { ok: false, state: 'unavailable', error: '桌面驱动无响应或版本过旧，请检查驱动后重试。' };
  }

  async doctor(): Promise<DesktopHostDoctorReport> {
    const bin = this.resolveDriverBinaryPath();
    if (bin) {
      const { json, errorMessage, timedOut } = await this.runDriverSubcommand(bin, 'doctor');
      if (!errorMessage && !timedOut && json?.ok === true && json.driverAvailable === true) {
        return {
          ok: true,
          platform: optStr(json.platform) ?? process.platform,
          driverAvailable: true,
          dpiAwareness: (json.dpiAwareness as DesktopHostDoctorReport['dpiAwareness']) ?? 'Unavailable',
          pid: asNum(json.pid, process.pid),
          integrityLevel: (json.integrityLevel as WindowsIntegrityLabel) ?? 'Unknown',
          integrityRid: asNum(json.integrityRid, 0),
          selfSetPids: Array.isArray(json.selfSetPids) ? (json.selfSetPids as number[]) : [process.pid],
          floorJobKernelVerified: json.floorJobKernelVerified === true,
          antiFlashCloakSupported: json.antiFlashCloakSupported === true,
          snapLayoutsSupported: json.snapLayoutsSupported === true,
          webviewLoaded: typeof json.webviewLoaded === 'boolean' ? json.webviewLoaded : undefined,
          workingSetMb: optNum(json.workingSetMb),
          privateBytesMb: optNum(json.privateBytesMb),
        };
      }
      const rawJsonError = optStr(json?.error);
      const failError =
        (rawJsonError && rawJsonError.trim().length > 0 ? rawJsonError : undefined) ??
        errorMessage ??
        (json ? 'Native osmat-win-driver doctor failed.' : 'Native osmat-win-driver returned malformed JSON.');
      return {
        ok: false,
        platform: process.platform,
        driverAvailable: false,
        dpiAwareness: 'Unavailable',
        pid: process.pid,
        integrityLevel: 'Unknown',
        integrityRid: 0,
        selfSetPids: process.ppid > 0 ? [process.pid, process.ppid] : [process.pid],
        floorJobKernelVerified: false,
        antiFlashCloakSupported: false,
        snapLayoutsSupported: false,
        error: failError,
      };
    }
    const mem = process.memoryUsage();
    return {
      ok: false,
      platform: process.platform,
      driverAvailable: false,
      dpiAwareness: 'Unavailable',
      pid: process.pid,
      integrityLevel: 'Unknown',
      integrityRid: 0,
      selfSetPids: process.ppid > 0 ? [process.pid, process.ppid] : [process.pid],
      floorJobKernelVerified: false,
      antiFlashCloakSupported: process.platform === 'win32',
      snapLayoutsSupported: process.platform === 'win32',
      webviewLoaded: false,
      workingSetMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      privateBytesMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
      error: DRIVER_NOT_FOUND_MSG,
    };
  }

  async listWindows(): Promise<{ ok: boolean; driverAvailable: boolean; windows: LiveDesktopWindowInfo[]; error?: string }> {
    const bin = this.resolveDriverBinaryPath();
    if (!bin) {
      return { ok: false, driverAvailable: false, windows: [], error: DRIVER_NOT_FOUND_MSG };
    }
    const { json, errorMessage } = await this.runDriverSubcommand(bin, 'list-windows');
    if (json) {
      const windows = Array.isArray(json.windows) ? (json.windows as LiveDesktopWindowInfo[]) : [];
      const ok = Boolean(json.ok ?? Array.isArray(json.windows));
      const rawError = optStr(json.error);
      const error = rawError && rawError.trim().length > 0
        ? rawError
        : (ok ? undefined : errorMessage ?? 'Native list-windows failed.');
      return {
        ok,
        driverAvailable: true,
        windows,
        ...(error ? { error } : {}),
      };
    }
    return {
      ok: false,
      driverAvailable: false,
      windows: [],
      error: errorMessage ?? 'Native list-windows failed.',
    };
  }

  async inspectUia(hwnd: number, maxNodes = 48): Promise<DesktopUiaInspectionResult> {
    const safeMax = Math.max(1, Math.min(256, Math.floor(maxNodes || 48)));
    const bin = this.resolveDriverBinaryPath();
    if (!bin) {
      return {
        ok: false,
        hwnd,
        epoch: this.epochCounter++,
        foregroundUnchanged: true,
        nodeCount: 0,
        nodes: [],
        error: DRIVER_NOT_FOUND_MSG,
      };
    }
    const { json, errorMessage } = await this.runDriverSubcommand(bin, 'inspect-uia', [
      '--hwnd',
      String(hwnd),
      '--max-nodes',
      String(safeMax),
    ]);
    if (json) {
      const nodes = Array.isArray(json.nodes) ? (json.nodes as DesktopUiaNodeSummary[]) : [];
      return {
        ok: Boolean(json.ok),
        hwnd: asNum(json.hwnd, hwnd),
        epoch: asNum(json.epoch, this.epochCounter++),
        foregroundUnchanged: Boolean(json.foregroundUnchanged ?? true),
        nodeCount: asNum(json.nodeCount, nodes.length),
        nodes,
        error: optStr(json.error),
      };
    }
    return {
      ok: false,
      hwnd,
      epoch: this.epochCounter++,
      foregroundUnchanged: true,
      nodeCount: 0,
      nodes: [],
      error: errorMessage ?? 'Native UIA inspection failed.',
    };
  }

  async captureWindow(hwnd: number, outputPath: string): Promise<DesktopPrintWindowResult> {
    const bin = this.resolveDriverBinaryPath();
    if (!bin) {
      return {
        ok: false,
        hwnd,
        width: 0,
        height: 0,
        bytesWritten: 0,
        outputPath,
        foregroundUnchanged: true,
        error: DRIVER_NOT_FOUND_MSG,
      };
    }
    const { json, errorMessage } = await this.runDriverSubcommand(bin, 'capture-window', [
      '--hwnd',
      String(hwnd),
      '--out',
      outputPath,
    ]);
    if (json) {
      return {
        ok: Boolean(json.ok),
        hwnd: asNum(json.hwnd, hwnd),
        width: asNum(json.width, 0),
        height: asNum(json.height, 0),
        bytesWritten: asNum(json.bytesWritten, 0),
        outputPath: optStr(json.outputPath) ?? outputPath,
        foregroundUnchanged: Boolean(json.foregroundUnchanged ?? true),
        error: optStr(json.error),
      };
    }
    return {
      ok: false,
      hwnd,
      width: 0,
      height: 0,
      bytesWritten: 0,
      outputPath,
      foregroundUnchanged: true,
      error: errorMessage ?? 'Native PrintWindow capture failed.',
    };
  }

  async verifyFloorJob(): Promise<FloorJobVerificationResult> {
    const startedAt = performance.now();
    const bin = this.resolveDriverBinaryPath();
    if (!bin) {
      return {
        ok: false,
        jobKillOnCloseArmed: false,
        breakawayAllowed: false,
        windowsHideApplied: true,
        spawnedChildPid: 0,
        survivingProcessesAfterClose: 0,
        durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
        detail: DRIVER_NOT_FOUND_MSG,
      };
    }
    const { json, errorMessage, timedOut } = await this.runDriverSubcommand(bin, 'verify-floor-job');
    if (json) {
      const ok = !errorMessage && !timedOut && json.ok === true && json.jobKillOnCloseArmed === true &&
        json.breakawayAllowed === false && json.survivingProcessesAfterClose === 0;
      const rawDetail = optStr(json.detail);
      const rawError = optStr(json.error);
      const detail =
        rawDetail && rawDetail.trim().length > 0
          ? rawDetail
          : !ok
            ? (rawError && rawError.trim().length > 0 ? rawError : undefined) ??
              errorMessage ??
              'Native FloorJob verification failed.'
            : 'Native FloorJob verification completed.';
      return {
        ok,
        jobKillOnCloseArmed: json.jobKillOnCloseArmed === true,
        breakawayAllowed: false,
        windowsHideApplied: json.windowsHideApplied === true,
        spawnedChildPid: asNum(json.spawnedChildPid, 0),
        spawnedGrandchildPid: optNum(json.spawnedGrandchildPid),
        survivingProcessesAfterClose: asNum(json.survivingProcessesAfterClose, 0),
        durationMs: asNum(json.durationMs, Math.round(performance.now() - startedAt)),
        detail,
      };
    }
    return {
      ok: false,
      jobKillOnCloseArmed: false,
      breakawayAllowed: false,
      windowsHideApplied: true,
      spawnedChildPid: 0,
      survivingProcessesAfterClose: 0,
      durationMs: Math.round(performance.now() - startedAt),
      detail: errorMessage ?? 'Native FloorJob verification failed.',
    };
  }

  async systemStatus(): Promise<DeviceSystemSnapshot | null> {
    const bin = this.resolveDriverBinaryPath();
    if (!bin) return null;
    const { json } = await this.runDriverSubcommand(bin, 'system-status');
    if (!json || json.ok !== true) return null;
    const cpu = (json.cpu ?? {}) as Record<string, unknown>;
    const mem = (json.memory ?? {}) as Record<string, unknown>;
    const disk = (json.disk ?? {}) as Record<string, unknown>;
    const power = (json.power ?? {}) as Record<string, unknown>;
    const version = (json.version ?? {}) as Record<string, unknown>;
    const rd = (json.remoteDesktop ?? {}) as Record<string, unknown>;
    const openuu = (rd.openuu ?? {}) as Record<string, unknown>;
    const optPct = (v: unknown): number | null => {
      const n = optNum(v);
      return n !== undefined && n >= 0 && n <= 100 ? n : null;
    };
    const optNonNeg = (v: unknown): number | null => {
      const n = optNum(v);
      return n === undefined || n < 0 ? null : n;
    };
    const optPosInt = (v: unknown): number | null => {
      const n = optNum(v);
      return n === undefined || n < 1 ? null : Math.round(n);
    };
    const optBatteryPct = (v: unknown): number | null => {
      const n = optNum(v);
      return n !== undefined && n >= 0 && n <= 100 ? n : null;
    };
    const memTotal = optNonNeg(mem.totalBytes);
    const hasMemTotal = memTotal !== null && memTotal > 0;
    const diskTotal = optNonNeg(disk.totalBytes);
    const hasDiskTotal = diskTotal !== null && diskTotal > 0;
    const rawSampledAt = optStr(json.sampledAt)?.trim();
    const sampledAt =
      rawSampledAt && Number.isFinite(Date.parse(rawSampledAt)) ? rawSampledAt : new Date().toISOString();
    const staleAfterMs = optNonNeg(json.staleAfterMs);
    return {
      ok: true,
      source: 'osmat-win-driver',
      hostname: optStr(json.hostname) ?? 'Windows-PC',
      osName: optStr(json.osName) ?? 'Windows',
      osVersion: optStr(json.osVersion) ?? '',
      arch: optStr(json.arch) ?? process.arch,
      activityState:
        json.activityState === 'active' || json.activityState === 'idle' ? json.activityState : 'unknown',
      idleSeconds: optNonNeg(json.idleSeconds),
      power: {
        source: power.source === 'ac' || power.source === 'battery' ? power.source : 'unknown',
        batteryPct: optBatteryPct(power.batteryPct),
        charging: typeof power.charging === 'boolean' ? power.charging : null,
      },
      cpu: {
        model: optStr(cpu.model) ?? 'Windows Processor',
        logicalCores: optPosInt(cpu.logicalCores),
        usagePct: optPct(cpu.usagePct),
      },
      memory: {
        totalBytes: hasMemTotal ? memTotal : null,
        availableBytes: hasMemTotal ? optNonNeg(mem.availableBytes) : null,
        usedBytes: hasMemTotal ? optNonNeg(mem.usedBytes) : null,
        usedPct: hasMemTotal ? optPct(mem.usedPct) : null,
      },
      disk: {
        mount: optStr(disk.mount) ?? 'C:\\',
        totalBytes: hasDiskTotal ? diskTotal : null,
        freeBytes: hasDiskTotal ? optNonNeg(disk.freeBytes) : null,
        usedBytes: hasDiskTotal ? optNonNeg(disk.usedBytes) : null,
        usedPct: hasDiskTotal ? optPct(disk.usedPct) : null,
      },
      version: {
        component: 'osmat-desktop',
        currentVersion: optStr(version.currentVersion) ?? '',
      },
      remoteDesktop: {
        openuu: {
          installed: Boolean(openuu.installed),
          running: typeof openuu.running === 'boolean' ? openuu.running : null,
          serviceInstalled: Boolean(openuu.serviceInstalled),
          deviceCode: optStr(openuu.deviceCode) ?? null,
          coordUrl: normalizeHttpUrl(openuu.coordUrl),
          relayUrl: normalizeHttpUrl(openuu.relayUrl),
          binaryPath: null,
        },
        sunshineDetected: Boolean(rd.sunshineDetected),
        rdpEnabled: Boolean(rd.rdpEnabled),
      },
      sampledAt,
      ...(typeof json.cached === 'boolean' ? { cached: json.cached } : {}),
      ...(staleAfterMs !== null && staleAfterMs > 0 ? { staleAfterMs } : {}),
    };
  }

  async actuateWindow(params: {
    action: DesktopActAction;
    hwnd: number;
    refId?: string;
    automationId?: string;
    name?: string;
    value?: string;
    x?: number;
    y?: number;
    toX?: number;
    toY?: number;
    deltaY?: number;
    deltaX?: number;
    button?: 'left' | 'right' | 'double';
    keys?: string;
    mode?: 'text' | 'hotkey';
  }): Promise<Record<string, unknown>> {
    const error = desktopActError(params);
    if (error) return { ok: false, action: params.action, hwnd: params.hwnd, error };
    const bin = this.resolveDriverBinaryPath();
    if (!bin) {
      return { ok: false, action: params.action, hwnd: params.hwnd, driverAvailable: false, code: DRIVER_NOT_FOUND_CODE, error: DRIVER_NOT_FOUND_MSG };
    }
    let subcmd: string;
    const args: string[] = ['--hwnd', String(params.hwnd)];
    if (params.action === 'focus_window') {
      subcmd = 'focus-window';
    } else if (params.action === 'invoke_uia' || params.action === 'set_value_uia') {
      subcmd = params.action === 'invoke_uia' ? 'invoke-uia' : 'set-value-uia';
      if (params.refId) args.push('--ref', params.refId);
      if (params.automationId) args.push('--automation-id', params.automationId);
      if (params.name) args.push('--name', params.name);
      if (params.action === 'set_value_uia') args.push('--value', params.value!);
    } else if (params.action === 'click_point') {
      subcmd = 'click-point';
      if (typeof params.x !== 'number' || typeof params.y !== 'number') {
        return { ok: false, action: params.action, hwnd: params.hwnd, error: 'click_point requires integer x and y coordinates.' };
      }
      args.push('--x', String(Math.round(params.x)), '--y', String(Math.round(params.y)), '--button', params.button ?? 'left');
    } else if (params.action === 'scroll_point') {
      subcmd = 'scroll-point';
      if (typeof params.x !== 'number' || typeof params.y !== 'number') {
        return { ok: false, action: params.action, hwnd: params.hwnd, error: 'scroll_point requires integer x and y coordinates.' };
      }
      args.push(
        '--x', String(Math.round(params.x)),
        '--y', String(Math.round(params.y)),
        '--delta-y', String(Math.round(params.deltaY ?? 0)),
        '--delta-x', String(Math.round(params.deltaX ?? 0)),
      );
    } else if (params.action === 'drag_point') {
      subcmd = 'drag-point';
      if (typeof params.x !== 'number' || typeof params.y !== 'number' || typeof params.toX !== 'number' || typeof params.toY !== 'number') {
        return { ok: false, action: params.action, hwnd: params.hwnd, error: 'drag_point requires integer x, y, toX, and toY coordinates.' };
      }
      args.push(
        '--x', String(Math.round(params.x)),
        '--y', String(Math.round(params.y)),
        '--to-x', String(Math.round(params.toX)),
        '--to-y', String(Math.round(params.toY)),
      );
    } else if (params.action === 'send_keys') {
      subcmd = 'send-keys';
      args.push('--keys', params.keys!, '--mode', params.mode ?? 'text');
    } else {
      return { ok: false, error: 'Unsupported desktop action.' };
    }
    const { json, errorMessage, timedOut } = await this.runDriverSubcommand(bin, subcmd, args);
    if (json) return { ...json, driverAvailable: true };
    if (timedOut) {
      return {
        ok: false,
        action: params.action,
        hwnd: params.hwnd,
        driverAvailable: true,
        code: ACTION_RECEIPT_INDETERMINATE_CODE,
        actionDispatched: true,
        doNotReplay: true,
        nextStep: 'desktop_inspect',
        error: `${ACTION_RECEIPT_INDETERMINATE_CODE}: osmat-win-driver ${subcmd} timed out after ${this.timeoutMs}ms; inspect the target window with desktop_inspect before retrying.`,
      };
    }
    return { ok: false, action: params.action, hwnd: params.hwnd, driverAvailable: true, error: errorMessage ?? `osmat-win-driver ${subcmd} failed.` };
  }
}

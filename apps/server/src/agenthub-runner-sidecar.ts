/**
 * Real Desktop `agenthub-runner` Sidecar Lifecycle Manager (`agenthub-runner-sidecar.ts`).
 * - Discovers the official Rust `agenthub-runner` binary (`xiaoran7/agenthub`, MIT) without re-implementing it.
 * - Detects any already-running external `agenthub-runner` on `127.0.0.1:<port>/api/status` and adopts it
 *   read-only (`external_running`) so Osmat NEVER spawns a competing duplicate or kills user-started runners.
 * - Launches & cleanly shuts down an Osmat-managed `agenthub-runner web --port <port> --open-browser false`
 *   child process when no external runner is active.
 * Author: Tanner
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isFileStrictlyNewer,
  liveCodexEndpoint,
  migrateLegacyRunnerConfig,
  readRunnerGatewayHint,
  resolveDefaultOsmatHomeDir,
  syncRunnerGatewayHint,
  type LegacyRunnerMigrationResult,
} from './osmat-home.js';
import { killProcessTreeSafe } from './process-tree.js';
import { controlMcpEntry } from './control-entry.js';

export type DesktopRunnerState = 'external_running' | 'managed_running' | 'stopped' | 'binary_missing';

interface RunnerActionResult {
  ok: boolean;
  statusCode: number;
  status: DesktopRunnerStatus;
  error?: string;
  message?: string;
}

interface RunnerBindOutcome {
  ok: boolean;
  alreadyBound?: boolean;
  deviceId?: string | null;
  boundGateway?: string | null;
  status: DesktopRunnerStatus;
  error?: string;
  message?: string;
}

export interface DesktopRunnerStatus {
  state: DesktopRunnerState;
  running: boolean;
  managedByOsmat: boolean;
  supervisedBy: 'tauri-host' | 'osmat-server';
  binaryFound: boolean;
  binaryName: string | null;
  binaryPath: string | null;
  port: number;
  consoleUrl: string;
  deviceId: string | null;
  deviceName: string | null;
  boundGateway: string | null;
  remoteConnected?: boolean | null;
  remoteTransport?: string | null;
  remoteEndpoint?: string | null;
  hostGeneration?: string | null;
  configDir: string;
  configSource: 'osmat-home' | 'agenthub-legacy' | 'none';
  unifiedHomeActive: boolean;
  legacyMigrationAvailable: boolean;
  pid: number | null;
  lastError: string | null;
}

export interface AgentHubRunnerSidecarOptions {
  runnerBinPath?: string;
  port?: number;
  defaultWorkspaceRoot: string;
  osmatRunnerDir?: string;
  agentHubHomeDir?: string;
  startupTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface PublicRunnerMeta {
  deviceId: string | null;
  deviceName: string | null;
  boundGateway: string | null;
  configDir: string;
  configSource: 'osmat-home' | 'agenthub-legacy' | 'none';
  unifiedHomeActive: boolean;
  legacyMigrationAvailable: boolean;
}

interface LocalStatusProbe {
  reachable: boolean;
  remoteConnected: boolean | null;
  remoteTransport: string | null;
  remoteEndpoint: string | null;
  hostGeneration: string | null;
}

function safeReadJson(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function locateOnPath(binName: string): string | null {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    const clean = dir.replace(/^"|"$/g, '').trim();
    if (!clean) continue;
    const candidate = join(clean, binName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export class AgentHubRunnerSidecarManager {
  private readonly explicitBinPath?: string;
  private readonly port: number;
  private readonly defaultWorkspaceRoot: string;
  private readonly osmatRunnerDir: string;
  private readonly agentHubHomeDir: string;
  private readonly startupTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private managedChild: ChildProcess | null = null;
  private lastError: string | null = null;
  private cachedBinPath: { at: number; value: string | null } | null = null;
  private cachedStatus: { at: number; value: DesktopRunnerStatus } | null = null;
  private statusInFlight: Promise<DesktopRunnerStatus> | null = null;
  private startInFlight: Promise<RunnerActionResult> | null = null;
  private bindInFlight: Promise<RunnerBindOutcome> | null = null;

  constructor(options: AgentHubRunnerSidecarOptions) {
    this.explicitBinPath = options.runnerBinPath?.trim() || undefined;
    const envPort = Number(process.env.OSMAT_RUNNER_PORT ?? process.env.OSMAT_AGENTHUB_RUNNER_PORT);
    this.port = options.port ?? (Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535 ? envPort : 4200);
    this.defaultWorkspaceRoot = options.defaultWorkspaceRoot;
    const envRunnerDir = process.env.OSMAT_RUNNER_DIR?.trim();
    this.osmatRunnerDir = options.osmatRunnerDir?.trim()
      ? resolve(options.osmatRunnerDir.trim())
      : envRunnerDir
        ? resolve(envRunnerDir)
        : join(resolveDefaultOsmatHomeDir(), 'runner');
    this.agentHubHomeDir = options.agentHubHomeDir?.trim() || join(homedir(), '.agenthub');
    this.startupTimeoutMs = Math.max(150, options.startupTimeoutMs ?? 6_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public resolveBinaryPath(): string | null {
    const now = Date.now();
    if (this.cachedBinPath && now - this.cachedBinPath.at < 30_000) {
      return this.cachedBinPath.value;
    }
    const osmatExe = process.platform === 'win32' ? 'osmat-runner.exe' : 'osmat-runner';
    const legacyExe = process.platform === 'win32' ? 'agenthub-runner.exe' : 'agenthub-runner';
    const tripleSuffix = process.platform === 'win32'
      ? `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc.exe`
      : process.platform === 'darwin'
        ? `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`
        : `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-gnu`;
    const osmatTriple = `osmat-runner-${tripleSuffix}`;
    const legacyTriple = `agenthub-runner-${tripleSuffix}`;
    const candidates: string[] = [];
    if (this.explicitBinPath) candidates.push(resolve(this.explicitBinPath));
    if (process.env.OSMAT_RUNNER_BIN?.trim()) candidates.push(resolve(process.env.OSMAT_RUNNER_BIN.trim()));
    if (process.env.OSMAT_AGENTHUB_RUNNER_BIN?.trim()) {
      candidates.push(resolve(process.env.OSMAT_AGENTHUB_RUNNER_BIN.trim()));
    }
    const execDir = dirname(process.execPath);
    const modDir = dirname(fileURLToPath(import.meta.url));
    candidates.push(
      join(modDir, '..', 'runner', osmatExe),
      join(execDir, 'runner', osmatExe),
      join(execDir, 'resources', 'runner', osmatExe),
      join(execDir, osmatExe),
      join(execDir, osmatTriple),
      join(execDir, 'binaries', osmatExe),
      join(execDir, 'binaries', osmatTriple),
      join(this.osmatRunnerDir, osmatExe),
      join(execDir, legacyExe),
      join(execDir, legacyTriple),
      join(execDir, 'binaries', legacyExe),
      join(execDir, 'binaries', legacyTriple),
      join(this.agentHubHomeDir, legacyExe),
    );
    let resolved: string | null = null;
    for (const c of candidates) {
      if (existsSync(c)) { resolved = c; break; }
    }
    if (!resolved) resolved = locateOnPath(osmatExe) ?? locateOnPath(legacyExe);
    this.cachedBinPath = { at: now, value: resolved };
    return resolved;
  }

  private readFreshestRunnerJson(file: string): Record<string, unknown> | null {
    const osmatPath = join(this.osmatRunnerDir, file);
    const legacyPath = join(this.agentHubHomeDir, file);
    const osmatExists = existsSync(osmatPath);
    const legacyExists = existsSync(legacyPath);
    if (osmatExists && legacyExists && isFileStrictlyNewer(legacyPath, osmatPath)) {
      return safeReadJson(legacyPath) ?? safeReadJson(osmatPath);
    }
    if (osmatExists) return safeReadJson(osmatPath) ?? safeReadJson(legacyPath);
    if (legacyExists) return safeReadJson(legacyPath);
    return null;
  }

  private readCandidateRunnerTexts(file: string): string[] {
    const osmatPath = join(this.osmatRunnerDir, file);
    const legacyPath = join(this.agentHubHomeDir, file);
    const order =
      existsSync(osmatPath) && existsSync(legacyPath) && isFileStrictlyNewer(legacyPath, osmatPath)
        ? [legacyPath, osmatPath]
        : [osmatPath, legacyPath];
    const out: string[] = [];
    for (const p of order) {
      if (!existsSync(p)) continue;
      try {
        const text = readFileSync(p, 'utf8').trim();
        if (text && !out.includes(text)) out.push(text);
      } catch {
        /* ignore unreadable token file */
      }
    }
    return out;
  }

  private readFreshestRunnerText(file: string): string | null {
    return this.readCandidateRunnerTexts(file)[0] ?? null;
  }

  private extractBoundGatewayFromBinding(binding: Record<string, unknown> | null): string | null {
    if (!binding) return null;
    for (const key of ['gateway', 'server', 'gateway_url', 'gatewayUrl']) {
      const val = binding[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
    return null;
  }

  /** Reads strictly non-secret public fields comparing `~/.Osmat/runner/` and `~/.agenthub/` by mtime. */
  private readPublicMetadata(): PublicRunnerMeta {
    const tracked = ['identity.json', 'device.json', 'binding.json'];
    const osmatHasAny = tracked.some((f) => existsSync(join(this.osmatRunnerDir, f)));
    const legacyHasAny = tracked.some((f) => existsSync(join(this.agentHubHomeDir, f)));
    const legacyMigrationAvailable = tracked.some((f) => {
      const legacyPath = join(this.agentHubHomeDir, f);
      const osmatPath = join(this.osmatRunnerDir, f);
      return existsSync(legacyPath) && (!existsSync(osmatPath) || isFileStrictlyNewer(legacyPath, osmatPath));
    });
    const configSource: PublicRunnerMeta['configSource'] = osmatHasAny
      ? 'osmat-home'
      : legacyHasAny
        ? 'agenthub-legacy'
        : 'none';
    const activeDir = configSource === 'agenthub-legacy' ? this.agentHubHomeDir : this.osmatRunnerDir;

    const identity = this.readFreshestRunnerJson('identity.json');
    const device = this.readFreshestRunnerJson('device.json');
    const binding = this.readFreshestRunnerJson('binding.json');

    const deviceId =
      typeof identity?.device_id === 'string' && identity.device_id.trim()
        ? identity.device_id.trim()
        : null;
    const deviceName =
      typeof device?.device_name === 'string' && device.device_name.trim()
        ? device.device_name.trim()
        : typeof device?.name === 'string' && device.name.trim()
          ? device.name.trim()
          : null;
    const boundGateway = this.extractBoundGatewayFromBinding(binding);
    const unifiedHomeActive = existsSync(join(this.osmatRunnerDir, 'identity.json'));
    return {
      deviceId,
      deviceName,
      boundGateway,
      configDir: activeDir,
      configSource,
      unifiedHomeActive,
      legacyMigrationAvailable,
    };
  }

  public getCandidateLocalWebTokens(): string[] {
    return this.readCandidateRunnerTexts('local-web.token');
  }

  public migrateLegacyConfig(): LegacyRunnerMigrationResult {
    this.cachedStatus = null;
    const osmatHomeDir = dirname(this.osmatRunnerDir);
    return migrateLegacyRunnerConfig(osmatHomeDir, this.agentHubHomeDir);
  }

  public syncGatewayHint(gatewayUrl: string, authFingerprint?: string): void {
    const clean = gatewayUrl.trim();
    if (!clean) return;
    syncRunnerGatewayHint(dirname(this.osmatRunnerDir), clean, authFingerprint);
    this.cachedStatus = null;
  }

  /** Checks strictly persisted binding.json + identity.json (by mtime; optional authFingerprint via gateway-sync.json). */
  public hasConfirmedBindingFor(gatewayUrl: string, expectedAuthFingerprint?: string) {
    const target = gatewayUrl.trim().replace(/\/+$/, '').toLowerCase();
    if (!target) return { bound: false, deviceId: null, boundGateway: null, routes: [] };
    const identity = this.readFreshestRunnerJson('identity.json');
    const binding = this.readFreshestRunnerJson('binding.json');
    const deviceId = typeof identity?.device_id === 'string' && identity.device_id.trim() ? identity.device_id.trim() : null;
    const boundGateway = this.extractBoundGatewayFromBinding(binding);
    const expectedFp = expectedAuthFingerprint?.trim() ?? '';
    const fpMatched = !expectedFp || (readRunnerGatewayHint(dirname(this.osmatRunnerDir))?.authFingerprint ?? '') === expectedFp;
    const matched = Boolean(fpMatched && deviceId && boundGateway && boundGateway.replace(/\/+$/, '').toLowerCase() === target && (!binding?.device_id || binding.device_id === deviceId));
    const routes = matched && binding?.registered === true && binding.device_id === deviceId ? [
      ...(Array.isArray(binding?.preferred_gateways) ? binding.preferred_gateways : []),
      ...(Array.isArray(binding?.fallback_gateways) ? binding.fallback_gateways : []),
    ].filter((value): value is string => typeof value === 'string') : [];
    return { bound: matched, deviceId, boundGateway, routes };
  }

  private async probeLocalStatusDetailed(timeoutMs = 4_000): Promise<LocalStatusProbe> {
    const empty: LocalStatusProbe = {
      reachable: false,
      remoteConnected: null,
      remoteTransport: null,
      remoteEndpoint: null,
      hostGeneration: null,
    };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const tokens = this.readCandidateRunnerTexts('local-web.token');
      const attempts = tokens.length > 0 ? tokens : [null];
      let res: Response | null = null;
      for (let i = 0; i < attempts.length; i += 1) {
        const tok = attempts[i];
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (tok) headers.Authorization = `Bearer ${tok}`;
        res = await this.fetchImpl(`http://127.0.0.1:${this.port}/api/status`, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: ac.signal,
        });
        if (res.ok || (res.status !== 401 && res.status !== 403)) break;
        if (i < attempts.length - 1) await res.body?.cancel().catch(() => undefined);
      }
      if (!res) return empty;
      const reachable = res.ok || res.status === 401 || res.status === 403;
      if (!reachable || !res.ok || typeof res.text !== 'function') {
        await res.body?.cancel().catch(() => undefined);
        return { ...empty, reachable };
      }
      try {
        const raw = JSON.parse(await res.text()) as Record<string, unknown>;
        const body = (raw?.result && typeof raw.result === 'object' ? raw.result : raw) as Record<string, unknown>;
        return {
          reachable: true,
          remoteConnected: typeof body.remote_connected === 'boolean' ? body.remote_connected : null,
          remoteTransport: typeof body.remote_transport === 'string' && body.remote_transport.trim() ? body.remote_transport.trim() : null,
          remoteEndpoint: typeof body.remote_endpoint === 'string' && body.remote_endpoint.trim() ? body.remote_endpoint.trim() : null,
          hostGeneration: typeof body.host_generation === 'string' && body.host_generation.trim() ? body.host_generation.trim() : null,
        };
      } catch {
        return { ...empty, reachable: true };
      }
    } catch {
      return empty;
    } finally {
      clearTimeout(timer);
    }
  }

  private async probeLocalStatus(timeoutMs = 1_500): Promise<boolean> {
    return (await this.probeLocalStatusDetailed(timeoutMs)).reachable;
  }

  private isManagedAlive(): boolean {
    return Boolean(this.managedChild && this.managedChild.exitCode === null && !this.managedChild.killed);
  }

  public async getStatus(forceRefresh = false): Promise<DesktopRunnerStatus> {
    const now = Date.now();
    if (!forceRefresh && this.cachedStatus && now - this.cachedStatus.at < 3_000) {
      return { ...this.cachedStatus.value };
    }
    if (!forceRefresh && this.statusInFlight) {
      return { ...(await this.statusInFlight) };
    }
    const run = (async (): Promise<DesktopRunnerStatus> => {
      const binaryPath = this.resolveBinaryPath();
      const meta = this.readPublicMetadata();
      const managedAlive = this.isManagedAlive();
      const liveProbe = await this.probeLocalStatusDetailed();
      const portReachable = liveProbe.reachable;

      const state: DesktopRunnerState = managedAlive
        ? 'managed_running'
        : portReachable
          ? 'external_running'
          : binaryPath
            ? 'stopped'
            : 'binary_missing';

      const result: DesktopRunnerStatus = {
        state,
        running: state === 'managed_running' || state === 'external_running',
        managedByOsmat: state === 'managed_running',
        supervisedBy: process.env.OSMAT_RUNNER_SUPERVISED_BY_HOST === '1' ? 'tauri-host' : 'osmat-server',
        binaryFound: Boolean(binaryPath),
        binaryName: binaryPath ? basename(binaryPath) : null,
        binaryPath,
        port: this.port,
        consoleUrl: `http://127.0.0.1:${this.port}`,
        deviceId: meta.deviceId,
        deviceName: meta.deviceName,
        boundGateway: meta.boundGateway,
        remoteConnected: liveProbe.remoteConnected,
        remoteTransport: liveProbe.remoteTransport,
        remoteEndpoint: liveProbe.remoteEndpoint,
        hostGeneration: liveProbe.hostGeneration,
        configDir: meta.configDir,
        configSource: meta.configSource,
        unifiedHomeActive: meta.unifiedHomeActive,
        legacyMigrationAvailable: meta.legacyMigrationAvailable,
        pid: managedAlive ? (this.managedChild?.pid ?? null) : null,
        lastError: this.lastError,
      };
      this.cachedStatus = { at: Date.now(), value: result };
      return result;
    })().finally(() => {
      if (this.statusInFlight === run) this.statusInFlight = null;
    });
    this.statusInFlight = run;
    return { ...(await run) };
  }

  public async start(workspaceDir?: string): Promise<{ ok: boolean; statusCode: number; status: DesktopRunnerStatus; error?: string; message?: string }> {
    if (this.startInFlight) {
      return this.startInFlight;
    }
    const task = this.doStart(workspaceDir).finally(() => {
      if (this.startInFlight === task) this.startInFlight = null;
    });
    this.startInFlight = task;
    return task;
  }

  private async doStart(workspaceDir?: string): Promise<{ ok: boolean; statusCode: number; status: DesktopRunnerStatus; error?: string; message?: string }> {
    this.cachedStatus = null;
    this.cachedBinPath = null;
    const current = await this.getStatus(true);
    if (current.state === 'managed_running') {
      return { ok: true, statusCode: 200, status: current, message: 'Osmat 托管的 osmat-runner 已在运行' };
    }
    if (current.state === 'external_running') {
      return {
        ok: true,
        statusCode: 200,
        status: current,
        message: '检测到本机已有外部 Runner 在运行，已自动复用该实例',
      };
    }
    if (!current.binaryPath) {
      const msg = '未在本机找到 osmat-runner 可执行文件。请将其放在 ~/.Osmat/runner/、系统 PATH 或通过 OSMAT_RUNNER_BIN 指定路径。';
      this.lastError = msg;
      return { ok: false, statusCode: 503, status: { ...current, lastError: msg }, error: 'RUNNER_BINARY_NOT_FOUND', message: msg };
    }

    // Losslessly sync ~/.agenthub -> ~/.Osmat/runner/ before launch to preserve device_id & avoid duplicate registration.
    if (current.legacyMigrationAvailable) {
      this.migrateLegacyConfig();
    }
    mkdirSync(this.osmatRunnerDir, { recursive: true });
    const osmatIdentityPath = join(this.osmatRunnerDir, 'identity.json');
    const osmatDbPath = join(this.osmatRunnerDir, 'agenthub.db');
    const legacyDbPath = join(this.agentHubHomeDir, 'agenthub.db');
    if (existsSync(legacyDbPath) && !existsSync(osmatDbPath)) {
      try {
        copyFileSync(legacyDbPath, osmatDbPath);
        for (const sfx of ['-wal', '-shm']) {
          if (existsSync(`${legacyDbPath}${sfx}`) && !existsSync(`${osmatDbPath}${sfx}`)) {
            copyFileSync(`${legacyDbPath}${sfx}`, `${osmatDbPath}${sfx}`);
          }
        }
      } catch { /* best-effort db copy */ }
    }
    const binLower = basename(current.binaryPath).toLowerCase();
    const isRealRunnerBin = binLower.includes('osmat-runner') || binLower.includes('agenthub-runner');
    if (!existsSync(osmatIdentityPath) && isRealRunnerBin) {
      try {
        execFileSync(current.binaryPath, ['device', 'init', '--identity', osmatIdentityPath], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5_000,
        });
      } catch {
        /* non-fatal: runner will fall back cleanly */
      }
    }

    const ws = workspaceDir?.trim() || this.defaultWorkspaceRoot;
    this.lastError = null;
    let stderrTail = '';
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      OSMAT_RUNNER_HOME: this.osmatRunnerDir,
      OSMAT_EMBEDDED_RUNNER: '1',
      ...(process.platform === 'win32' ? { OSMAT_CONTROL_MCP: controlMcpEntry(), NODE_BINARY: process.execPath } : {}),
      AGENTHUB_NO_TRAY: 'true',
      ...(existsSync(osmatIdentityPath) ? { AGENT_PLATFORM_IDENTITY: osmatIdentityPath } : {}),
    };
    const spawnArgs = [
      'web', '--port', String(this.port), '--open-browser', 'false',
      '--hide-console', 'true', '--db', osmatDbPath, '--workspace', ws,
    ];
    const sharedCodex = await liveCodexEndpoint(this.agentHubHomeDir);
    if (sharedCodex) spawnArgs.push('--codex-remote', sharedCodex);
    const child = spawn(current.binaryPath, spawnArgs, {
      cwd: ws, env: spawnEnv, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], detached: false,
    });
    this.managedChild = child;

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrTail.length < 2048) stderrTail += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      this.lastError = err.message;
      if (this.managedChild === child) this.managedChild = null;
    });
    child.once('exit', (code) => {
      if (code && code !== 0) {
        this.lastError = stderrTail.trim() || `osmat-runner exited with code ${code}`;
      }
      if (this.managedChild === child) this.managedChild = null;
    });

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (!this.isManagedAlive()) break;
      if (await this.probeLocalStatus(600)) {
        const next = await this.getStatus(true);
        return { ok: true, statusCode: 200, status: next, message: '本机 osmat-runner 已启动' };
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    if (await this.probeLocalStatus(600)) {
      const readyStatus = await this.getStatus(true);
      return { ok: true, statusCode: 200, status: readyStatus, message: '本机 osmat-runner 已启动' };
    }

    // Health probe timed out or process died — kill any lingering spawned child to prevent orphan leaks!
    if (this.managedChild === child) this.managedChild = null;
    this.cachedStatus = null;
    if (child.exitCode === null && !child.killed) {
      await killProcessTreeSafe(child.pid ?? null, child);
    }
    const finalStatus = await this.getStatus(true);
    const errMsg = this.lastError || stderrTail.trim() || 'agenthub-runner 启动后未在预期时间内就绪';
    this.lastError = errMsg;
    return {
      ok: false,
      statusCode: 502,
      status: { ...finalStatus, lastError: errMsg },
      error: 'RUNNER_START_FAILED',
      message: errMsg,
    };
  }

  public async stop(): Promise<RunnerActionResult> {
    const child = this.managedChild;
    if (!child || !this.isManagedAlive()) {
      const current = await this.getStatus();
      if (current.state === 'external_running') {
        return {
          ok: false,
          statusCode: 409,
          status: current,
          error: 'EXTERNAL_RUNNER_PROTECTED',
          message: '当前运行的 Runner 由外部独立启动，Osmat 不会强行终止非自身托管进程。',
        };
      }
      return { ok: true, statusCode: 200, status: current, message: '本机托管 Runner 未在运行' };
    }

    this.managedChild = null;
    this.cachedStatus = null;
    await killProcessTreeSafe(child.pid ?? null, child);
    const next = await this.getStatus(true);
    return { ok: true, statusCode: 200, status: next, message: '已停止 Osmat 托管的 osmat-runner' };
  }

  public async autoStartIfAvailable(workspaceDir?: string): Promise<DesktopRunnerStatus> {
    const current = await this.getStatus();
    if (current.state === 'external_running' || current.state === 'managed_running' || !current.binaryFound) {
      return current;
    }
    return (await this.start(workspaceDir)).status;
  }

  private async fetchLocalRunnerCsrfToken(localWebToken: string | null): Promise<string | null> {
    try {
      const headers: Record<string, string> = { Accept: 'text/html,application/json' };
      if (localWebToken) headers.Authorization = `Bearer ${localWebToken}`;
      const res = await this.fetchImpl(`http://127.0.0.1:${this.port}/`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(4_000),
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const hdrToken = res.headers.get('x-agenthub-csrf')?.trim();
      if (hdrToken && /^[a-fA-F0-9_-]{16,128}$/.test(hdrToken)) return hdrToken;
      const html = await res.text();
      const match =
        /csrfToken["']?\s*[:=]\s*["']([a-fA-F0-9_-]{16,128})["']/.exec(html) ??
        /data-csrf=["']([a-fA-F0-9_-]{16,128})["']/.exec(html);
      return match?.[1] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Auto-binds local `osmat-runner` (`127.0.0.1:<port>/api/device/bind`) to the signed-in
   * `AgentHub` gateway using a one-time binding code, reusing the same account with zero double login.
   */
  public async autoBindToGateway(
    gatewayUrl: string,
    bindingCode: string,
    options: { forceRebind?: boolean; authFingerprint?: string } = {},
  ): Promise<RunnerBindOutcome> {
    if (this.bindInFlight) return this.bindInFlight;
    const run = this.doAutoBindToGateway(gatewayUrl, bindingCode, options).finally(() => {
      if (this.bindInFlight === run) this.bindInFlight = null;
    });
    this.bindInFlight = run;
    return run;
  }

  private async doAutoBindToGateway(
    gatewayUrl: string,
    bindingCode: string,
    options: { forceRebind?: boolean; authFingerprint?: string } = {},
  ): Promise<RunnerBindOutcome> {
    const cleanGateway = gatewayUrl.trim().replace(/\/+$/, '');
    const cleanCode = bindingCode.trim();
    if (!cleanGateway || !cleanCode) {
      return {
        ok: false,
        status: await this.getStatus(),
        error: 'INVALID_BIND_ARGS',
        message: 'Gateway URL and binding code are required.',
      };
    }

    let current = await this.getStatus(true);
    const confirmed = this.hasConfirmedBindingFor(cleanGateway, options.authFingerprint);
    if (!options.forceRebind && confirmed.bound && confirmed.deviceId) {
      return {
        ok: true,
        alreadyBound: true,
        deviceId: confirmed.deviceId,
        boundGateway: confirmed.boundGateway,
        status: current,
        message: '本机 osmat-runner 已绑定至同一平台网关',
      };
    }

    if (!current.running) {
      if (process.env.OSMAT_RUNNER_SUPERVISED_BY_HOST === '1') {
        // Wait briefly for Tauri host supervision to bring up :4200 instead of spawning a competing runner
        const deadline = Date.now() + 2_500;
        while (Date.now() < deadline && !current.running) {
          await new Promise((r) => setTimeout(r, 250));
          current = await this.getStatus(true);
        }
        if (!current.running) {
          return {
            ok: false,
            status: current,
            error: 'RUNNER_NOT_RUNNING',
            message: '本机 osmat-runner 由桌面宿主托管且当前未启动，请先在设置中启动后再绑定。',
          };
        }
      } else {
        if (!current.binaryFound) {
          return {
            ok: false,
            status: current,
            error: 'RUNNER_BINARY_MISSING',
            message: '未检测到本机 osmat-runner 程序，无法自动绑定。',
          };
        }
        const started = await this.start();
        current = started.status;
        if (!started.ok || !current.running) {
          return {
            ok: false,
            status: current,
            error: started.error ?? 'RUNNER_START_FAILED',
            message: started.message ?? '启动本机 osmat-runner 失败。',
          };
        }
      }
    }

    try {
      const candidateTokens = this.readCandidateRunnerTexts('local-web.token');
      const tokenAttempts = candidateTokens.length > 0 ? candidateTokens : [null];
      let resp: Response | null = null;
      for (let i = 0; i < tokenAttempts.length; i += 1) {
        const localWebToken = tokenAttempts[i] ?? null;
        const csrfToken = await this.fetchLocalRunnerCsrfToken(localWebToken);
        const headers: Record<string, string> = {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${this.port}`,
        };
        if (localWebToken) headers.Authorization = `Bearer ${localWebToken}`;
        if (csrfToken) headers['X-AgentHub-Csrf'] = csrfToken;

        resp = await this.fetchImpl(`http://127.0.0.1:${this.port}/api/device/bind`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ gateway: cleanGateway, binding_code: cleanCode }),
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        if (resp.ok || (resp.status !== 401 && resp.status !== 403)) break;
        if (i < tokenAttempts.length - 1) await resp.body?.cancel().catch(() => undefined);
      }
      if (!resp) {
        return { ok: false, status: await this.getStatus(true), error: 'RUNNER_BIND_UNREACHABLE', message: '本机 osmat-runner 未响应绑定请求。' };
      }
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          status: await this.getStatus(true),
          error: 'RUNNER_REDIRECT_BLOCKED',
          message: '已拦截本机 osmat-runner 异常重定向，拒绝外发绑定码。',
        };
      }
      const text = await resp.text();
      let parsed: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(text) as unknown;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      this.cachedStatus = null;
      const nextStatus = await this.getStatus(true);
      if (!resp.ok) {
        return {
          ok: false,
          status: nextStatus,
          error: typeof parsed.error === 'string' ? parsed.error : `HTTP_${resp.status}`,
          message: typeof parsed.message === 'string' ? parsed.message : `Runner 自动绑定失败 (HTTP ${resp.status})`,
        };
      }
      const binding = (parsed.binding && typeof parsed.binding === 'object' ? parsed.binding : parsed) as Record<string, unknown>;
      return {
        ok: true,
        alreadyBound: false,
        deviceId: typeof binding.device_id === 'string' ? binding.device_id : nextStatus.deviceId,
        boundGateway: cleanGateway,
        status: nextStatus,
        message: '已自动复用平台账号完成本机 osmat-runner 绑定',
      };
    } catch (err) {
      return {
        ok: false,
        status: await this.getStatus(true),
        error: 'RUNNER_BIND_UNREACHABLE',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public shutdown(): void {
    const child = this.managedChild;
    this.managedChild = null;
    if (child && child.exitCode === null && !child.killed) {
      void killProcessTreeSafe(child.pid ?? null, child);
    }
  }
}

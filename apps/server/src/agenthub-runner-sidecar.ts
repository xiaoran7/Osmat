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
  isLegacyRunnerFileCompatible,
  liveCodexEndpoint,
  migrateLegacyRunnerConfigToDir,
  readRunnerGatewayHintFromDir,
  readValidRunnerJson,
  resolveDefaultOsmatHomeDir,
  syncRunnerGatewayHintToDir,
  type LegacyRunnerMigrationResult,
} from './osmat-home.js';
import { killProcessTreeSafe } from './process-tree.js';
import { controlMcpEntry } from './control-entry.js';
import {
  backupInvalidRunnerIdentityFile,
  buildExternalRunnerProtectedResult,
  buildExternalRunnerReusedResult,
  buildHostSupervisedNotRunningResult,
  buildHostSupervisedStartBlockedResult,
  buildManagedRunnerRunningResult,
  buildRunnerBindKey,
  buildRunnerPortConflictResult,
  buildRunnerStartFailedResult,
  classifyManagedRunnerStatus,
  isRunnerSupervisedByHost,
  isValidRunnerIdentityFile,
  KeyedSerialQueue,
  probeLocalRunnerStatus,
  readPlainJsonFile,
  resolveHostSupervisedWaitMs,
  resolveRunnerSupervisor,
  stripRunnerIdentityEnv,
  waitForHostSupervisedRunner,
  waitForStartingRunner,
  type DesktopRunnerState,
  type DesktopRunnerStatus,
  type LocalStatusProbe,
  type RunnerActionResult,
  type RunnerBindOutcome,
} from './runner-status-probe.js';

export type { DesktopRunnerState, DesktopRunnerStatus };

export interface AgentHubRunnerSidecarOptions {
  runnerBinPath?: string;
  port?: number;
  defaultWorkspaceRoot: string;
  osmatRunnerDir?: string;
  agentHubHomeDir?: string;
  startupTimeoutMs?: number;
  hostSupervisedWaitMs?: number;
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
  private readonly hostSupervisedWaitMs: number;
  private readonly fetchImpl: typeof fetch;
  private managedChild: ChildProcess | null = null;
  private readonly intentionallyReaped = new WeakSet<ChildProcess>();
  private lastError: string | null = null;
  private portOccupiedByOther = false;
  private runnerStarting = false;
  private cachedBinPath: { at: number; value: string | null } | null = null;
  private cachedStatus: { at: number; value: DesktopRunnerStatus } | null = null;
  private statusInFlight: Promise<DesktopRunnerStatus> | null = null;
  private startInFlight: Promise<RunnerActionResult> | null = null;
  private readonly bindQueue = new KeyedSerialQueue<RunnerBindOutcome>();
  private shuttingDown = false;
  private lifecycleGen = 0;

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
    this.hostSupervisedWaitMs = resolveHostSupervisedWaitMs(options.hostSupervisedWaitMs);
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
    if (file === 'identity.json') {
      return readValidRunnerJson(osmatPath, true)?.data ?? readValidRunnerJson(legacyPath, true)?.data ?? null;
    }
    const osmatData = readPlainJsonFile(osmatPath);
    const rawLegacy = readPlainJsonFile(legacyPath);
    const legacyData = rawLegacy && isLegacyRunnerFileCompatible(this.osmatRunnerDir, this.agentHubHomeDir, rawLegacy) ? rawLegacy : null;
    if (osmatData && legacyData && isFileStrictlyNewer(legacyPath, osmatPath)) return legacyData;
    return osmatData ?? legacyData;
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
      const isIdentity = f === 'identity.json';
      const legacyValid = readValidRunnerJson(legacyPath, isIdentity);
      if (!legacyValid) return false;
      const osmatValid = Boolean(readValidRunnerJson(osmatPath, isIdentity));
      if (isIdentity) return !osmatValid;
      if (!isLegacyRunnerFileCompatible(this.osmatRunnerDir, this.agentHubHomeDir, legacyValid.data)) return false;
      return !osmatValid || isFileStrictlyNewer(legacyPath, osmatPath);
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
    const unifiedHomeActive = Boolean(readValidRunnerJson(join(this.osmatRunnerDir, 'identity.json'), true));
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
    return migrateLegacyRunnerConfigToDir(this.osmatRunnerDir, this.agentHubHomeDir);
  }

  public syncGatewayHint(gatewayUrl: string, authFingerprint?: string): void {
    const clean = gatewayUrl.trim();
    if (!clean) return;
    syncRunnerGatewayHintToDir(this.osmatRunnerDir, clean, authFingerprint);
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
    const fpMatched = !expectedFp || (readRunnerGatewayHintFromDir(this.osmatRunnerDir)?.authFingerprint ?? '') === expectedFp;
    const matched = Boolean(
      fpMatched && deviceId && boundGateway && boundGateway.replace(/\/+$/, '').toLowerCase() === target &&
      (!binding?.device_id || binding.device_id === deviceId),
    );
    const routes = matched && binding?.registered === true && binding.device_id === deviceId ? [
      ...(Array.isArray(binding?.preferred_gateways) ? binding.preferred_gateways : []),
      ...(Array.isArray(binding?.fallback_gateways) ? binding.fallback_gateways : []),
    ].filter((value): value is string => typeof value === 'string') : [];
    return { bound: matched, deviceId, boundGateway, routes };
  }

  private async probeLocalStatusDetailed(timeoutMs = 4_000): Promise<LocalStatusProbe> {
    return probeLocalRunnerStatus(
      this.port,
      this.readCandidateRunnerTexts('local-web.token'),
      this.fetchImpl,
      timeoutMs,
    );
  }

  private async probeLocalStatus(timeoutMs = 1_500): Promise<boolean> {
    return (await this.probeLocalStatusDetailed(timeoutMs)).reachable;
  }

  private isManagedAlive(): boolean {
    return Boolean(this.managedChild && this.managedChild.exitCode === null && !this.managedChild.killed);
  }

  public invalidateStatusCache(): void {
    this.cachedStatus = null;
  }

  private setLastError(msg: string | null): void {
    this.lastError = msg;
    this.cachedStatus = null;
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
      const classified = classifyManagedRunnerStatus({
        managedAlive,
        liveProbe,
        binaryFound: Boolean(binaryPath),
        port: this.port,
        prevLastError: this.lastError,
      });
      this.runnerStarting = classified.runnerStarting;
      this.portOccupiedByOther = classified.portConflict;
      this.lastError = classified.lastError;

      const result: DesktopRunnerStatus = {
        state: classified.state,
        running: classified.running,
        managedByOsmat: classified.managedByOsmat,
        supervisedBy: resolveRunnerSupervisor(),
        portOccupiedByOther: classified.portConflict,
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

  private isStartCancelled(gen: number): boolean {
    return this.shuttingDown || this.lifecycleGen !== gen;
  }

  private async reapManagedChild(target: ChildProcess | null = this.managedChild): Promise<boolean> {
    const hadTarget = Boolean(target && target.exitCode === null);
    if (target && target.exitCode === null) {
      this.intentionallyReaped.add(target);
      await killProcessTreeSafe(target.pid ?? null, target);
    }
    if (target && this.managedChild === target) this.managedChild = null;
    this.cachedStatus = null;
    return hadTarget;
  }

  private async abortCancelledStart(child: ChildProcess | null = null): Promise<RunnerActionResult> {
    if (child) await this.reapManagedChild(child);
    const status = await this.getStatus(true);
    if (this.shuttingDown) {
      return { ok: false, statusCode: 503, status, error: 'RUNNER_SHUTTING_DOWN', message: '服务正在关闭，已中止启动本机 osmat-runner' };
    }
    return { ok: false, statusCode: 409, status, error: 'RUNNER_START_CANCELLED', message: '本机 osmat-runner 启动已取消' };
  }

  public async start(workspaceDir?: string): Promise<RunnerActionResult> {
    if (this.shuttingDown) {
      return this.abortCancelledStart();
    }
    if (this.startInFlight) {
      return this.startInFlight;
    }
    const gen = this.lifecycleGen;
    const task = this.doStart(workspaceDir, gen).finally(() => {
      if (this.startInFlight === task) this.startInFlight = null;
    });
    this.startInFlight = task;
    return task;
  }

  private async doStart(workspaceDir: string | undefined, gen: number): Promise<RunnerActionResult> {
    this.cachedStatus = null;
    this.cachedBinPath = null;
    const current = await this.getStatus(true);
    if (this.isStartCancelled(gen)) return this.abortCancelledStart();
    if (current.state === 'managed_running') {
      return buildManagedRunnerRunningResult(current);
    }
    if (current.state === 'external_running') {
      return buildExternalRunnerReusedResult(current);
    }
    if (this.portOccupiedByOther || current.portOccupiedByOther) {
      const conflict = buildRunnerPortConflictResult(current);
      this.setLastError(conflict.message ?? null);
      return conflict;
    }
    if (isRunnerSupervisedByHost()) {
      return buildHostSupervisedStartBlockedResult(current);
    }
    if (this.runnerStarting) {
      return waitForStartingRunner({
        timeoutMs: this.startupTimeoutMs,
        probe: (ms) => this.probeLocalStatusDetailed(ms),
        refreshStatus: () => this.getStatus(true),
        isCancelled: () => this.isStartCancelled(gen),
        onCancelled: () => this.abortCancelledStart(),
        onLastError: (msg) => this.setLastError(msg),
        onTimeout: () => this.reapManagedChild(),
      });
    }
    if (this.isManagedAlive()) {
      await this.reapManagedChild();
      if (this.isStartCancelled(gen)) return this.abortCancelledStart();
    }
    if (!current.binaryPath) {
      const msg = '未在本机找到 osmat-runner 可执行文件。请将其放在 ~/.Osmat/runner/、系统 PATH 或通过 OSMAT_RUNNER_BIN 指定路径。';
      this.setLastError(msg);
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
    const cleanBaseEnv = stripRunnerIdentityEnv(process.env);
    let hasValidIdentity = isValidRunnerIdentityFile(osmatIdentityPath);
    if (!hasValidIdentity && existsSync(osmatIdentityPath)) {
      backupInvalidRunnerIdentityFile(osmatIdentityPath);
    }
    if (!hasValidIdentity && isRealRunnerBin) {
      try {
        execFileSync(current.binaryPath, ['device', 'init', '--identity', osmatIdentityPath], {
          env: cleanBaseEnv,
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5_000,
        });
      } catch {
        /* non-fatal: runner will fall back cleanly */
      }
      hasValidIdentity = isValidRunnerIdentityFile(osmatIdentityPath);
    }

    const ws = workspaceDir?.trim() || this.defaultWorkspaceRoot;
    this.lastError = null;
    let stderrTail = '';
    const spawnEnv: NodeJS.ProcessEnv = {
      ...cleanBaseEnv,
      OSMAT_RUNNER_HOME: this.osmatRunnerDir,
      OSMAT_EMBEDDED_RUNNER: '1',
      ...(process.platform === 'win32' ? { OSMAT_CONTROL_MCP: controlMcpEntry(), NODE_BINARY: process.execPath } : {}),
      AGENTHUB_NO_TRAY: 'true',
      ...(hasValidIdentity ? { AGENT_PLATFORM_IDENTITY: osmatIdentityPath } : {}),
    };
    const spawnArgs = [
      'web', '--port', String(this.port), '--open-browser', 'false',
      '--hide-console', 'true', '--db', osmatDbPath, '--workspace', ws,
    ];
    const sharedCodex = await liveCodexEndpoint(this.agentHubHomeDir);
    if (this.isStartCancelled(gen)) return this.abortCancelledStart();
    if (sharedCodex) spawnArgs.push('--codex-remote', sharedCodex);
    const child = spawn(current.binaryPath, spawnArgs, {
      cwd: ws, env: spawnEnv, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32',
    });
    this.managedChild = child;

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrTail.length < 2048) stderrTail += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      this.setLastError(err.message);
      if (this.managedChild === child) this.managedChild = null;
    });
    child.once('exit', (code) => {
      if (code && code !== 0 && !this.intentionallyReaped.has(child)) {
        this.setLastError(stderrTail.trim() || `osmat-runner exited with code ${code}`);
      }
      if (this.managedChild === child) this.managedChild = null;
    });

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (this.isStartCancelled(gen)) return this.abortCancelledStart(child);
      if (!this.isManagedAlive()) break;
      if (await this.probeLocalStatus(600)) {
        if (this.isStartCancelled(gen)) return this.abortCancelledStart(child);
        const next = await this.getStatus(true);
        if (this.isStartCancelled(gen)) return this.abortCancelledStart(child);
        return { ok: true, statusCode: 200, status: next, message: '本机 osmat-runner 已启动' };
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    if (this.isStartCancelled(gen)) return this.abortCancelledStart(child);
    if (await this.probeLocalStatus(600)) {
      if (this.isStartCancelled(gen)) return this.abortCancelledStart(child);
      const readyStatus = await this.getStatus(true);
      if (this.isStartCancelled(gen)) return this.abortCancelledStart(child);
      return { ok: true, statusCode: 200, status: readyStatus, message: '本机 osmat-runner 已启动' };
    }

    // Health probe timed out or process died — kill any lingering spawned child to prevent orphan leaks!
    await this.reapManagedChild(child);
    const finalStatus = await this.getStatus(true);
    const errMsg = this.lastError || stderrTail.trim() || 'agenthub-runner 启动后未在预期时间内就绪';
    this.setLastError(errMsg);
    return buildRunnerStartFailedResult(finalStatus, errMsg);
  }

  public async stop(): Promise<RunnerActionResult> {
    this.lifecycleGen += 1;
    let reapedManaged = await this.reapManagedChild();
    if (this.startInFlight) {
      await this.startInFlight.catch(() => undefined);
      reapedManaged = (await this.reapManagedChild()) || reapedManaged;
    }
    if (!reapedManaged) {
      const current = await this.getStatus(true);
      if (current.state === 'external_running') {
        return buildExternalRunnerProtectedResult(current);
      }
      return { ok: true, statusCode: 200, status: current, message: '本机托管 Runner 未在运行' };
    }

    this.lastError = null;
    const next = await this.getStatus(true);
    return { ok: true, statusCode: 200, status: next, message: '已停止 Osmat 托管的 osmat-runner' };
  }

  public async autoStartIfAvailable(workspaceDir?: string): Promise<DesktopRunnerStatus> {
    const current = await this.getStatus();
    if (isRunnerSupervisedByHost() || current.portOccupiedByOther || current.running || !current.binaryFound) {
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
    const key = buildRunnerBindKey(gatewayUrl, options);
    return this.bindQueue.enqueue(key, () => this.doAutoBindToGateway(gatewayUrl, bindingCode, options));
  }

  private async doAutoBindToGateway(
    gatewayUrl: string,
    bindingCode: string,
    options: { forceRebind?: boolean; authFingerprint?: string } = {},
  ): Promise<RunnerBindOutcome> {
    const cleanGateway = gatewayUrl.trim().replace(/\/+$/, '');
    const cleanCode = bindingCode.trim();
    const cleanFp = options.authFingerprint?.trim() ?? '';
    if (!cleanGateway || !cleanCode) {
      return {
        ok: false,
        status: await this.getStatus(),
        error: 'INVALID_BIND_ARGS',
        message: 'Gateway URL and binding code are required.',
      };
    }

    let current = await this.getStatus(true);
    const confirmed = this.hasConfirmedBindingFor(cleanGateway, cleanFp || undefined);
    if (!options.forceRebind && confirmed.bound && confirmed.deviceId) {
      return {
        ok: true,
        alreadyBound: true,
        deviceId: confirmed.deviceId,
        boundGateway: confirmed.boundGateway,
        ...(cleanFp ? { authFingerprint: cleanFp } : {}),
        status: current,
        message: '本机 osmat-runner 已绑定至同一平台网关',
      };
    }

    if (!current.running) {
      if (this.portOccupiedByOther || current.portOccupiedByOther) {
        const conflict = buildRunnerPortConflictResult(current);
        this.setLastError(conflict.message ?? null);
        return conflict;
      }
      if (isRunnerSupervisedByHost()) {
        current = await waitForHostSupervisedRunner(
          current,
          () => this.getStatus(true),
          this.hostSupervisedWaitMs,
        );
        if (!current.running) {
          if (this.portOccupiedByOther || current.portOccupiedByOther) {
            const conflict = buildRunnerPortConflictResult(current);
            this.setLastError(conflict.message ?? null);
            return conflict;
          }
          return buildHostSupervisedNotRunningResult(current);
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
            statusCode: started.statusCode,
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
      if (!resp.ok) {
        this.cachedStatus = null;
        return {
          ok: false,
          status: await this.getStatus(true),
          error: typeof parsed.error === 'string' ? parsed.error : `HTTP_${resp.status}`,
          message: typeof parsed.message === 'string' ? parsed.message : `Runner 自动绑定失败 (HTTP ${resp.status})`,
        };
      }
      this.syncGatewayHint(cleanGateway, cleanFp || undefined);
      const nextStatus = await this.getStatus(true);
      const binding = (parsed.binding && typeof parsed.binding === 'object' ? parsed.binding : parsed) as Record<string, unknown>;
      return {
        ok: true,
        alreadyBound: false,
        deviceId: typeof binding.device_id === 'string' ? binding.device_id : nextStatus.deviceId,
        boundGateway: cleanGateway,
        ...(cleanFp ? { authFingerprint: cleanFp } : {}),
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

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.lifecycleGen += 1;
    await this.reapManagedChild();
    if (this.startInFlight) {
      await this.startInFlight.catch(() => undefined);
      await this.reapManagedChild();
    }
  }
}

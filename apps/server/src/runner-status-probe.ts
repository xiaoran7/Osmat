/**
 * Strict local runner `/api/status` HTTP probe & host supervision helpers (`runner-status-probe.ts`).
 * - Accepts HTTP 200 only when `Content-Type` is `application/json` and the JSON payload carries
 *   genuine `osmat-runner` / `agenthub-runner` status markers (never generic `{ ok: true }`).
 * - Accepts HTTP 401/403 only when `Content-Type` is `application/json` and the body matches
 *   the runner auth contract (`{"error":"unauthorized"}` or `{"error":"csrf_required"}`).
 * - Recognizes daemon_starting and host_not_running as unavailable Runner states.
 * - Flags any other HTTP response on the configured port as `portOccupiedByOther: true`.
 * - Enforces single-supervisor ownership when Tauri manages `osmat-runner` under `FloorJobCage`.
 * Author: Tanner
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';

export type DesktopRunnerState = 'external_running' | 'managed_running' | 'stopped' | 'binary_missing';

export interface RunnerActionResult {
  ok: boolean;
  statusCode: number;
  status: DesktopRunnerStatus;
  error?: string;
  message?: string;
}

export interface RunnerBindOutcome {
  ok: boolean;
  statusCode?: number;
  alreadyBound?: boolean;
  deviceId?: string | null;
  boundGateway?: string | null;
  authFingerprint?: string;
  status: DesktopRunnerStatus;
  error?: string;
  message?: string;
}

export interface DesktopRunnerStatus {
  state: DesktopRunnerState;
  running: boolean;
  managedByOsmat: boolean;
  supervisedBy: 'tauri-host' | 'osmat-server';
  portOccupiedByOther?: boolean;
  runnerStarting?: boolean;
  hostNotRunning?: boolean;
  binaryFound: boolean;
  binaryName: string | null;
  binaryPath: string | null;
  port: number;
  consoleUrl: string;
  deviceId: string | null;
  deviceName: string | null;
  boundGateway: string | null;
  accountBindingConfirmed?: boolean;
  accountBindingMismatch?: boolean;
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

export interface LocalStatusProbe {
  reachable: boolean;
  portOccupiedByOther: boolean;
  starting: boolean;
  hostNotRunning?: boolean;
  remoteConnected: boolean | null;
  remoteTransport: string | null;
  remoteEndpoint: string | null;
  hostGeneration: string | null;
}

export const DEFAULT_HOST_SUPERVISED_WAIT_MS = 9_000;
export const HOST_SUPERVISED_POLL_INTERVAL_MS = 250;

const EMPTY_PROBE: LocalStatusProbe = {
  reachable: false,
  portOccupiedByOther: false,
  starting: false,
  remoteConnected: null,
  remoteTransport: null,
  remoteEndpoint: null,
  hostGeneration: null,
};

export function isRunnerSupervisedByHost(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OSMAT_RUNNER_SUPERVISED_BY_HOST === '1';
}

export function resolveRunnerSupervisor(env: NodeJS.ProcessEnv = process.env): 'tauri-host' | 'osmat-server' {
  return isRunnerSupervisedByHost(env) ? 'tauri-host' : 'osmat-server';
}

export function resolveHostSupervisedWaitMs(optionMs?: number): number {
  if (typeof optionMs !== 'number' || !Number.isFinite(optionMs)) {
    return DEFAULT_HOST_SUPERVISED_WAIT_MS;
  }
  return Math.max(0, Math.floor(optionMs));
}

export function formatRunnerPortConflictMessage(port: number): string {
  return `端口 127.0.0.1:${port} 已被其他非 Runner 服务占用，无法启动或复用 osmat-runner；请释放该端口或通过 OSMAT_RUNNER_PORT 指定其他端口。`;
}

const HOST_NOT_RUNNING_ERROR = 'osmat-runner 主循环未响应，请等待恢复后重试。';
export const MANAGED_RUNNER_UNRESPONSIVE_ERROR = 'osmat-runner 进程存活但本地 HTTP 状态接口无响应';

export interface DesktopRunnerPublicMeta {
  deviceId: string | null;
  deviceName: string | null;
  boundGateway: string | null;
  configDir: string;
  configSource: 'osmat-home' | 'agenthub-legacy' | 'none';
  unifiedHomeActive: boolean;
  legacyMigrationAvailable: boolean;
}

export function formatManagedRunnerExitError(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrTail: string,
): string | null {
  if (signal === null && (code === null || code === 0)) {
    return null;
  }
  const detail = stderrTail.trim();
  if (detail) return detail;
  if (signal !== null) return `osmat-runner terminated by signal ${signal}`;
  return `osmat-runner exited with code ${code}`;
}

export interface ManagedRunnerStatusClassification {
  state: DesktopRunnerState;
  running: boolean;
  managedByOsmat: boolean;
  portConflict: boolean;
  runnerStarting: boolean;
  lastError: string | null;
}

export function buildDesktopRunnerStatus(input: {
  classified: ManagedRunnerStatusClassification;
  binaryPath: string | null;
  port: number;
  meta: DesktopRunnerPublicMeta;
  liveProbe: LocalStatusProbe;
  pid: number | null;
  lastError: string | null;
}): DesktopRunnerStatus {
  const { classified, binaryPath, port, meta, liveProbe, pid, lastError } = input;
  return {
    state: classified.state,
    running: classified.running,
    managedByOsmat: classified.managedByOsmat,
    supervisedBy: resolveRunnerSupervisor(),
    portOccupiedByOther: classified.portConflict,
    runnerStarting: classified.runnerStarting,
    hostNotRunning: liveProbe.hostNotRunning,
    binaryFound: Boolean(binaryPath),
    binaryName: binaryPath ? basename(binaryPath) : null,
    binaryPath,
    port,
    consoleUrl: `http://127.0.0.1:${port}`,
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
    pid,
    lastError: liveProbe.hostNotRunning ? HOST_NOT_RUNNING_ERROR : lastError,
  };
}

export function classifyAndBuildDesktopRunnerStatus(input: {
  managedAlive: boolean;
  liveProbe: LocalStatusProbe;
  binaryPath: string | null;
  port: number;
  meta: DesktopRunnerPublicMeta;
  pid: number | null;
  prevLastError: string | null;
}): { classified: ManagedRunnerStatusClassification; status: DesktopRunnerStatus } {
  const classified = classifyManagedRunnerStatus({
    managedAlive: input.managedAlive,
    liveProbe: input.liveProbe,
    binaryFound: Boolean(input.binaryPath),
    port: input.port,
    prevLastError: input.prevLastError,
  });
  return {
    classified,
    status: buildDesktopRunnerStatus({
      classified,
      binaryPath: input.binaryPath,
      port: input.port,
      meta: input.meta,
      liveProbe: input.liveProbe,
      pid: input.pid,
      lastError: classified.lastError,
    }),
  };
}

export function locateBinaryOnPath(binName: string): string | null {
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

export function extractBoundGatewayFromBinding(binding: Record<string, unknown> | null): string | null {
  if (!binding) return null;
  for (const key of ['gateway', 'server', 'gateway_url', 'gatewayUrl']) {
    const val = binding[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function classifyManagedRunnerStatus(input: {
  managedAlive: boolean;
  liveProbe: Pick<LocalStatusProbe, 'reachable' | 'portOccupiedByOther' | 'starting'>;
  binaryFound: boolean;
  port: number;
  prevLastError: string | null;
}): ManagedRunnerStatusClassification {
  const { managedAlive, liveProbe, binaryFound, port, prevLastError } = input;
  const portReachable = liveProbe.reachable;
  const portConflict = !managedAlive && liveProbe.portOccupiedByOther;
  const runnerStarting = !portReachable && !portConflict && liveProbe.starting;
  const managedUnresponsive = managedAlive && !portReachable && !liveProbe.starting;
  const conflictMsg = formatRunnerPortConflictMessage(port);

  let lastError = prevLastError;
  if (portConflict) {
    lastError = conflictMsg;
  } else if (managedUnresponsive) {
    lastError = MANAGED_RUNNER_UNRESPONSIVE_ERROR;
  } else if (prevLastError === conflictMsg || prevLastError === MANAGED_RUNNER_UNRESPONSIVE_ERROR) {
    lastError = null;
  }

  const state: DesktopRunnerState = managedAlive
    ? portReachable
      ? 'managed_running'
      : 'stopped'
    : portReachable
      ? 'external_running'
      : binaryFound
        ? 'stopped'
        : 'binary_missing';

  return {
    state,
    running: state === 'managed_running' || state === 'external_running',
    managedByOsmat: managedAlive,
    portConflict,
    runnerStarting,
    lastError,
  };
}

export function buildRunnerPortConflictResult(status: DesktopRunnerStatus): RunnerActionResult {
  const message = formatRunnerPortConflictMessage(status.port);
  return {
    ok: false,
    statusCode: 409,
    status: { ...status, portOccupiedByOther: true, lastError: message },
    error: 'RUNNER_PORT_CONFLICT',
    message,
  };
}

export function buildHostSupervisedNotRunningResult(status: DesktopRunnerStatus): RunnerActionResult {
  return {
    ok: false,
    statusCode: 409,
    status,
    error: 'RUNNER_NOT_RUNNING',
    message: status.hostNotRunning ? HOST_NOT_RUNNING_ERROR
      : '本机 osmat-runner 由桌面宿主托管且当前未启动，请先在设置中启动后再绑定。',
  };
}

export function resolveAutoBindPreflightFailure(status: DesktopRunnerStatus): RunnerActionResult | null {
  if (status.portOccupiedByOther) {
    return buildRunnerPortConflictResult(status);
  }
  if (status.supervisedBy === 'tauri-host' && !status.running) {
    if (status.runnerStarting === true && status.hostNotRunning !== true) {
      return null;
    }
    return buildHostSupervisedNotRunningResult(status);
  }
  if (status.supervisedBy === 'osmat-server' && status.hostNotRunning && !status.managedByOsmat) {
    return buildExternalRunnerProtectedResult(status);
  }
  return null;
}

export function buildHostSupervisedStartBlockedResult(status: DesktopRunnerStatus): RunnerActionResult {
  return {
    ok: false,
    statusCode: 409,
    status,
    error: 'RUNNER_SUPERVISED_BY_HOST',
    message: '本机 osmat-runner 由桌面宿主托管，Node Hub 不再重复拉起子进程；请在桌面端设置或托盘中启动。',
  };
}

export function buildExternalRunnerReusedResult(status: DesktopRunnerStatus): RunnerActionResult {
  return {
    ok: true,
    statusCode: 200,
    status,
    message: '检测到本机已有外部 Runner 在运行，已自动复用该实例',
  };
}

export function buildExternalRunnerProtectedResult(status: DesktopRunnerStatus): RunnerActionResult {
  return {
    ok: false,
    statusCode: 409,
    status,
    error: 'EXTERNAL_RUNNER_PROTECTED',
    message: '当前运行的 Runner 由外部独立启动，Osmat 不会强行终止非自身托管进程。',
  };
}

export function buildManagedRunnerRunningResult(status: DesktopRunnerStatus): RunnerActionResult {
  return {
    ok: true,
    statusCode: 200,
    status,
    message: 'Osmat 托管的 osmat-runner 已在运行',
  };
}

export function readPlainJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(text) as unknown;
    return isPlainObject(raw) ? raw : null;
  } catch {
    return null;
  }
}

const IDENTITY_VERSION = 1;
const HEX_32_BYTES_RE = /^[0-9a-fA-F]{64}$/;
const RFC3339_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function isValidRfc3339Timestamp(value: string): boolean {
  const match = RFC3339_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 ? (isLeapYear ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (day < 1 || day > maxDay) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[7]) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  return true;
}

/**
 * Validates `identity.json` against the bundled Rust runner's `DeviceIdentity::load` contract
 * (`vendor/agenthub/crates/runner/src/device.rs:37-45,65-82`). Never logs identity material.
 */
export function isValidRunnerIdentityFile(filePath: string): boolean {
  const raw = readPlainJsonFile(filePath);
  if (!raw) return false;
  if (raw.version !== IDENTITY_VERSION) return false;
  if (typeof raw.device_id !== 'string' || !raw.device_id) return false;
  if (typeof raw.public_key !== 'string' || !HEX_32_BYTES_RE.test(raw.public_key)) return false;
  if (typeof raw.private_key !== 'string' || !HEX_32_BYTES_RE.test(raw.private_key)) return false;
  if (typeof raw.created_at !== 'string' || !isValidRfc3339Timestamp(raw.created_at)) return false;

  const privateKeyBytes = Buffer.from(raw.private_key, 'hex');
  const expectedPublicKey = Buffer.from(raw.public_key, 'hex');
  try {
    const privateKeyObj = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, privateKeyBytes]),
      format: 'der',
      type: 'pkcs8',
    });
    const spki = createPublicKey(privateKeyObj).export({ format: 'der', type: 'spki' });
    const actualPublicKey = spki.subarray(spki.length - 32);
    if (!actualPublicKey.equals(expectedPublicKey)) return false;
    const expectedDeviceId = `dev_${createHash('sha256').update(actualPublicKey).digest('hex').slice(0, 32)}`;
    return raw.device_id === expectedDeviceId;
  } catch {
    return false;
  } finally {
    privateKeyBytes.fill(0);
  }
}

export function backupInvalidRunnerIdentityFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const ts = Date.now();
    let backupPath = `${filePath}.corrupt-${ts}.bak`;
    if (existsSync(backupPath)) {
      backupPath = `${filePath}.corrupt-${ts}-${randomBytes(4).toString('hex')}.bak`;
    }
    renameSync(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}

export function stripRunnerIdentityEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(cleaned)) {
    if (key.toUpperCase() === 'AGENT_PLATFORM_IDENTITY') delete cleaned[key];
  }
  return cleaned;
}

export function buildRunnerStartFailedResult(
  status: DesktopRunnerStatus,
  message: string,
): RunnerActionResult {
  return {
    ok: false,
    statusCode: 502,
    status: { ...status, lastError: message },
    error: 'RUNNER_START_FAILED',
    message,
  };
}

export async function waitForStartingRunner(options: {
  timeoutMs: number;
  probe: (timeoutMs: number) => Promise<LocalStatusProbe>;
  refreshStatus: () => Promise<DesktopRunnerStatus>;
  isCancelled: () => boolean;
  onCancelled: () => Promise<RunnerActionResult>;
  onLastError: (message: string | null) => void;
  onTimeout?: () => Promise<unknown> | unknown;
  pollIntervalMs?: number;
}): Promise<RunnerActionResult> {
  const {
    timeoutMs,
    probe,
    refreshStatus,
    isCancelled,
    onCancelled,
    onLastError,
    onTimeout,
    pollIntervalMs = 120,
  } = options;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const handleOutcome = async (next: LocalStatusProbe): Promise<RunnerActionResult | null> => {
    if (isCancelled()) return onCancelled();
    if (next.reachable) {
      const status = await refreshStatus();
      if (isCancelled()) return onCancelled();
      return status.state === 'managed_running' || status.managedByOsmat
        ? buildManagedRunnerRunningResult(status)
        : buildExternalRunnerReusedResult(status);
    }
    if (next.portOccupiedByOther) {
      const status = await refreshStatus();
      if (isCancelled()) return onCancelled();
      const conflict = buildRunnerPortConflictResult(status);
      onLastError(conflict.message ?? null);
      return conflict;
    }
    if (next.hostNotRunning) {
      const status = await refreshStatus();
      if (isCancelled()) return onCancelled();
      if (!status.managedByOsmat) {
        return buildExternalRunnerProtectedResult(status);
      }
      const errMsg = status.lastError || HOST_NOT_RUNNING_ERROR;
      if (onTimeout) {
        await onTimeout();
        if (isCancelled()) return onCancelled();
      }
      const finalStatus = onTimeout ? await refreshStatus() : status;
      onLastError(errMsg);
      return buildRunnerStartFailedResult(finalStatus, errMsg);
    }
    return null;
  };

  while (Date.now() < deadline) {
    if (isCancelled()) return onCancelled();
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
    if (isCancelled()) return onCancelled();
    const probeTimeout = Math.min(600, Math.max(50, deadline - Date.now()));
    const done = await handleOutcome(await probe(probeTimeout));
    if (done) return done;
  }

  if (isCancelled()) return onCancelled();
  const finalDone = await handleOutcome(await probe(600));
  if (finalDone) return finalDone;
  if (onTimeout) {
    await onTimeout();
    if (isCancelled()) return onCancelled();
  }
  const finalStatus = await refreshStatus();
  const errMsg = 'agenthub-runner 启动后未在预期时间内就绪';
  onLastError(errMsg);
  return buildRunnerStartFailedResult(finalStatus, errMsg);
}

export async function waitForHostSupervisedRunner(
  initialStatus: DesktopRunnerStatus,
  refreshStatus: () => Promise<DesktopRunnerStatus>,
  waitMs: number,
  pollIntervalMs = HOST_SUPERVISED_POLL_INTERVAL_MS,
): Promise<DesktopRunnerStatus> {
  let current = initialStatus;
  const deadline = Date.now() + Math.max(0, waitMs);
  while (!current.running && !current.portOccupiedByOther && !current.hostNotRunning && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
    current = await refreshStatus();
  }
  return current;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isJsonContentType(headers: Headers | undefined): boolean {
  const ct = headers?.get('content-type')?.toLowerCase() ?? '';
  return ct.includes('application/json');
}

function isRunnerStatusPayload(raw: Record<string, unknown>, body: Record<string, unknown>): boolean {
  return (
    raw.type === 'status' ||
    body.type === 'status' ||
    typeof body.host_generation === 'string' ||
    typeof body.remote_connected === 'boolean' ||
    typeof body.remote_enabled === 'boolean' ||
    Array.isArray(body.workspaces)
  );
}

function isRunnerAuthErrorPayload(raw: Record<string, unknown>): boolean {
  return raw.error === 'unauthorized' || raw.error === 'csrf_required';
}

async function readJsonObject(res: Response): Promise<Record<string, unknown> | null> {
  if (!isJsonContentType(res.headers) || typeof res.text !== 'function') {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    const parsed = JSON.parse(await res.text()) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function probeLocalRunnerStatus(
  port: number,
  tokens: readonly string[],
  fetchImpl: typeof fetch,
  timeoutMs = 4_000,
): Promise<LocalStatusProbe> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const attempts: Array<string | null> = tokens.length > 0 ? [...tokens] : [null];
    let res: Response | null = null;
    for (let i = 0; i < attempts.length; i += 1) {
      const tok = attempts[i];
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (tok) headers.Authorization = `Bearer ${tok}`;
      res = await fetchImpl(`http://127.0.0.1:${port}/api/status`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: ac.signal,
      });
      if (res.status === 200 || (res.status !== 401 && res.status !== 403)) break;
      if (i < attempts.length - 1) await res.body?.cancel().catch(() => undefined);
    }
    if (!res) return { ...EMPTY_PROBE };

    if (res.status === 200) {
      const raw = await readJsonObject(res);
      if (!raw) return { ...EMPTY_PROBE, portOccupiedByOther: true };
      if (raw.type === 'error' && isPlainObject(raw.result)) {
        if (raw.result.code === 'daemon_starting') return { ...EMPTY_PROBE, starting: true };
        if (raw.result.code === 'host_not_running') return { ...EMPTY_PROBE, hostNotRunning: true };
        return { ...EMPTY_PROBE, portOccupiedByOther: true };
      }
      const body = isPlainObject(raw.result) ? raw.result : raw;
      if (!isRunnerStatusPayload(raw, body)) {
        return { ...EMPTY_PROBE, portOccupiedByOther: true };
      }
      return {
        reachable: true,
        portOccupiedByOther: false,
        starting: false,
        remoteConnected: typeof body.remote_connected === 'boolean' ? body.remote_connected : null,
        remoteTransport:
          typeof body.remote_transport === 'string' && body.remote_transport.trim()
            ? body.remote_transport.trim()
            : null,
        remoteEndpoint:
          typeof body.remote_endpoint === 'string' && body.remote_endpoint.trim()
            ? body.remote_endpoint.trim()
            : null,
        hostGeneration:
          typeof body.host_generation === 'string' && body.host_generation.trim()
            ? body.host_generation.trim()
            : null,
      };
    }

    if (res.status === 401 || res.status === 403) {
      const raw = await readJsonObject(res);
      if (raw && isRunnerAuthErrorPayload(raw)) {
        return { ...EMPTY_PROBE, reachable: true };
      }
      return { ...EMPTY_PROBE, portOccupiedByOther: true };
    }

    await res.body?.cancel().catch(() => undefined);
    return { ...EMPTY_PROBE, portOccupiedByOther: true };
  } catch {
    return { ...EMPTY_PROBE };
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeRunnerBindGatewayUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.host.toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${protocol}//${host}${path}${parsed.search}`.replace(/\/+$/, '');
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

export function buildRunnerBindKey(
  gatewayUrl: string,
  options: { forceRebind?: boolean; authFingerprint?: string } = {},
): string {
  const normGateway = normalizeRunnerBindGatewayUrl(gatewayUrl);
  const normFp = (options.authFingerprint ?? '').trim();
  const force = options.forceRebind === true ? '1' : '0';
  return `${normGateway}\0${normFp}\0${force}`;
}

export function doesBindOutcomeMatchTarget(
  outcome: RunnerBindOutcome,
  targetGateway: string,
  expectedAuthFingerprint?: string,
): boolean {
  if (!outcome.ok) return false;
  const expectedGateway = normalizeRunnerBindGatewayUrl(targetGateway);
  const actualGateway = normalizeRunnerBindGatewayUrl(outcome.boundGateway);
  if (!expectedGateway || actualGateway !== expectedGateway) return false;
  const expectedFp = (expectedAuthFingerprint ?? '').trim();
  if (!expectedFp) return true;
  return (outcome.authFingerprint ?? '').trim() === expectedFp;
}

interface QueuedTask<T> {
  key: string;
  run: (hasCurrentCaller: () => boolean) => Promise<T>;
  predicates: Array<() => boolean>;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

/**
 * Keyed single-flight + FIFO serialized queue:
 * - Coalesces concurrent calls only when their normalized keys match the active task (with empty queue)
 *   or the tail pending task, while tracking each attached caller's `isCurrent` predicate independently.
 * - Executes mismatched calls sequentially in FIFO order without sharing caller AbortSignals.
 */
export class KeyedSerialQueue<T> {
  private active: { key: string; promise: Promise<T>; predicates: Array<() => boolean> } | null = null;
  private pending: Array<QueuedTask<T>> = [];

  public enqueue(
    key: string,
    run: (hasCurrentCaller: () => boolean) => Promise<T>,
    isCurrent?: () => boolean,
  ): Promise<T> {
    const callerIsCurrent = isCurrent ?? (() => true);
    if (!this.active) {
      return this.start(key, run, [callerIsCurrent]);
    }
    if (this.pending.length === 0 && this.active.key === key) {
      this.active.predicates.push(callerIsCurrent);
      return this.active.promise;
    }
    const tail = this.pending[this.pending.length - 1];
    if (tail && tail.key === key) {
      tail.predicates.push(callerIsCurrent);
      return tail.promise;
    }
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.pending.push({ key, run, predicates: [callerIsCurrent], promise, resolve, reject });
    return promise;
  }

  private start(
    key: string,
    run: (hasCurrentCaller: () => boolean) => Promise<T>,
    predicates: Array<() => boolean>,
  ): Promise<T> {
    const hasCurrentCaller = () => predicates.some((check) => check());
    const promise = Promise.resolve()
      .then(() => run(hasCurrentCaller))
      .finally(() => {
        if (this.active?.promise === promise) {
          this.active = null;
        }
        this.drainNext();
      });
    this.active = { key, promise, predicates };
    return promise;
  }

  private drainNext(): void {
    if (this.active || this.pending.length === 0) return;
    const next = this.pending.shift()!;
    this.start(next.key, next.run, next.predicates).then(next.resolve, next.reject);
  }
}

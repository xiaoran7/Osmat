/**
 * Host supervision guard and boot-wait helpers for `AgentHubRunnerSidecarManager`.
 * Keeps single-supervisor ownership clean when Tauri manages `osmat-runner` under `FloorJobCage`.
 * Author: Tanner
 */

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

export const DEFAULT_HOST_SUPERVISED_WAIT_MS = 9_000;
export const HOST_SUPERVISED_POLL_INTERVAL_MS = 250;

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

export function buildHostSupervisedStartBlockedResult(status: DesktopRunnerStatus): RunnerActionResult {
  return {
    ok: false,
    statusCode: 409,
    status,
    error: 'RUNNER_SUPERVISED_BY_HOST',
    message: '本机 osmat-runner 由桌面宿主托管，Node Hub 不再重复拉起子进程；请在桌面端设置或托盘中启动。',
  };
}

export async function waitForHostSupervisedRunner(
  initialStatus: DesktopRunnerStatus,
  refreshStatus: () => Promise<DesktopRunnerStatus>,
  waitMs: number,
  pollIntervalMs = HOST_SUPERVISED_POLL_INTERVAL_MS,
): Promise<DesktopRunnerStatus> {
  let current = initialStatus;
  const deadline = Date.now() + Math.max(0, waitMs);
  while (!current.running && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
    current = await refreshStatus();
  }
  return current;
}

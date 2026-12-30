/**
 * Desktop Tauri `osmat-runner` IPC schema and typed invoke wrappers (`tauriRunnerBridge.ts`).
 * Extracted from `tauriHostBridge.ts` to keep host bridge modules concise (< 800 lines)
 * and surface Tauri IPC errors via typed result envelopes instead of swallowing them into `null`.
 * Author: Tanner
 */
import { invokeTauriCommand, isTauriDesktopHost } from './tauriHostBridge';

export type DesktopRunnerBinaryKind = 'osmat-runner' | 'legacy-agenthub-runner' | 'unknown' | 'none';

export interface DesktopOsmatRunnerStatus {
  state: 'external_running' | 'managed_running' | 'stopped' | 'binary_missing';
  running: boolean;
  managedByOsmat: boolean;
  supervisedBy?: 'tauri-host' | 'osmat-server';
  portOccupiedByOther?: boolean;
  runnerStarting?: boolean;
  hostNotRunning?: boolean;
  binaryFound: boolean;
  binaryName?: string | null;
  binaryPath: string | null;
  runningBinaryPath?: string | null;
  runningBinaryKind?: DesktopRunnerBinaryKind;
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
  configDir?: string;
  configSource?: 'osmat-home' | 'agenthub-legacy' | 'none';
  unifiedHomeActive?: boolean;
  legacyMigrationAvailable?: boolean;
  legacyAutostartEntries?: string[];
  autoStartWithOsmat?: boolean;
  launchAtLogin?: boolean;
  pid: number | null;
  lastError: string | null;
}

export interface DesktopRunnerActionOutcome {
  ok: boolean;
  status: DesktopOsmatRunnerStatus;
  message: string;
  error?: string;
}

export interface DesktopLegacyMigrationOutcome {
  ok: boolean;
  migratedFiles: string[];
  skippedFiles: string[];
  errors?: string[];
  targetDir: string;
  status: DesktopOsmatRunnerStatus;
  message: string;
}

export interface DesktopRunnerAutoStartResult {
  ok: boolean;
  status: DesktopOsmatRunnerStatus | null;
  error?: string;
}

export type DesktopRunnerIpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

function formatDesktopIpcError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || 'IPC error');
}

async function invokeDesktopRunnerResult<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<DesktopRunnerIpcResult<T>> {
  if (!isTauriDesktopHost()) {
    return { ok: false, error: 'Desktop host unavailable' };
  }
  try {
    const data = await invokeTauriCommand<T>(cmd, args);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: formatDesktopIpcError(err) };
  }
}

export async function getDesktopOsmatRunnerStatusResult(): Promise<
  DesktopRunnerIpcResult<DesktopOsmatRunnerStatus>
> {
  return invokeDesktopRunnerResult<DesktopOsmatRunnerStatus>('osmat_runner_status');
}

/**
 * Non-throwing status helper for lightweight background callers that only need a best-effort probe.
 */
export async function getDesktopOsmatRunnerStatus(): Promise<DesktopOsmatRunnerStatus | null> {
  const res = await getDesktopOsmatRunnerStatusResult();
  return res.ok ? res.data : null;
}

export async function startDesktopOsmatRunner(
  workspacePath?: string,
): Promise<DesktopRunnerIpcResult<DesktopRunnerActionOutcome>> {
  return invokeDesktopRunnerResult<DesktopRunnerActionOutcome>('osmat_runner_start', {
    workspacePath: workspacePath || null,
  });
}

export async function stopDesktopOsmatRunner(): Promise<
  DesktopRunnerIpcResult<DesktopRunnerActionOutcome>
> {
  return invokeDesktopRunnerResult<DesktopRunnerActionOutcome>('osmat_runner_stop');
}

export async function setDesktopRunnerAutoStart(
  enabled: boolean,
): Promise<DesktopRunnerAutoStartResult> {
  const res = await invokeDesktopRunnerResult<DesktopOsmatRunnerStatus>(
    'osmat_runner_set_auto_start',
    { enabled },
  );
  return res.ok
    ? { ok: true, status: res.data }
    : { ok: false, status: null, error: res.error };
}

export async function migrateDesktopLegacyRunnerConfig(): Promise<
  DesktopRunnerIpcResult<DesktopLegacyMigrationOutcome>
> {
  return invokeDesktopRunnerResult<DesktopLegacyMigrationOutcome>(
    'osmat_runner_migrate_legacy_config',
  );
}

export async function takeoverDesktopLegacyRunner(
  disableLegacyAutostart = true,
): Promise<DesktopRunnerIpcResult<DesktopRunnerActionOutcome>> {
  return invokeDesktopRunnerResult<DesktopRunnerActionOutcome>('osmat_runner_takeover_legacy', {
    disableLegacyAutostart,
  });
}

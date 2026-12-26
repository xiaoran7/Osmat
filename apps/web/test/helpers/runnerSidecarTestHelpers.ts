/**
 * Shared test helpers for AgentHubRunnerSidecarCard and WindowsControlPanel behavioral regression suites.
 * Author: Tanner
 */
import type { DesktopOsmatRunnerStatus } from '../../src/utils/tauriHostBridge';

export function makeStatus(overrides: Partial<DesktopOsmatRunnerStatus> = {}): DesktopOsmatRunnerStatus {
  return {
    state: 'managed_running',
    running: true,
    managedByOsmat: true,
    supervisedBy: 'tauri-host',
    binaryFound: true,
    binaryName: 'osmat-runner.exe',
    binaryPath: 'C:\\Osmat\\runner\\osmat-runner.exe',
    port: 4200,
    consoleUrl: 'http://127.0.0.1:4200',
    deviceId: 'dev-123456',
    deviceName: 'Workstation-A',
    boundGateway: 'https://hub.example.test',
    remoteConnected: true,
    remoteTransport: 'wss',
    remoteEndpoint: 'wss://hub.example.test/v3/remote/ws',
    configDir: '~/.Osmat/runner',
    configSource: 'osmat-home',
    legacyMigrationAvailable: false,
    autoStartWithOsmat: true,
    launchAtLogin: false,
    pid: 42001,
    lastError: null,
    ...overrides,
  };
}

export function findElements(
  node: unknown,
  predicate: (el: { type?: unknown; key?: unknown; props?: Record<string, unknown> }) => boolean,
  out: Array<{ type?: unknown; key?: unknown; props: Record<string, unknown> }> = [],
) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out);
    return out;
  }
  const el = node as { type?: unknown; key?: unknown; props?: Record<string, unknown> };
  if (el.props && predicate(el)) out.push({ type: el.type, key: el.key, props: el.props });
  if (el.props?.children) findElements(el.props.children, predicate, out);
  return out;
}

export function findButtons(node: unknown) {
  return findElements(node, (el) => el.type === 'button');
}

export function getText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(getText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return getText((node as { props?: { children?: unknown } }).props?.children);
  }
  return '';
}

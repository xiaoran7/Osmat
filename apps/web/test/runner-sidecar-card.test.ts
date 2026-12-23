/**
 * Regression tests for AgentHubRunnerSidecarCard:
 * - Accurate remote-offline warning badge (`pill-warn` + `本地运行 · 远程离线`) when `managed_running` && `remoteConnected === false`
 * - Preserved green badge (`pill-ok` + `内置运行中`) when `remoteConnected` is `true`, `null`, or `undefined`
 * - Normalized gateway URL comparison & one-click re-bind button with `{ forceRebind: true }`
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import {
  isGatewayMismatch,
  normalizeGatewayUrl,
  requestAutoBindRunner,
  resolveRunnerStateBadge,
} from '../src/components/AgentHubRunnerSidecarCard';
import type { DesktopOsmatRunnerStatus } from '../src/utils/tauriHostBridge';

function makeStatus(overrides: Partial<DesktopOsmatRunnerStatus> = {}): DesktopOsmatRunnerStatus {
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

describe('AgentHubRunnerSidecarCard offline badge and gateway re-bind', () => {
  it('renders pill-warn when managed_running and remoteConnected is false', () => {
    const badge = resolveRunnerStateBadge(makeStatus({ state: 'managed_running', remoteConnected: false }));
    expect(badge).toEqual({ cls: 'pill-warn', label: '本地运行 · 远程离线' });
  });

  it('preserves pill-ok when managed_running and remoteConnected is true, null, or undefined', () => {
    expect(resolveRunnerStateBadge(makeStatus({ remoteConnected: true }))).toEqual({
      cls: 'pill-ok',
      label: '内置运行中',
    });
    expect(resolveRunnerStateBadge(makeStatus({ remoteConnected: null }))).toEqual({
      cls: 'pill-ok',
      label: '内置运行中',
    });
    expect(resolveRunnerStateBadge(makeStatus({ remoteConnected: undefined }))).toEqual({
      cls: 'pill-ok',
      label: '内置运行中',
    });
  });

  it('preserves badges for external_running, stopped, and binary_missing', () => {
    expect(resolveRunnerStateBadge(makeStatus({ state: 'external_running', remoteConnected: false }))).toEqual({
      cls: 'pill-warn',
      label: '检测到外部独立 Runner',
    });
    expect(resolveRunnerStateBadge(makeStatus({ state: 'stopped', running: false }))).toEqual({
      cls: 'pill-muted',
      label: '已内置 · 待启动',
    });
    expect(resolveRunnerStateBadge(makeStatus({ state: 'binary_missing', running: false, binaryFound: false }))).toEqual({
      cls: 'pill-danger',
      label: '未检测到 osmat-runner',
    });
  });

  it('normalizes gateway URLs by trimming whitespace, lowercasing scheme/host, and stripping trailing slashes', () => {
    expect(normalizeGatewayUrl('  HTTPS://Hub.Example.TEST/  ')).toBe('https://hub.example.test');
    expect(normalizeGatewayUrl('https://hub.example.test:3443/v3///')).toBe('https://hub.example.test:3443/v3');
    expect(normalizeGatewayUrl('HTTP://127.0.0.1:3430/')).toBe('http://127.0.0.1:3430');
    expect(normalizeGatewayUrl('')).toBe('');
    expect(normalizeGatewayUrl(null)).toBe('');
    expect(normalizeGatewayUrl(undefined)).toBe('');
  });

  it('detects gateway mismatch only when both URLs are present and differ after normalization', () => {
    expect(isGatewayMismatch('https://old.example.test/', 'https://new.example.test')).toBe(true);
    expect(isGatewayMismatch('  HTTPS://Hub.Example.Test/ ', 'https://hub.example.test')).toBe(false);
    expect(isGatewayMismatch(null, 'https://hub.example.test')).toBe(false);
    expect(isGatewayMismatch('https://hub.example.test', '')).toBe(false);
  });

  it('sends forceRebind: true to POST /v1/desktop/osmat-runner/auto-bind when re-binding a mismatched gateway', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, message: 'rebound' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    const rebindRes = await requestAutoBindRunner(true, fetchMock);
    expect(rebindRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/desktop/osmat-runner/auto-bind');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ forceRebind: true });

    const firstBindRes = await requestAutoBindRunner(false, fetchMock);
    expect(firstBindRes.ok).toBe(true);
    const [, firstInit] = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(firstInit.body))).toEqual({});
  });
});

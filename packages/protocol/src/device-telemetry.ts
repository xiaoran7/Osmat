/**
 * Unified Device Telemetry & System Version Contracts (`device-telemetry.ts`).
 * Zero runtime dependencies; shared across `@osmat/server`, `@osmat/web`, Android edge, and AgentHub Runner RPC.
 * Never carries plaintext remote desktop PINs or passwords over telemetry channels.
 * Author: Tanner
 */

export type DeviceActivityState = 'active' | 'idle' | 'unknown';

export type DevicePowerSource = 'ac' | 'battery' | 'unknown';

export interface DevicePowerTelemetry {
  source: DevicePowerSource;
  batteryPct: number | null;
  charging: boolean | null;
}

export interface DeviceCpuTelemetry {
  model: string;
  logicalCores: number | null;
  physicalCores?: number | null;
  usagePct: number | null;
}

export interface DeviceMemoryTelemetry {
  totalBytes: number | null;
  availableBytes: number | null;
  usedBytes: number | null;
  usedPct: number | null;
}

export interface DeviceDiskTelemetry {
  mount: string;
  totalBytes: number | null;
  freeBytes: number | null;
  usedBytes: number | null;
  usedPct: number | null;
}

export interface DeviceVersionTelemetry {
  component: 'agenthub-runner' | 'osmat-server' | 'osmat-desktop';
  currentVersion: string;
  latestVersion?: string | null;
  upToDate?: boolean | null;
}

/**
 * Read-only host capability probe for remote desktop engines on a workstation.
 * Strictly omits secrets (`pin` / passwords); only exposes discovery metadata.
 */
export interface DeviceRemoteDesktopHostInfo {
  openuu: {
    installed: boolean;
    running: boolean | null;
    serviceInstalled: boolean;
    deviceCode?: string | null;
    coordUrl?: string | null;
    relayUrl?: string | null;
    binaryPath?: string | null;
  };
  sunshineDetected?: boolean;
  rdpEnabled?: boolean;
}

export interface DeviceSystemSnapshot {
  ok: boolean;
  source: 'agenthub-runner' | 'osmat-win-driver' | 'osmat-node';
  hostname: string;
  osName: string;
  osVersion: string;
  arch: string;
  activityState: DeviceActivityState;
  idleSeconds: number | null;
  power: DevicePowerTelemetry;
  cpu: DeviceCpuTelemetry;
  memory: DeviceMemoryTelemetry;
  disk: DeviceDiskTelemetry;
  version: DeviceVersionTelemetry;
  remoteDesktop?: DeviceRemoteDesktopHostInfo;
  sampledAt: string;
  cached?: boolean;
  staleAfterMs?: number;
  error?: string;
}

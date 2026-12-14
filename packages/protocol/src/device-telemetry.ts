/**
 * Unified Device Telemetry, System Version & Dual-Route Remote Desktop Contracts (`device-telemetry.ts`).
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
  logicalCores: number;
  physicalCores?: number | null;
  usagePct: number;
}

export interface DeviceMemoryTelemetry {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPct: number;
}

export interface DeviceDiskTelemetry {
  mount: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPct: number;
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
    running: boolean;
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
  error?: string;
}

export type RemoteDesktopRouteMode = 'auto' | 'tailnet' | 'public';

export type RemoteDesktopEngine = 'openuu' | 'external';

/**
 * Per-workstation remote desktop routing configuration persisted locally on the client.
 * Supports Tailnet-first + Public-fallback self-hosted routing without third-party lock-in.
 * PINs are intentionally excluded from synced/server payloads (OpenUU Ed25519 trust handles reconnects).
 */
export interface DeviceRemoteDesktopProfile {
  deviceKey: string;
  engine: RemoteDesktopEngine;
  routeMode: RemoteDesktopRouteMode;
  openuuCode: string;
  openuuTicket: string;
  tailnetCoordUrl: string;
  tailnetRelayUrl: string;
  publicCoordUrl: string;
  publicRelayUrl: string;
  relayAuthToken: string;
  preferSingleWindow: boolean;
  mobileSnugAdaptive: boolean;
  externalTailnetUri: string;
  externalPublicUri: string;
  updatedAt: string;
}

export interface RemoteDesktopGlobalDefaults {
  routeMode: RemoteDesktopRouteMode;
  tailnetCoordUrl: string;
  tailnetRelayUrl: string;
  publicCoordUrl: string;
  publicRelayUrl: string;
  relayAuthToken: string;
  preferSingleWindow: boolean;
  mobileSnugAdaptive: boolean;
}

export type RemoteDesktopResolvedRouteKind = 'tailnet' | 'public';

export interface RemoteDesktopResolvedRoute {
  kind: RemoteDesktopResolvedRouteKind;
  coordUrl: string;
  relayUrl: string;
  relayAuthToken: string;
  latencyMs: number | null;
  reason: string;
}

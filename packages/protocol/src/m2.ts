import type { WindowsDesktopEvaluation, WindowsWindowClass } from './round2.js';

/**
 * Osmat v0.5.0 (Milestone M2) Shared Contracts:
 * 1. Windows Lightweight Tauri v2 / WebView2 Host Telemetry & First-Frame / Snap-Layout Bridge
 * 2. Win32 `FloorJobCage` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, zero breakaway, `CREATE_NO_WINDOW`)
 * 3. Non-Focus-Stealing Desktop Driver (`CDP` -> `Win32 UIA` + `PrintWindow` -> Two-Hop Barrier)
 */

export type WindowsIntegrityLabel = 'Untrusted' | 'Low' | 'Medium' | 'High' | 'System' | 'Unknown';

export interface CssRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopHostDoctorReport {
  ok: boolean;
  platform: string;
  driverAvailable: boolean;
  dpiAwareness: 'PerMonitorAwareV2' | 'SystemAware' | 'Unaware' | 'Unavailable';
  pid: number;
  integrityLevel: WindowsIntegrityLabel;
  integrityRid: number;
  selfSetPids: number[];
  floorJobKernelVerified: boolean;
  antiFlashCloakSupported: boolean;
  snapLayoutsSupported: boolean;
  webviewLoaded?: boolean;
  workingSetMb?: number;
  privateBytesMb?: number;
  error?: string;
}

export interface LiveDesktopWindowInfo {
  hwnd: number;
  pid: number;
  exeName: string;
  className: string;
  normalizedClass: WindowsWindowClass;
  title: string;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  integrityLevel: WindowsIntegrityLabel;
  inSelfSet: boolean;
  isProtectedBlacklisted: boolean;
  gateAllowed: boolean;
  selectedRoute: WindowsDesktopEvaluation['selectedRoute'];
  blockedReason?: string;
}

export interface DesktopUiaNodeSummary {
  refId: string;
  epoch: number;
  name: string;
  controlType: string;
  automationId: string;
  rect: { left: number; top: number; width: number; height: number };
  supportsInvoke: boolean;
  supportsValue: boolean;
  isPassword: boolean;
}

export interface DesktopUiaInspectionResult {
  ok: boolean;
  hwnd: number;
  epoch: number;
  foregroundUnchanged: boolean;
  nodeCount: number;
  nodes: DesktopUiaNodeSummary[];
  error?: string;
}

export interface DesktopPrintWindowResult {
  ok: boolean;
  hwnd: number;
  width: number;
  height: number;
  bytesWritten: number;
  outputPath: string;
  foregroundUnchanged: boolean;
  error?: string;
}

export interface FloorJobVerificationResult {
  ok: boolean;
  jobKillOnCloseArmed: boolean;
  breakawayAllowed: false;
  windowsHideApplied: boolean;
  spawnedChildPid: number;
  spawnedGrandchildPid?: number;
  survivingProcessesAfterClose: number;
  durationMs: number;
  detail: string;
}

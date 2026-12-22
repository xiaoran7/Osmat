/**
 * Cross-Platform Desktop UI Activity Tracker & Presence HTTP Routes (`desktop-activity-tracker.ts`).
 * - Tracks real, verified focused desktop UI signals from non-Android clients (browser or Tauri).
 * - Used strictly as a fallback when native OS telemetry (`DesktopSystemTelemetryService`) returns `'unknown'`
 *   (e.g. Linux / macOS hosts without Win32 `GetLastInputInfo`).
 * - Zero simulated telemetry: reports `'active'` only while a verified focused desktop client is within TTL.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DesktopSystemTelemetryService } from './desktop-system-telemetry.js';
import type { ProductStore } from './product-store.js';
import { readJsonBody, sendJson } from './routes-v2.js';

export const DEFAULT_DESKTOP_UI_ACTIVE_TTL_MS = 90_000;
const MAX_TRACKED_DESKTOP_CLIENTS = 32;

export interface DesktopUiActivityReport {
  active: boolean;
  clientId?: string;
  platform?: string;
  focused?: boolean;
  visible?: boolean;
}

export interface DesktopPresenceRouteContext {
  systemTelemetry?: DesktopSystemTelemetryService;
  desktopActivity?: DesktopActivityTracker;
  productStore?: ProductStore;
}

function isDisallowedMobilePlatform(platform: string | undefined): boolean {
  const lower = (platform ?? '').trim().toLowerCase();
  return lower.includes('android') || lower.includes('ios') || lower.includes('mobile');
}

export class DesktopActivityTracker {
  private readonly ttlMs: number;
  private readonly activeClients = new Map<string, number>();

  constructor(options: { ttlMs?: number } = {}) {
    this.ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_DESKTOP_UI_ACTIVE_TTL_MS;
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, lastSeen] of this.activeClients.entries()) {
      if (nowMs - lastSeen > this.ttlMs) {
        this.activeClients.delete(id);
      }
    }
  }

  public recordActivity(report: DesktopUiActivityReport, nowMs = Date.now()): { accepted: boolean; activityState: 'active' | 'unknown' } {
    this.pruneExpired(nowMs);
    if (isDisallowedMobilePlatform(report.platform)) {
      return { accepted: false, activityState: this.getActivityState(nowMs) };
    }
    const clientId = (report.clientId ?? '').trim().slice(0, 64) || 'desktop-default';
    const isFocusedActive = report.active === true && report.focused !== false && report.visible !== false;
    if (isFocusedActive) {
      this.activeClients.delete(clientId);
      this.activeClients.set(clientId, nowMs);
      while (this.activeClients.size > MAX_TRACKED_DESKTOP_CLIENTS) {
        const oldest = this.activeClients.keys().next().value;
        if (oldest === undefined) break;
        this.activeClients.delete(oldest);
      }
    } else {
      this.activeClients.delete(clientId);
    }
    return { accepted: true, activityState: this.getActivityState(nowMs) };
  }

  public getActivityState(nowMs = Date.now()): 'active' | 'unknown' {
    this.pruneExpired(nowMs);
    return this.activeClients.size > 0 ? 'active' : 'unknown';
  }
}

export async function resolveEffectiveDesktopActivity(
  systemTelemetry: DesktopSystemTelemetryService | undefined,
  desktopActivity: DesktopActivityTracker | undefined,
): Promise<{
  activityState: 'active' | 'idle' | 'unknown';
  idleSeconds: number | null;
  hostname: string;
  sampledAt: string;
  ok: boolean;
  activitySource: 'native' | 'desktop-ui' | 'none';
}> {
  if (!systemTelemetry) {
    const uiState = desktopActivity?.getActivityState() ?? 'unknown';
    return {
      ok: true,
      hostname: '',
      activityState: uiState,
      idleSeconds: uiState === 'active' ? 0 : null,
      sampledAt: new Date().toISOString(),
      activitySource: uiState === 'active' ? 'desktop-ui' : 'none',
    };
  }
  const snap = await systemTelemetry.getSnapshot(false);
  if (snap.activityState === 'active' || snap.activityState === 'idle') {
    return {
      ok: snap.ok,
      hostname: snap.hostname,
      activityState: snap.activityState,
      idleSeconds: snap.idleSeconds,
      sampledAt: snap.sampledAt,
      activitySource: 'native',
    };
  }
  const uiState = desktopActivity?.getActivityState() ?? 'unknown';
  return {
    ok: snap.ok,
    hostname: snap.hostname,
    activityState: uiState,
    idleSeconds: uiState === 'active' ? 0 : snap.idleSeconds,
    sampledAt: snap.sampledAt,
    activitySource: uiState === 'active' ? 'desktop-ui' : 'none',
  };
}

export function createDesktopPcActivityProvider(
  systemTelemetry: DesktopSystemTelemetryService,
  desktopActivity: DesktopActivityTracker,
): () => Promise<'active' | 'idle' | 'unknown'> {
  return async () => (await resolveEffectiveDesktopActivity(systemTelemetry, desktopActivity)).activityState;
}

export async function handleDesktopPresenceRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  ctx: DesktopPresenceRouteContext,
): Promise<boolean> {
  if (method === 'GET' && pathname === '/v1/desktop/presence') {
    const resolved = await resolveEffectiveDesktopActivity(ctx.systemTelemetry, ctx.desktopActivity);
    const muteEnabled = ctx.productStore ? ctx.productStore.getSettings().smartPcActiveMute !== false : true;
    sendJson(res, 200, {
      ok: resolved.ok,
      hostname: resolved.hostname,
      activityState: resolved.activityState,
      idleSeconds: resolved.idleSeconds,
      activitySource: resolved.activitySource,
      shouldSuppressMobilePush: resolved.activityState === 'active' && muteEnabled,
      sampledAt: resolved.sampledAt,
    });
    return true;
  }

  if (method === 'POST' && (pathname === '/v1/desktop/presence' || pathname === '/v1/desktop/presence/activity')) {
    const body = await readJsonBody(req);
    const result = ctx.desktopActivity
      ? ctx.desktopActivity.recordActivity({
          active: body.active === true,
          clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
          platform: typeof body.platform === 'string' ? body.platform : undefined,
          focused: typeof body.focused === 'boolean' ? body.focused : undefined,
          visible: typeof body.visible === 'boolean' ? body.visible : undefined,
        })
      : { accepted: false, activityState: 'unknown' as const };
    sendJson(res, 200, {
      ok: true,
      accepted: result.accepted,
      activityState: result.activityState,
    });
    return true;
  }

  return false;
}

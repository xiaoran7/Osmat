/**
 * Unit tests for telemetry freshness calculations across skewed clocks and receipt timestamps.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import {
  DEFAULT_TELEMETRY_STALE_AFTER_MS,
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  getTelemetryFreshness,
} from '../src/lib/remoteDesktopClient';

const partialSnap: DeviceSystemSnapshot = {
  ok: true,
  source: 'osmat-win-driver',
  hostname: 'Studio-PC',
  osName: 'Windows',
  osVersion: '10.0.26100',
  arch: 'x64',
  activityState: 'active',
  idleSeconds: 5,
  power: { source: 'ac', batteryPct: null, charging: null },
  cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 37 },
  memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, usedPct: 50 },
  disk: { mount: 'C:\\', totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null },
  version: { component: 'osmat-desktop', currentVersion: '2.10.7', latestVersion: null, upToDate: null },
  sampledAt: '2026-12-22T08:00:00Z',
  cached: true,
  staleAfterMs: 15_000,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Telemetry freshness calculation', () => {
  it('computes freshness strictly from client receivedAtMs across skewed clocks, invalid sampledAt, and missing receipt time', async () => {
    const t0 = Date.parse('2026-12-23T10:00:00Z');
    const laggingSampledAt = new Date(t0 - 45_000).toISOString();
    const leadingSampledAt = new Date(t0 + 120_000).toISOString();

    const lagging = getTelemetryFreshness({ sampledAt: laggingSampledAt, staleAfterMs: 30_000 }, t0, t0);
    expect(lagging.isStale).toBe(false);
    expect(lagging.ageMs).toBe(0);
    expect(lagging.sampledAtMs).toBe(t0 - 45_000);

    const leadingFresh = getTelemetryFreshness({ sampledAt: leadingSampledAt, staleAfterMs: 30_000 }, t0 + 29_999, t0);
    expect(leadingFresh.isStale).toBe(false);
    expect(leadingFresh.ageMs).toBe(29_999);
    const leadingStale = getTelemetryFreshness({ sampledAt: leadingSampledAt, staleAfterMs: 30_000 }, t0 + 30_000, t0);
    expect(leadingStale.isStale).toBe(true);
    expect(leadingStale.ageMs).toBe(30_000);

    const emptyFresh = getTelemetryFreshness({ sampledAt: '', staleAfterMs: 15_000 }, t0 + 14_999, t0);
    expect(emptyFresh.sampledAtMs).toBeNull();
    expect(emptyFresh.isStale).toBe(false);
    const invalidStale = getTelemetryFreshness({ sampledAt: 'not-a-date', staleAfterMs: 15_000 }, t0 + 15_000, t0);
    expect(invalidStale.sampledAtMs).toBeNull();
    expect(invalidStale.ageMs).toBe(15_000);
    expect(invalidStale.isStale).toBe(true);

    expect(getTelemetryFreshness({ sampledAt: new Date(t0).toISOString() }, t0)).toMatchObject({
      ageMs: null,
      staleAfterMs: DEFAULT_TELEMETRY_STALE_AFTER_MS,
      isStale: true,
    });
    expect(getTelemetryFreshness({ sampledAt: new Date(t0).toISOString() }, t0, null)).toMatchObject({ ageMs: null, isStale: true });
    expect(getTelemetryFreshness({ sampledAt: new Date(t0).toISOString() }, t0, Number.NaN)).toMatchObject({ ageMs: null, isStale: true });

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0 + 1234);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ system: partialSnap, ...partialSnap })));
    try {
      const localRes = await fetchLocalDesktopSystemStatus(false);
      expect(localRes.ok).toBe(true);
      expect(localRes.receivedAtMs).toBe(t0 + 1234);
      const remoteRes = await fetchRemoteRunnerSystemStatus('r-1', false);
      expect(remoteRes.ok).toBe(true);
      expect(remoteRes.receivedAtMs).toBe(t0 + 1234);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

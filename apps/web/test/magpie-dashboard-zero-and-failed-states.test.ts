/**
 * Behavioral regression tests for Magpie dashboard state derivation on synced zero-item
 * snapshots, failed snapshots carrying non-null scalars, synthetic quota-only placeholders,
 * and legacy hello-only snapshots.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { MagpieDashboardSnapshot, PublicMagpiePluginConfig } from '@osmat/protocol';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import {
  deriveMagpieTelemetryViewState,
  getMagpieSectionAvailabilities,
  isMagpieAccountsHealthy,
} from '../src/lib/magpieStageHelpers';

function makeConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'http://127.0.0.1:3425',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    hasApiKey: true,
    apiKeyMasked: 'mp-***1',
    ...overrides,
  };
}

function makeBaseSnapshot(overrides: Partial<MagpieDashboardSnapshot> = {}): MagpieDashboardSnapshot {
  return {
    ok: true,
    configured: true,
    enabled: true,
    probedAt: '2026-12-30T08:00:00.000Z',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    heldKeyMode: false,
    degradedEndpoints: [],
    hello: { ok: true, service: 'magpie', version: '2.10.9', modelsCount: 12 },
    statusline: null,
    limit: null,
    quotas: null,
    accounts: [],
    usage: null,
    recentRequests: [],
    concurrency: null,
    trace: [],
    mcpServers: [],
    ...overrides,
  };
}

describe('magpieStageHelpers zero-item and failed dashboard state derivation', () => {
  it('marks synced zero-item snapshots with degraded scalars as ready and accountsHealthy', () => {
    const config = makeConfig();
    const dashboard = makeBaseSnapshot({
      ok: true,
      probedAt: '2026-12-30T08:05:00.000Z',
      degradedEndpoints: ['limit', 'statusline', 'quotas', 'usage', 'concurrency'],
    });
    const degradedSet = new Set(dashboard.degradedEndpoints);

    expect(isMagpieAccountsHealthy(dashboard, degradedSet)).toBe(true);
    expect(
      getMagpieSectionAvailabilities({
        config,
        dashboard,
        loadingDashboard: false,
        degradedSet,
      }),
    ).toEqual({
      quotas: 'degraded',
      requests: 'ready',
      traces: 'ready',
      mcp: 'ready',
    });

    const viewState = deriveMagpieTelemetryViewState({
      config,
      dashboard,
      loadingDashboard: false,
      window: '24h',
    });
    expect(viewState.healthStatus).toBe('degraded');
    expect(viewState.accountsHealthy).toBe(true);
    expect(viewState.accounts).toEqual([]);
    expect(viewState.sectionAvailability).toEqual({
      quotas: 'degraded',
      requests: 'ready',
      traces: 'ready',
      mcp: 'ready',
    });
  });

  it('marks synced zero-item snapshots with healthy quotas and empty arrays as ready', () => {
    const config = makeConfig();
    const dashboard = makeBaseSnapshot({
      ok: true,
      probedAt: '2026-12-30T08:06:00.000Z',
      degradedEndpoints: [],
      quotas: { ok: true, updatedAt: '2026-12-30T08:06:00.000Z', cards: [] },
    });

    expect(isMagpieAccountsHealthy(dashboard, new Set())).toBe(true);
    expect(
      getMagpieSectionAvailabilities({
        config,
        dashboard,
        loadingDashboard: false,
      }),
    ).toEqual({
      quotas: 'ready',
      requests: 'ready',
      traces: 'ready',
      mcp: 'ready',
    });
  });

  it('keeps failed snapshots unhealthy even when non-null scalar fields are present', () => {
    const config = makeConfig();
    const dashboard = makeBaseSnapshot({
      ok: false,
      probedAt: '2026-12-30T08:10:00.000Z',
      error: 'Magpie Gateway sync failed',
      degradedEndpoints: ['usage'],
      statusline: {
        ok: true,
        text: '0 req',
        compact: '0',
        activeRequests: 0,
        todayCostUsd: 0,
        todayTokens: 0,
        lowestQuotaPct: 100,
        heldKey: false,
      },
      concurrency: { ok: true, active: 0, waiting: 0, requests: [] },
      limit: { ok: true, held: false, full: true },
    });
    const degradedSet = new Set(dashboard.degradedEndpoints);

    expect(isMagpieAccountsHealthy(dashboard, degradedSet)).toBe(false);
    expect(isMagpieAccountsHealthy(dashboard, new Set())).toBe(false);
    expect(
      getMagpieSectionAvailabilities({
        config,
        dashboard,
        loadingDashboard: false,
        degradedSet,
      }),
    ).toEqual({
      quotas: 'unsynced',
      requests: 'unsynced',
      traces: 'unsynced',
      mcp: 'unsynced',
    });

    const viewState = deriveMagpieTelemetryViewState({
      config,
      dashboard,
      loadingDashboard: false,
      window: '24h',
    });
    expect(viewState.healthStatus).toBe('sync_failed');
    expect(viewState.hasHealthySnapshot).toBe(false);
    expect(viewState.accountsHealthy).toBe(false);
    expect(viewState.sectionAvailability).toEqual({
      quotas: 'unsynced',
      requests: 'unsynced',
      traces: 'unsynced',
      mcp: 'unsynced',
    });
  });

  it('keeps synthetic quota-only placeholders unsynced for non-quota sections and accountsHealthy false', () => {
    const config = makeConfig();
    for (const probedAt of ['', '   ']) {
      const placeholder = makeBaseSnapshot({
        ok: true,
        probedAt,
        hello: null,
        quotas: { ok: true, updatedAt: '2026-12-30T08:15:00.000Z', cards: [] },
      });

      expect(isMagpieAccountsHealthy(placeholder, new Set())).toBe(false);
      expect(
        getMagpieSectionAvailabilities({
          config,
          dashboard: placeholder,
          loadingDashboard: false,
        }),
      ).toEqual({
        quotas: 'ready',
        requests: 'unsynced',
        traces: 'unsynced',
        mcp: 'unsynced',
      });
    }
  });

  it('keeps legacy hello-only snapshots unsynced with accountsHealthy false', () => {
    const config = makeConfig();
    const helloOnly = makeBaseSnapshot({
      ok: true,
      probedAt: '2026-12-30T08:20:00.000Z',
      degradedEndpoints: [],
      hello: { ok: true, service: 'magpie', version: '2.10.9', modelsCount: 18 },
    });

    expect(isMagpieAccountsHealthy(helloOnly, new Set())).toBe(false);
    expect(
      getMagpieSectionAvailabilities({
        config,
        dashboard: helloOnly,
        loadingDashboard: false,
      }),
    ).toEqual({
      quotas: 'unsynced',
      requests: 'unsynced',
      traces: 'unsynced',
      mcp: 'unsynced',
    });
  });
});

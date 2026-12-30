/**
 * Behavioral regression suite ensuring Web Magpie dashboard normalization never fabricates
 * live route traces from `recentRequests` when `/v1/magpie/trace` is empty or degraded,
 * and that `MagpieStage` / `MagpieTelemetrySheet` render honest empty/degraded states.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MagpieDashboardSnapshot, PublicMagpiePluginConfig } from '@osmat/protocol';

const tabOverrideBox = vi.hoisted(() => ({ current: undefined as string | undefined }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      return ':r0:';
    },
    useState(init: unknown) {
      if (
        tabOverrideBox.current !== undefined &&
        (init === 'quotas' || (typeof init === 'function' && (init as () => unknown)() === 'quotas'))
      ) {
        return actual.useState(tabOverrideBox.current);
      }
      return actual.useState(init);
    },
  };
});

import { DEFAULT_MAGPIE_PUBLIC_CONFIG, fetchMagpieDashboard } from '../src/lib/magpiePluginClient';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { I18nProvider } from '../src/i18n/messages';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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

function makeStoreStub(dashboard: MagpieDashboardSnapshot): MagpiePluginStore {
  return {
    config: makeConfig(),
    statusline: { ok: true, text: '68%', compact: '68%' },
    dashboard,
    statuslineError: null,
    dashboardError: null,
    telemetryVersion: 0,
    window: '24h',
    setWindow: () => {},
    sheetOpen: true,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: async () => true,
    probeConnection: async () => ({ ok: true }),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async (server) => ({ ok: true, server, tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
  };
}

function makeProductStoreStub(): OsmatProductStore {
  return {
    sessions: [],
    checkpoints: [],
    activeSessionId: '',
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/app' },
    settings: { upstreamBaseUrl: 'http://127.0.0.1:3425', hasAgentHubAuth: false, agentHubBaseUrl: '' },
    models: [],
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

function renderStage(dashboard: MagpieDashboardSnapshot, locale: 'en' | 'zh', tab: string): string {
  tabOverrideBox.current = tab;
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale, setLocale: () => {} },
      createElement(MagpieStage, {
        store: makeProductStoreStub(),
        magpiePlugin: makeStoreStub(dashboard),
        onBackToChat: () => {},
      }),
    ),
  );
}

function renderSheet(dashboard: MagpieDashboardSnapshot, locale: 'en' | 'zh', tab: string): string {
  tabOverrideBox.current = tab;
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale, setLocale: () => {} },
      createElement(MagpieTelemetrySheet, {
        inline: true,
        magpiePlugin: makeStoreStub(dashboard),
        onOpenSettings: () => {},
      }),
    ),
  );
}

const SAMPLE_RECENT_REQUESTS = [
  {
    id: 'req-hist-1',
    timestamp: '2026-12-28T09:00:00Z',
    model: 'claude-historical-sentinel',
    provider: 'anthropic',
    account: 'acct-primary',
    status: 200,
    latencyMs: 840,
    ttftMs: 120,
    inputTokens: 1200,
    outputTokens: 300,
    totalTokens: 1500,
  },
  {
    id: 'req-hist-2',
    timestamp: '2026-12-28T09:05:00Z',
    model: 'gpt-historical-sentinel',
    provider: 'openai',
    account: 'acct-backup',
    status: 502,
    latencyMs: 420,
    error: 'upstream_timeout',
  },
];

const origFetch = globalThis.fetch;

afterEach(() => {
  tabOverrideBox.current = undefined;
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('Web Magpie trace normalization without recentRequests fallback', () => {
  it('keeps snapshot.trace empty when trace is [] even if recentRequests is populated', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-28T09:10:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        degradedEndpoints: [],
        recentRequests: SAMPLE_RECENT_REQUESTS,
        trace: [],
      })) as typeof fetch;

    const snapshot = await fetchMagpieDashboard('24h');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.trace).toEqual([]);
    expect(snapshot?.recentRequests).toHaveLength(2);
    expect(snapshot?.recentRequests?.[0]?.model).toBe('claude-historical-sentinel');
    expect(snapshot?.recentRequests?.[1]?.model).toBe('gpt-historical-sentinel');
  });

  it('keeps snapshot.trace empty and preserves degradedEndpoints when trace endpoint is degraded', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-28T09:15:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        degradedEndpoints: ['trace'],
        recentRequestsRaw: { rows: SAMPLE_RECENT_REQUESTS },
        trace: [],
      })) as typeof fetch;

    const snapshot = await fetchMagpieDashboard('24h');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.trace).toEqual([]);
    expect(snapshot?.degradedEndpoints).toEqual(['trace']);
    expect(snapshot?.recentRequests).toHaveLength(2);
    expect(snapshot?.recentRequests?.[0]?.id).toBe('req-hist-1');
  });

  it('normalizes and returns populated trace and traceRaw entries unchanged', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-28T09:20:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        degradedEndpoints: [],
        recentRequests: SAMPLE_RECENT_REQUESTS,
        trace: [
          {
            id: 'tr-live-1',
            timestamp: '2026-12-28T09:19:50Z',
            method: 'POST',
            path: '/v1/responses',
            model: 'o3-live-trace',
            provider: 'openai',
            account: 'acct-live',
            status: 200,
            latencyMs: 510,
            ttftMs: 95,
          },
        ],
      })) as typeof fetch;

    const fromTrace = await fetchMagpieDashboard('24h');
    expect(fromTrace?.trace).toEqual([
      {
        id: 'tr-live-1',
        timestamp: '2026-12-28T09:19:50Z',
        method: 'POST',
        path: '/v1/responses',
        model: 'o3-live-trace',
        provider: 'openai',
        account: 'acct-live',
        status: 200,
        latencyMs: 510,
        ttftMs: 95,
        error: undefined,
      },
    ]);

    globalThis.fetch = (async () =>
      jsonResponse({
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-28T09:21:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        degradedEndpoints: [],
        recentRequests: SAMPLE_RECENT_REQUESTS,
        traceRaw: {
          entries: [
            {
              request_id: 'tr-raw-2',
              ts: '2026-12-28T09:20:55Z',
              endpoint: '/v1/messages',
              model: 'claude-live-raw',
              provider: 'anthropic',
              status_code: 200,
              latency_ms: 630,
              ttft_ms: 110,
            },
          ],
        },
      })) as typeof fetch;

    const fromTraceRaw = await fetchMagpieDashboard('24h');
    expect(fromTraceRaw?.trace).toEqual([
      {
        id: 'tr-raw-2',
        timestamp: '2026-12-28T09:20:55Z',
        method: undefined,
        path: '/v1/messages',
        model: 'claude-live-raw',
        provider: 'anthropic',
        account: undefined,
        status: 200,
        latencyMs: 630,
        ttftMs: 110,
        error: undefined,
      },
    ]);
  });

  it('renders honest empty state in MagpieStage and MagpieTelemetrySheet instead of recentRequests when trace is empty', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-28T09:25:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        degradedEndpoints: [],
        recentRequests: SAMPLE_RECENT_REQUESTS,
        trace: [],
      })) as typeof fetch;

    const snapshot = await fetchMagpieDashboard('24h');
    expect(snapshot).not.toBeNull();

    const stageEn = renderStage(snapshot!, 'en', 'accounts');
    expect(stageEn).toContain('Live Route Traces (0)');
    expect(stageEn).toContain('No recent route traces.');
    expect(stageEn).not.toContain('claude-historical-sentinel');
    expect(stageEn).not.toContain('gpt-historical-sentinel');

    const stageZh = renderStage(snapshot!, 'zh', 'accounts');
    expect(stageZh).toContain('实时路由追踪 (0)');
    expect(stageZh).toContain('暂无最近路由追踪记录。');
    expect(stageZh).not.toContain('claude-historical-sentinel');

    const sheetEn = renderSheet(snapshot!, 'en', 'trace');
    expect(sheetEn).toContain('Live Gateway Traces (0)');
    expect(sheetEn).toContain('No recent route traces.');
    expect(sheetEn).not.toContain('claude-historical-sentinel');

    const sheetZh = renderSheet(snapshot!, 'zh', 'trace');
    expect(sheetZh).toContain('实时网关追踪 (0)');
    expect(sheetZh).toContain('暂无最近路由追踪记录。');
    expect(sheetZh).not.toContain('claude-historical-sentinel');
  });

  it('renders honest degraded state in MagpieStage and MagpieTelemetrySheet instead of recentRequests when trace is degraded', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-28T09:30:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        degradedEndpoints: ['trace'],
        recentRequests: SAMPLE_RECENT_REQUESTS,
        trace: [],
      })) as typeof fetch;

    const snapshot = await fetchMagpieDashboard('24h');
    expect(snapshot).not.toBeNull();

    const stageEn = renderStage(snapshot!, 'en', 'accounts');
    expect(stageEn).toContain('Live Route Traces (--)');
    expect(stageEn).toContain('Trace endpoint is currently degraded; live route traces are unavailable.');
    expect(stageEn).not.toContain('claude-historical-sentinel');

    const stageZh = renderStage(snapshot!, 'zh', 'accounts');
    expect(stageZh).toContain('实时路由追踪 (--)');
    expect(stageZh).toContain('路由追踪接口当前降级，暂无法获取实时追踪记录。');
    expect(stageZh).not.toContain('claude-historical-sentinel');

    const sheetEn = renderSheet(snapshot!, 'en', 'trace');
    expect(sheetEn).toContain('Live Gateway Traces (--)');
    expect(sheetEn).toContain('Trace endpoint is currently degraded; live route traces are unavailable.');
    expect(sheetEn).not.toContain('claude-historical-sentinel');

    const sheetZh = renderSheet(snapshot!, 'zh', 'trace');
    expect(sheetZh).toContain('实时网关追踪 (--)');
    expect(sheetZh).toContain('路由追踪接口当前降级，暂无法获取实时追踪记录。');
    expect(sheetZh).not.toContain('claude-historical-sentinel');
  });
});

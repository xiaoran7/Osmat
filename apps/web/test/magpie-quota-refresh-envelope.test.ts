/**
 * Behavioral regression tests for Magpie quota refresh JSON envelope validation
 * and store state preservation on HTTP 200 soft-failure responses.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MagpieDashboardSnapshot, MagpieQuotaCard, PublicMagpiePluginConfig } from '@osmat/protocol';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: (() => void) | void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

import * as magpiePluginClient from '../src/lib/magpiePluginClient';
import {
  DEFAULT_MAGPIE_PUBLIC_CONFIG,
  refreshMagpieQuotasRemote,
} from '../src/lib/magpiePluginClient';
import { useMagpiePluginStore } from '../src/state/useMagpiePluginStore';

function createHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateIdx: 0, refIdx: 0, effectIdx: 0 };
}

function cleanupAllEffects(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff?.cleanup) {
      eff.cleanup();
      eff.cleanup = undefined;
    }
  }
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

function makeDashboard(overrides: Partial<MagpieDashboardSnapshot> = {}): MagpieDashboardSnapshot {
  return {
    ok: true,
    configured: true,
    enabled: true,
    probedAt: '2026-12-28T08:00:00.000Z',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    heldKeyMode: false,
    degradedEndpoints: ['quotas'],
    hello: { ok: true, service: 'magpie', version: '2.11.7' },
    statusline: { ok: true, text: '65% · $0.42', compact: '65% · $0.42' },
    limit: null,
    quotas: { ok: true, cards: [] },
    accounts: [],
    usage: null,
    recentRequests: [],
    concurrency: null,
    trace: [],
    mcpServers: [],
    ...overrides,
  };
}

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  if (harnessBox.current) cleanupAllEffects(harnessBox.current);
  harnessBox.current = null;
  vi.restoreAllMocks();
});

function mockJsonResponse(body: unknown, status = 200) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
}

describe('refreshMagpieQuotasRemote envelope validation', () => {
  it('returns null for HTTP 200 soft-failure envelopes with ok: false', async () => {
    mockJsonResponse({ ok: false, error: 'quota_upstream_timeout' }, 200);
    expect(await refreshMagpieQuotasRemote()).toBeNull();

    mockJsonResponse({ ok: false, error: 'quota_upstream_timeout', cards: [] }, 200);
    expect(await refreshMagpieQuotasRemote()).toBeNull();
  });

  it('returns null for malformed HTTP 200 objects lacking array cards or data fields', async () => {
    mockJsonResponse({ error: 'unexpected_gateway_error' }, 200);
    expect(await refreshMagpieQuotasRemote()).toBeNull();

    mockJsonResponse({}, 200);
    expect(await refreshMagpieQuotasRemote()).toBeNull();

    mockJsonResponse({ ok: true, cards: null }, 200);
    expect(await refreshMagpieQuotasRemote()).toBeNull();

    mockJsonResponse('unexpected_string', 200);
    expect(await refreshMagpieQuotasRemote()).toBeNull();
  });

  it('returns empty array for legitimate empty quota lists', async () => {
    mockJsonResponse([], 200);
    expect(await refreshMagpieQuotasRemote()).toEqual([]);

    mockJsonResponse({ ok: true, cards: [] }, 200);
    expect(await refreshMagpieQuotasRemote()).toEqual([]);

    mockJsonResponse({ data: [] }, 200);
    expect(await refreshMagpieQuotasRemote()).toEqual([]);
  });

  it('normalizes non-empty quota card payloads across supported shapes', async () => {
    mockJsonResponse(
      {
        ok: true,
        cards: [
          {
            id: 'card-claude',
            provider: 'anthropic',
            label: 'Claude Pro',
            usedPct: 35,
            windows: [{ label: '5h', usedPct: 35, remainingPct: 65 }],
          },
        ],
      },
      200,
    );
    const fromCards = await refreshMagpieQuotasRemote();
    expect(fromCards).toHaveLength(1);
    expect(fromCards?.[0]?.id).toBe('card-claude');
    expect(fromCards?.[0]?.provider).toBe('anthropic');
    expect(fromCards?.[0]?.remainingPct).toBe(65);

    mockJsonResponse(
      {
        data: [
          {
            id: 'card-openai',
            provider: 'openai',
            label: 'OpenAI Team',
            remainingPct: 80,
          },
        ],
      },
      200,
    );
    const fromData = await refreshMagpieQuotasRemote();
    expect(fromData).toHaveLength(1);
    expect(fromData?.[0]?.id).toBe('card-openai');
    expect(fromData?.[0]?.remainingPct).toBe(80);
  });
});

describe('useMagpiePluginStore.refreshQuotas soft-failure preservation', () => {
  it('preserves cached quota cards, keeps quotas in degradedEndpoints, and shows failure toast on HTTP 200 { ok: false }', async () => {
    const h = createHarness();
    harnessBox.current = h;

    const cachedCard: MagpieQuotaCard = {
      id: 'cached-card-1',
      provider: 'anthropic',
      label: 'Claude Cached',
      usedPct: 40,
      remainingPct: 60,
      windows: [],
    };
    const toasts: string[] = [];

    vi.spyOn(magpiePluginClient, 'fetchMagpiePluginConfig').mockResolvedValue(makeConfig());
    vi.spyOn(magpiePluginClient, 'fetchMagpieDashboard').mockResolvedValue(
      makeDashboard({
        degradedEndpoints: ['quotas', 'trace'],
        quotas: { ok: true, updatedAt: '2026-12-28T07:00:00.000Z', cards: [cachedCard] },
      }),
    );

    const renderStore = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return useMagpiePluginStore({
        connectionMode: 'hub-local',
        primaryBaseUrl: 'http://127.0.0.1:3425',
        onToast: (msg) => toasts.push(msg),
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();
    await store.refreshDashboard('24h');
    store = renderStore();

    expect(store.dashboard?.quotas?.cards).toEqual([cachedCard]);
    expect(store.dashboard?.degradedEndpoints).toEqual(['quotas', 'trace']);

    mockJsonResponse({ ok: false, error: 'quota_upstream_timeout' }, 200);
    await store.refreshQuotas();
    store = renderStore();

    expect(store.dashboard?.quotas?.cards).toEqual([cachedCard]);
    expect(store.dashboard?.degradedEndpoints).toEqual(['quotas', 'trace']);
    expect(toasts).toEqual(['刷新配额失败（若当前为受限 Caller Key，仅支持查看个人额度）']);

    mockJsonResponse({ ok: true, cards: [] }, 200);
    await store.refreshQuotas();
    store = renderStore();

    expect(store.dashboard?.quotas?.cards).toEqual([]);
    expect(store.dashboard?.degradedEndpoints).toEqual(['trace']);
    expect(toasts).toEqual([
      '刷新配额失败（若当前为受限 Caller Key，仅支持查看个人额度）',
      '已刷新 Magpie 配额快照',
    ]);
  });
});

/**
 * Osmat v2.5.0 — AgentHub-Style Module SWR Cache & Low-Priority Background Preloader (`agenthubInsightsCache.ts`).
 * Mirrors AgentHub v2.8.37 `remote-insights-client.ts`:
 * - 60s fresh cache + 10m stale-while-revalidate + single-flight request coalescing
 * - Low-priority background preload (`preloadRemoteUsageSummary`) triggered on online runners
 * - Zero-wait cache hydration when switching to AgentHub Insights or changing period back
 * Author: Tanner
 */
import {
  fetchRemotePlugins,
  fetchRemoteRunnerCapabilities,
  fetchRemoteRunnerUsage,
  fetchRemoteUsageSummary,
  type RemoteCapabilitiesResponse,
  type RemotePluginsResponse,
  type RemoteRunnerUsageResponse,
  type RemoteUsageSummaryResponse,
  type UsagePeriod,
} from './agenthubRemoteClient';

export interface InsightsApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  errorCode?: string;
  errorMessage?: string;
}

interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
}

const FRESH_TTL_MS = 60_000;
const STALE_MAX_MS = 10 * 60_000;

const summaryCache = new Map<UsagePeriod, CacheEntry<RemoteUsageSummaryResponse>>();
const runnerUsageCache = new Map<string, CacheEntry<RemoteRunnerUsageResponse>>();
const capsCache = new Map<string, CacheEntry<RemoteCapabilitiesResponse>>();
const pluginsCache = new Map<string, CacheEntry<RemotePluginsResponse>>();
const inFlight = new Map<string, Promise<InsightsApiResult<unknown>>>();

function readCache<T>(map: Map<string, CacheEntry<T>>, key: string): { data: T; fresh: boolean } | null {
  const hit = map.get(key);
  if (!hit) return null;
  const age = Date.now() - hit.fetchedAt;
  if (age > STALE_MAX_MS) {
    map.delete(key);
    return null;
  }
  return { data: hit.data, fresh: age <= FRESH_TTL_MS };
}

function coalesce<T>(key: string, run: () => Promise<InsightsApiResult<T>>): Promise<InsightsApiResult<T>> {
  const existing = inFlight.get(key) as Promise<InsightsApiResult<T>> | undefined;
  if (existing) return existing;
  const p = run().finally(() => {
    if (inFlight.get(key) === p) inFlight.delete(key);
  });
  inFlight.set(key, p as Promise<InsightsApiResult<unknown>>);
  return p;
}

export function getCachedUsageSummary(period: UsagePeriod): RemoteUsageSummaryResponse | null {
  return readCache(summaryCache as unknown as Map<string, CacheEntry<RemoteUsageSummaryResponse>>, period)?.data ?? null;
}

export function getCachedRunnerUsage(runnerId: string, period: UsagePeriod): RemoteRunnerUsageResponse | null {
  return readCache(runnerUsageCache, `${runnerId}::${period}`)?.data ?? null;
}

export function getCachedRunnerCapabilities(runnerId: string): RemoteCapabilitiesResponse | null {
  return readCache(capsCache, runnerId)?.data ?? null;
}

export function getCachedRemotePlugins(runnerId?: string): RemotePluginsResponse | null {
  return readCache(pluginsCache, runnerId || '__all__')?.data ?? null;
}

export async function fetchCachedUsageSummary(
  period: UsagePeriod,
  force = false,
): Promise<InsightsApiResult<RemoteUsageSummaryResponse>> {
  if (!force) {
    const hit = readCache(summaryCache as unknown as Map<string, CacheEntry<RemoteUsageSummaryResponse>>, period);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data };
  }
  return coalesce(`summary:${period}:${force ? '1' : '0'}`, async () => {
    const res = await fetchRemoteUsageSummary(period, force);
    if (res.ok && res.data) {
      summaryCache.set(period, { data: res.data, fetchedAt: Date.now() });
    }
    return res;
  });
}

export async function fetchCachedRunnerUsage(
  runnerId: string,
  period: UsagePeriod,
  force = false,
): Promise<InsightsApiResult<RemoteRunnerUsageResponse>> {
  const key = `${runnerId}::${period}`;
  if (!force) {
    const hit = readCache(runnerUsageCache, key);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data };
  }
  return coalesce(`runnerUsage:${key}:${force ? '1' : '0'}`, async () => {
    const res = await fetchRemoteRunnerUsage(runnerId, period, force);
    if (res.ok && res.data) {
      runnerUsageCache.set(key, { data: res.data, fetchedAt: Date.now() });
    }
    return res;
  });
}

export async function fetchCachedRunnerCapabilities(
  runnerId: string,
  force = false,
): Promise<InsightsApiResult<RemoteCapabilitiesResponse>> {
  if (!force) {
    const hit = readCache(capsCache, runnerId);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data };
  }
  return coalesce(`caps:${runnerId}:${force ? '1' : '0'}`, async () => {
    const res = await fetchRemoteRunnerCapabilities(runnerId, force);
    if (res.ok && res.data) {
      capsCache.set(runnerId, { data: res.data, fetchedAt: Date.now() });
    }
    return res;
  });
}

export async function fetchCachedRemotePlugins(
  runnerId?: string,
  force = false,
): Promise<InsightsApiResult<RemotePluginsResponse>> {
  const key = runnerId || '__all__';
  if (!force) {
    const hit = readCache(pluginsCache, key);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data };
  }
  return coalesce(`plugins:${key}:${force ? '1' : '0'}`, async () => {
    const res = await fetchRemotePlugins(runnerId);
    if (res.ok && res.data) {
      pluginsCache.set(key, { data: res.data, fetchedAt: Date.now() });
    }
    return res;
  });
}

/**
 * Speculatively warms usage summary in the background (AgentHub v2.8.37 pattern)
 * so switching to Insights is instant with zero spinner stall.
 */
export function preloadRemoteUsageSummary(period: UsagePeriod = '7d'): void {
  const hit = readCache(summaryCache as unknown as Map<string, CacheEntry<RemoteUsageSummaryResponse>>, period);
  if (hit?.fresh) return;
  void fetchCachedUsageSummary(period, false).catch(() => { /* silent background warm */ });
}

export function clearAgentHubInsightsCache(): void {
  summaryCache.clear();
  runnerUsageCache.clear();
  capsCache.clear();
  pluginsCache.clear();
  inFlight.clear();
}

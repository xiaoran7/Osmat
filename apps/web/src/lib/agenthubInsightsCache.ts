/**
 * Osmat v2.5.0 — AgentHub-Style Module SWR Cache & Low-Priority Background Preloader (`agenthubInsightsCache.ts`).
 * Mirrors AgentHub v2.8.37 `remote-insights-client.ts`:
 * - 60s fresh cache + 10m stale-while-revalidate + single-flight request coalescing
 * - Monotonic per-key generations + cacheEpoch so slow non-force or pre-clear requests never overwrite newer data
 * - Low-priority background preload (`preloadRemoteUsageSummary`) triggered on online runners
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
  fetchedAt?: number;
  fresh?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface CachedInsightsMeta<T> {
  data: T;
  fetchedAt: number;
  fresh: boolean;
}

interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
}

export const INSIGHTS_FRESH_TTL_MS = 60_000;
const STALE_MAX_MS = 10 * 60_000;

const summaryCache = new Map<UsagePeriod, CacheEntry<RemoteUsageSummaryResponse>>();
const runnerUsageCache = new Map<string, CacheEntry<RemoteRunnerUsageResponse>>();
const capsCache = new Map<string, CacheEntry<RemoteCapabilitiesResponse>>();
const pluginsCache = new Map<string, CacheEntry<RemotePluginsResponse>>();
const inFlight = new Map<string, Promise<InsightsApiResult<unknown>>>();
const nextGeneration = new Map<string, number>();
const committedGeneration = new Map<string, number>();
let cacheEpoch = 0;

function readCache<T>(map: Map<string, CacheEntry<T>>, key: string): CachedInsightsMeta<T> | null {
  const hit = map.get(key);
  if (!hit) return null;
  const age = Date.now() - hit.fetchedAt;
  if (age > STALE_MAX_MS) {
    map.delete(key);
    return null;
  }
  return { data: hit.data, fetchedAt: hit.fetchedAt, fresh: age <= INSIGHTS_FRESH_TTL_MS };
}

function allocateGeneration(logicalKey: string): { epoch: number; gen: number } {
  const gen = (nextGeneration.get(logicalKey) ?? 0) + 1;
  nextGeneration.set(logicalKey, gen);
  return { epoch: cacheEpoch, gen };
}

function commitIfLatest<T>(
  logicalKey: string,
  token: { epoch: number; gen: number },
  map: Map<string, CacheEntry<T>>,
  cacheKey: string,
  res: InsightsApiResult<T>,
): InsightsApiResult<T> {
  if (!res.ok || !res.data) return { ...res, fresh: false };
  const latestCommitted = committedGeneration.get(logicalKey) ?? 0;
  if (token.epoch !== cacheEpoch || token.gen < latestCommitted) {
    return { ...res, fresh: false };
  }
  const fetchedAt = Date.now();
  committedGeneration.set(logicalKey, token.gen);
  map.set(cacheKey, { data: res.data, fetchedAt });
  return { ...res, fetchedAt, fresh: true };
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

export function getCachedUsageSummaryMeta(period: UsagePeriod): CachedInsightsMeta<RemoteUsageSummaryResponse> | null {
  return readCache(summaryCache as unknown as Map<string, CacheEntry<RemoteUsageSummaryResponse>>, period);
}

export function getCachedRunnerUsageMeta(runnerId: string, period: UsagePeriod): CachedInsightsMeta<RemoteRunnerUsageResponse> | null {
  return readCache(runnerUsageCache, `${runnerId}::${period}`);
}

export function getCachedRunnerCapabilitiesMeta(runnerId: string): CachedInsightsMeta<RemoteCapabilitiesResponse> | null {
  return readCache(capsCache, runnerId);
}

export function getCachedRemotePluginsMeta(runnerId?: string): CachedInsightsMeta<RemotePluginsResponse> | null {
  return readCache(pluginsCache, runnerId || '__all__');
}

export function getCachedUsageSummary(period: UsagePeriod): RemoteUsageSummaryResponse | null {
  return getCachedUsageSummaryMeta(period)?.data ?? null;
}

export function getCachedRunnerUsage(runnerId: string, period: UsagePeriod): RemoteRunnerUsageResponse | null {
  return getCachedRunnerUsageMeta(runnerId, period)?.data ?? null;
}

export function getCachedRunnerCapabilities(runnerId: string): RemoteCapabilitiesResponse | null {
  return getCachedRunnerCapabilitiesMeta(runnerId)?.data ?? null;
}

export function getCachedRemotePlugins(runnerId?: string): RemotePluginsResponse | null {
  return getCachedRemotePluginsMeta(runnerId)?.data ?? null;
}

export async function fetchCachedUsageSummary(
  period: UsagePeriod,
  force = false,
): Promise<InsightsApiResult<RemoteUsageSummaryResponse>> {
  const summaryMap = summaryCache as unknown as Map<string, CacheEntry<RemoteUsageSummaryResponse>>;
  if (!force) {
    const hit = readCache(summaryMap, period);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `summary:${period}`;
  return coalesce(`${logicalKey}:${force ? '1' : '0'}`, async () => {
    const token = allocateGeneration(logicalKey);
    const res = await fetchRemoteUsageSummary(period, force);
    return commitIfLatest(logicalKey, token, summaryMap, period, res);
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
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `runnerUsage:${key}`;
  return coalesce(`${logicalKey}:${force ? '1' : '0'}`, async () => {
    const token = allocateGeneration(logicalKey);
    const res = await fetchRemoteRunnerUsage(runnerId, period, force);
    return commitIfLatest(logicalKey, token, runnerUsageCache, key, res);
  });
}

export async function fetchCachedRunnerCapabilities(
  runnerId: string,
  force = false,
): Promise<InsightsApiResult<RemoteCapabilitiesResponse>> {
  if (!force) {
    const hit = readCache(capsCache, runnerId);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `caps:${runnerId}`;
  return coalesce(`${logicalKey}:${force ? '1' : '0'}`, async () => {
    const token = allocateGeneration(logicalKey);
    const res = await fetchRemoteRunnerCapabilities(runnerId, force);
    return commitIfLatest(logicalKey, token, capsCache, runnerId, res);
  });
}

export async function fetchCachedRemotePlugins(
  runnerId?: string,
  force = false,
): Promise<InsightsApiResult<RemotePluginsResponse>> {
  const key = runnerId || '__all__';
  if (!force) {
    const hit = readCache(pluginsCache, key);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `plugins:${key}`;
  return coalesce(`${logicalKey}:${force ? '1' : '0'}`, async () => {
    const token = allocateGeneration(logicalKey);
    const res = await fetchRemotePlugins(runnerId, force);
    return commitIfLatest(logicalKey, token, pluginsCache, key, res);
  });
}

/**
 * Speculatively warms usage summary in the background (AgentHub v2.8.37 pattern)
 * so switching to Insights is instant with zero spinner stall.
 */
export function preloadRemoteUsageSummary(period: UsagePeriod = '7d'): void {
  const hit = getCachedUsageSummaryMeta(period);
  if (hit?.fresh) return;
  void fetchCachedUsageSummary(period, false).catch(() => { /* silent background warm */ });
}

export function clearAgentHubInsightsCache(): void {
  cacheEpoch += 1;
  summaryCache.clear();
  runnerUsageCache.clear();
  capsCache.clear();
  pluginsCache.clear();
  inFlight.clear();
  nextGeneration.clear();
  committedGeneration.clear();
}

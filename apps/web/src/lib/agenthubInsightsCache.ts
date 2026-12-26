/**
 * Osmat v2.5.0 — AgentHub-Style Module SWR Cache & Low-Priority Background Preloader (`agenthubInsightsCache.ts`).
 * Mirrors AgentHub v2.8.37 `remote-insights-client.ts`:
 * - 60s fresh cache + 10m stale-while-revalidate + single-flight request coalescing
 * - Monotonic per-key generations + cacheEpoch so slow non-force or pre-clear requests never overwrite newer data
 * - Low-priority background preload (`preloadRemoteUsageSummary`) triggered on online runners
 * Author: Tanner
 */
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';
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
  superseded?: boolean;
  aborted?: boolean;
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

interface InFlightEntry<T> {
  promise: Promise<InsightsApiResult<T>>;
  controller: AbortController;
  subscribers: number;
  invalidated: boolean;
}

export const INSIGHTS_FRESH_TTL_MS = 60_000;
const STALE_MAX_MS = 10 * 60_000;

const summaryCache = new Map<UsagePeriod, CacheEntry<RemoteUsageSummaryResponse>>();
const runnerUsageCache = new Map<string, CacheEntry<RemoteRunnerUsageResponse>>();
const capsCache = new Map<string, CacheEntry<RemoteCapabilitiesResponse>>();
const pluginsCache = new Map<string, CacheEntry<RemotePluginsResponse>>();
const inFlight = new Map<string, InFlightEntry<unknown>>();
const nextGeneration = new Map<string, number>();
const committedGeneration = new Map<string, number>();
let cacheEpoch = 0;

function supersededResult<T>(): InsightsApiResult<T> {
  return { ok: false, status: 0, data: null, fresh: false, superseded: true, errorCode: 'SUPERSEDED' };
}

function abortedResult<T>(): InsightsApiResult<T> {
  return { ok: false, status: 0, data: null, fresh: false, aborted: true, errorCode: 'ABORTED' };
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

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
    return supersededResult<T>();
  }
  const fetchedAt = Date.now();
  committedGeneration.set(logicalKey, token.gen);
  map.set(cacheKey, { data: res.data, fetchedAt });
  return { ...res, fetchedAt, fresh: true };
}

function coalesce<T>(
  key: string,
  run: (signal: AbortSignal) => Promise<InsightsApiResult<T>>,
  signal?: AbortSignal,
): Promise<InsightsApiResult<T>> {
  if (signal?.aborted) return Promise.resolve(abortedResult<T>());

  let entry = inFlight.get(key) as InFlightEntry<T> | undefined;
  if (entry) {
    entry.subscribers += 1;
  } else {
    const controller = new AbortController();
    const created: InFlightEntry<T> = {
      promise: null as unknown as Promise<InsightsApiResult<T>>,
      controller,
      subscribers: 1,
      invalidated: false,
    };
    created.promise = run(controller.signal)
      .catch((err): InsightsApiResult<T> => {
        if (created.invalidated) return supersededResult<T>();
        if (controller.signal.aborted || isAbortError(err)) return abortedResult<T>();
        throw err;
      })
      .finally(() => {
        if (inFlight.get(key) === created) inFlight.delete(key);
      });
    inFlight.set(key, created as InFlightEntry<unknown>);
    entry = created;
  }

  if (!signal) {
    return entry.promise.finally(() => {
      entry.subscribers = Math.max(0, entry.subscribers - 1);
    });
  }

  return new Promise<InsightsApiResult<T>>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0 && !entry.controller.signal.aborted) {
        if (inFlight.get(key) === entry) inFlight.delete(key);
        entry.controller.abort();
      }
      resolve(abortedResult<T>());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        reject(err);
      },
    );
  });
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
  signal?: AbortSignal,
): Promise<InsightsApiResult<RemoteUsageSummaryResponse>> {
  if (signal?.aborted) return abortedResult<RemoteUsageSummaryResponse>();
  const summaryMap = summaryCache as unknown as Map<string, CacheEntry<RemoteUsageSummaryResponse>>;
  if (!force) {
    const hit = readCache(summaryMap, period);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `summary:${period}`;
  return coalesce(
    `${logicalKey}:${force ? '1' : '0'}`,
    async (upstreamSignal) => {
      const token = allocateGeneration(logicalKey);
      const res = await fetchRemoteUsageSummary(period, force, upstreamSignal);
      return commitIfLatest(logicalKey, token, summaryMap, period, res);
    },
    signal,
  );
}

export async function fetchCachedRunnerUsage(
  runnerId: string,
  period: UsagePeriod,
  force = false,
  signal?: AbortSignal,
): Promise<InsightsApiResult<RemoteRunnerUsageResponse>> {
  if (signal?.aborted) return abortedResult<RemoteRunnerUsageResponse>();
  const key = `${runnerId}::${period}`;
  if (!force) {
    const hit = readCache(runnerUsageCache, key);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `runnerUsage:${key}`;
  return coalesce(
    `${logicalKey}:${force ? '1' : '0'}`,
    async (upstreamSignal) => {
      const token = allocateGeneration(logicalKey);
      const res = await fetchRemoteRunnerUsage(runnerId, period, force, upstreamSignal);
      return commitIfLatest(logicalKey, token, runnerUsageCache, key, res);
    },
    signal,
  );
}

export async function fetchCachedRunnerCapabilities(
  runnerId: string,
  force = false,
  signal?: AbortSignal,
): Promise<InsightsApiResult<RemoteCapabilitiesResponse>> {
  if (signal?.aborted) return abortedResult<RemoteCapabilitiesResponse>();
  if (!force) {
    const hit = readCache(capsCache, runnerId);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `caps:${runnerId}`;
  return coalesce(
    `${logicalKey}:${force ? '1' : '0'}`,
    async (upstreamSignal) => {
      const token = allocateGeneration(logicalKey);
      const res = await fetchRemoteRunnerCapabilities(runnerId, force, upstreamSignal);
      return commitIfLatest(logicalKey, token, capsCache, runnerId, res);
    },
    signal,
  );
}

export async function fetchCachedRemotePlugins(
  runnerId?: string,
  force = false,
  signal?: AbortSignal,
): Promise<InsightsApiResult<RemotePluginsResponse>> {
  if (signal?.aborted) return abortedResult<RemotePluginsResponse>();
  const key = runnerId || '__all__';
  if (!force) {
    const hit = readCache(pluginsCache, key);
    if (hit?.fresh) return { ok: true, status: 200, data: hit.data, fetchedAt: hit.fetchedAt, fresh: true };
  }
  const logicalKey = `plugins:${key}`;
  return coalesce(
    `${logicalKey}:${force ? '1' : '0'}`,
    async (upstreamSignal) => {
      const token = allocateGeneration(logicalKey);
      const res = await fetchRemotePlugins(runnerId, force, upstreamSignal);
      return commitIfLatest(logicalKey, token, pluginsCache, key, res);
    },
    signal,
  );
}

export function invalidateRemotePluginsCache(runnerId?: string): void {
  const scoped = Boolean(runnerId);
  const pluginLogicalKeys = new Set<string>(['plugins:__all__']);
  if (scoped) {
    pluginLogicalKeys.add(`plugins:${runnerId}`);
  } else {
    for (const cacheKey of pluginsCache.keys()) {
      pluginLogicalKeys.add(`plugins:${cacheKey}`);
    }
    for (const key of nextGeneration.keys()) {
      if (key.startsWith('plugins:')) pluginLogicalKeys.add(key);
    }
    for (const key of committedGeneration.keys()) {
      if (key.startsWith('plugins:')) pluginLogicalKeys.add(key);
    }
  }
  const toAbort: InFlightEntry<unknown>[] = [];
  for (const [flightKey, entry] of [...inFlight.entries()]) {
    if (!flightKey.startsWith('plugins:')) continue;
    const logicalKey = flightKey.replace(/:[01]$/, '');
    if (scoped && !pluginLogicalKeys.has(logicalKey)) continue;
    pluginLogicalKeys.add(logicalKey);
    entry.invalidated = true;
    inFlight.delete(flightKey);
    toAbort.push(entry);
  }
  if (scoped) {
    pluginsCache.delete('__all__');
    pluginsCache.delete(runnerId!);
  } else {
    pluginsCache.clear();
  }
  for (const logicalKey of pluginLogicalKeys) {
    const next = Math.max(nextGeneration.get(logicalKey) ?? 0, committedGeneration.get(logicalKey) ?? 0) + 1;
    nextGeneration.set(logicalKey, next);
    committedGeneration.set(logicalKey, next);
  }
  for (const entry of toAbort) {
    if (!entry.controller.signal.aborted) entry.controller.abort();
  }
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
  const entries = [...inFlight.values()];
  inFlight.clear();
  nextGeneration.clear();
  committedGeneration.clear();
  for (const entry of entries) {
    entry.invalidated = true;
    if (!entry.controller.signal.aborted) entry.controller.abort();
  }
}

registerPlatformTenantCacheResetHook(clearAgentHubInsightsCache);

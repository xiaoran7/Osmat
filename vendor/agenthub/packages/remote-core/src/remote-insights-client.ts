import type {
  RemoteRunnerCapabilitiesResponse,
  RemoteRunnerUsageResponse,
  RemoteUsageSummaryResponse,
  UsagePeriod,
} from "./protocol.js";
import type { RemoteRequest } from "./remote-types.js";

const USAGE_INDEX_RETRY_DELAYS_MS = [
  1_000,
  2_000,
  4_000,
  8_000,
  ...Array<number>(23).fill(15_000),
];

async function awaitUsageIndex<T>(
  fetch: (force: boolean) => Promise<T>,
  force: boolean,
  signal?: AbortSignal,
  onIndexing?: () => void,
  isIndexing: (result: T) => boolean = () => false,
): Promise<T> {
  let refresh = force;
  for (const waitMs of USAGE_INDEX_RETRY_DELAYS_MS) {
    signal?.throwIfAborted();
    try {
      const result = await fetch(refresh);
      if (!isIndexing(result)) return result;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "usage_indexing") {
        throw error;
      }
    }
    refresh = false;
    signal?.throwIfAborted();
    onIndexing?.();
    await new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, waitMs);
      function abort() {
        clearTimeout(timer);
        reject(signal?.reason);
      }
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  signal?.throwIfAborted();
  return fetch(refresh);
}

export const USAGE_PERIOD_OPTIONS: ReadonlyArray<{
  value: UsagePeriod;
  label: string;
}> = [
  { value: "today", label: "今日" },
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" },
  { value: "all", label: "全部" },
];

const USAGE_SUMMARY_CACHE_TTL_MS = 60_000;
const usageSummaryCache = new Map<
  UsagePeriod,
  { data: RemoteUsageSummaryResponse; fetchedAt: number }
>();
const usagePreloadInFlight = new Set<UsagePeriod>();

export function shouldWaitForSummaryIndex(
  summary: RemoteUsageSummaryResponse,
): boolean {
  return (
    summary.runners.every((runner) => !runner.usage) &&
    summary.runners.some(
      (runner) =>
        runner.online &&
        !runner.usage &&
        runner.stale_reason === "usage_indexing",
    )
  );
}

export function getCachedUsageSummary(
  period: UsagePeriod,
): RemoteUsageSummaryResponse | undefined {
  return usageSummaryCache.get(period)?.data;
}

export function isCachedUsageSummaryFresh(
  period: UsagePeriod,
  nowMs = Date.now(),
): boolean {
  const entry = usageSummaryCache.get(period);
  return (
    entry !== undefined && nowMs - entry.fetchedAt < USAGE_SUMMARY_CACHE_TTL_MS
  );
}

export function clearUsageSummaryCache(): void {
  usageSummaryCache.clear();
  usagePreloadInFlight.clear();
}

export function preloadUsageSummary(
  request: RemoteRequest,
  periods: readonly UsagePeriod[] = ["7d", "today"],
): void {
  for (const period of periods) {
    if (isCachedUsageSummaryFresh(period) || usagePreloadInFlight.has(period)) {
      continue;
    }
    usagePreloadInFlight.add(period);
    void request<RemoteUsageSummaryResponse>(
      `/usage/summary?period=${encodeURIComponent(period)}`,
      undefined,
      undefined,
      undefined,
      undefined,
      "low",
    )
      .then((summary) => {
        if (!shouldWaitForSummaryIndex(summary)) {
          usageSummaryCache.set(period, {
            data: summary,
            fetchedAt: Date.now(),
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        usagePreloadInFlight.delete(period);
      });
  }
}

export async function fetchUsageSummary(
  request: RemoteRequest,
  period: UsagePeriod,
  force = false,
  signal?: AbortSignal,
  onIndexing?: () => void,
): Promise<RemoteUsageSummaryResponse> {
  const data = await awaitUsageIndex(
    (refresh) =>
      request<RemoteUsageSummaryResponse>(
        `/usage/summary?period=${encodeURIComponent(period)}${refresh ? "&force=1" : ""}`,
        undefined,
        undefined,
        undefined,
        signal,
      ),
    force,
    signal,
    onIndexing,
    shouldWaitForSummaryIndex,
  );
  usageSummaryCache.set(period, { data, fetchedAt: Date.now() });
  return data;
}

export async function fetchRunnerUsage(
  request: RemoteRequest,
  runnerId: string,
  period: UsagePeriod,
  force = false,
  signal?: AbortSignal,
  onIndexing?: () => void,
): Promise<RemoteRunnerUsageResponse> {
  return awaitUsageIndex(
    (refresh) =>
      request<RemoteRunnerUsageResponse>(
        `/runners/${encodeURIComponent(runnerId)}/usage?period=${encodeURIComponent(period)}${refresh ? "&force=1" : ""}`,
        undefined,
        undefined,
        undefined,
        signal,
      ),
    force,
    signal,
    onIndexing,
  );
}

export async function fetchRunnerCapabilities(
  request: RemoteRequest,
  runnerId: string,
  force = false,
): Promise<RemoteRunnerCapabilitiesResponse> {
  const qs = new URLSearchParams();
  if (force) qs.set("force", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request<RemoteRunnerCapabilitiesResponse>(
    `/runners/${encodeURIComponent(runnerId)}/capabilities${suffix}`,
  );
}

export function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost < 100) return `$${cost.toFixed(2)}`;
  return `$${cost.toFixed(1)}`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function formatCacheHitRate(
  input: number,
  cacheRead: number,
  cacheWrite = 0,
): string {
  const safeIn = Number.isFinite(input) && input > 0 ? input : 0;
  const safeRead = Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : 0;
  const safeWrite =
    Number.isFinite(cacheWrite) && cacheWrite > 0 ? cacheWrite : 0;
  const prompt = safeIn + safeRead + safeWrite;
  if (prompt <= 0) return "0%";
  if (safeRead <= 0) return "0%";
  if (safeIn === 0 && safeWrite === 0) return "100%";
  const pct = (safeRead / prompt) * 100;
  if (pct >= 99.95) return "99.9%";
  if (pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

export function formatThroughputFloor(
  floorOut: number,
  floorMs: number,
): string {
  if (floorOut <= 0 || floorMs <= 0) return "--";
  const tps = floorOut / (floorMs / 1000);
  return `${tps >= 100 ? Math.round(tps) : tps.toFixed(1)} tok/s`;
}

export interface FormattedOutputSpeed {
  value: string;
  measured: boolean;
  label: string;
}

export function formatOutputSpeed(timing: {
  decode_out?: number;
  decode_ms?: number;
  decode_n?: number;
  floor_out?: number;
  floor_ms?: number;
  floor_n?: number;
}): FormattedOutputSpeed {
  const decOut = Number(timing.decode_out) || 0;
  const decMs = Number(timing.decode_ms) || 0;
  const decN = Number(timing.decode_n) || 0;
  const flOut = Number(timing.floor_out) || 0;
  const flMs = Number(timing.floor_ms) || 0;
  const flN = Number(timing.floor_n) || 0;
  const hasDec = decOut > 0 && decMs > 0;
  const hasFl = flOut > 0 && flMs > 0;
  if (hasDec && (!hasFl || decN >= flN)) {
    const tps = decOut / (decMs / 1000);
    return {
      value: `${tps >= 100 ? Math.round(tps) : tps.toFixed(1)} tok/s`,
      measured: true,
      label: "实测速度",
    };
  }
  if (hasFl) {
    return {
      value: `≥${formatThroughputFloor(flOut, flMs)}`,
      measured: false,
      label: "吞吐下限",
    };
  }
  return { value: "--", measured: false, label: "输出速度" };
}

export function formatSyncTimestamp(iso?: string): string {
  if (!iso) return "未知时间";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(parsed);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatSeriesBucketLabel(
  tsMs: number,
  period: UsagePeriod,
): string {
  if (!tsMs) return "";
  const d = new Date(tsMs);
  if (period === "today") {
    return `${String(d.getHours()).padStart(2, "0")}:00`;
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function staleReasonLabel(reason?: string): string {
  switch (reason) {
    case "runner_offline":
      return "电脑离线";
    case "runner_upgrade_required":
      return "Runner 版本较旧";
    case "insights_action_timeout":
      return "查询超时";
    case "usage_indexing":
      return "正在整理历史用量";
    default:
      return "缓存数据";
  }
}

/**
 * Real AgentHub Remote Insights Panel (`AgentHubInsightsPanel.tsx`).
 * Connects directly to `/v3/remote/usage/summary`, `/v3/remote/runners/:id/usage`,
 * `/v3/remote/runners/:id/capabilities`, and `/v3/remote/plugins` — zero mocks.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchCachedRemotePlugins,
  fetchCachedRunnerCapabilities,
  fetchCachedRunnerUsage,
  fetchCachedUsageSummary,
  getCachedRemotePluginsMeta,
  getCachedRunnerCapabilitiesMeta,
  getCachedRunnerUsageMeta,
  getCachedUsageSummaryMeta,
  INSIGHTS_FRESH_TTL_MS,
  invalidateRemotePluginsCache,
} from '../lib/agenthubInsightsCache';
import {
  formatInsightsCacheHitRate,
  formatOptionalCallsShort,
  formatOptionalCompactTokens,
  formatOptionalCount,
  formatOptionalErrors,
  formatOptionalUsd,
  pluginBusyKey,
} from '../lib/agenthubInsightsFormatting';
import { buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import {
  formatOutputSpeed,
  runRemotePluginAction,
  toggleRemotePlugin,
  type RemoteCapabilitiesResponse,
  type RemotePluginItem,
  type RemotePluginsResponse,
  type RemoteRunnerInfo,
  type RemoteUsageDigest,
  type RemoteUsageSummaryRunnerItem,
  type UsagePeriod,
} from '../lib/agenthubRemoteClient';
export { formatInsightsCacheHitRate, pluginBusyKey };
import '../i18n/registerAgentHubPanelMessages';
import { getMessages, useI18n, type OsmatLocale } from '../i18n/messages';
import { IconAlertFence, IconCheck, IconRefresh } from './Icons';
import {
  InsightsActivityHeatmap,
  InsightsTrendChart,
  MAX_HEATMAP_DAYS,
  MAX_TREND_BUCKETS,
} from './AgentHubInsightsCharts';
import { SegmentedControl } from './Primitives';
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT } from '../utils/experienceContinuity';

export interface InsightsOutputSpeedSummary {
  label: string;
  value: string;
  sub: string;
  measured: boolean;
}

export function resolveInsightsOutputSpeed(
  digest: RemoteUsageDigest,
  locale: OsmatLocale = 'zh',
): InsightsOutputSpeedSummary {
  const m = getMessages(locale);
  const speed = formatOutputSpeed(digest);
  const cacheSub = m.ahInsightsCacheRead(formatOptionalCompactTokens(digest.cache_read));
  if (speed.measured) {
    const ttftN = Number(digest.ttft_n) || 0;
    const ttftMs = Number(digest.ttft_ms) || 0;
    const ttftText = ttftN > 0 && ttftMs > 0 ? m.ahInsightsAvgTtft((ttftMs / ttftN / 1000).toFixed(1)) : '';
    return {
      label: m.ahInsightsMeasuredSpeed,
      value: speed.value,
      sub: `${ttftText}${cacheSub}`,
      measured: true,
    };
  }
  return {
    label: speed.label === '吞吐下限' ? m.ahInsightsThroughputFloor : (locale === 'en' ? m.ahInsightsOutputSpeed : speed.label),
    value: speed.value,
    sub: cacheSub,
    measured: false,
  };
}

export interface AgentHubInsightsPanelProps {
  endpointKey?: string;
  runners: ReadonlyArray<RemoteRunnerInfo>;
  verifiedLocalRunnerId?: string | null;
  onToast: (message: string) => void;
}

export type InsightsSubTab = 'usage' | 'capabilities' | 'plugins';

export function flattenRemotePlugins(payload: RemotePluginsResponse | null | undefined): RemotePluginItem[] {
  if (!payload) return [];
  const flat: RemotePluginItem[] = Array.isArray(payload.plugins) ? [...payload.plugins] : [];
  if (flat.length === 0 && Array.isArray(payload.runners)) {
    for (const r of payload.runners) {
      for (const p of r.plugins ?? []) {
        flat.push({ ...p, runner_id: p.runner_id ?? r.runner_id ?? r.id });
      }
    }
  }
  return flat;
}

export function formatInsightsFetchedAt(fetchedAt: number | null): string | null {
  if (fetchedAt === null || !Number.isFinite(fetchedAt)) return null;
  const d = new Date(fetchedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function AgentHubInsightsPanel({ endpointKey, runners, verifiedLocalRunnerId, onToast }: AgentHubInsightsPanelProps) {
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
  const [subTab, setSubTab] = useState<InsightsSubTab>('usage');
  const [period, setPeriod] = useState<UsagePeriod>('7d');
  const [scopeRunnerId, setScopeRunnerId] = useState<string>('all');
  const [rankBy, setRankBy] = useState<'model' | 'agent' | 'provider'>('model');
  const [metric, setMetric] = useState<'cost' | 'tokens' | 'calls'>('cost');

  const initialSummary = getCachedUsageSummaryMeta('7d', endpointKey);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [usageDigest, setUsageDigest] = useState<RemoteUsageDigest | null>(() => initialSummary?.data.aggregate ?? null);
  const [summaryRunners, setSummaryRunners] = useState<RemoteUsageSummaryRunnerItem[]>(() => initialSummary?.data.runners ?? []);
  const [caps, setCaps] = useState<RemoteCapabilitiesResponse | null>(null);
  const [plugins, setPlugins] = useState<RemotePluginItem[]>([]);
  const [pluginBusyId, setPluginBusyId] = useState<string | null>(null);
  const [lastFetchedAt, setLastFetchedAt] = useState<number | null>(() => initialSummary?.fetchedAt ?? null);
  const [isStale, setIsStale] = useState<boolean>(() => (initialSummary ? !initialSummary.fresh : false));
  const loadSeqRef = useRef<number>(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);
  const activeSubTabRef = useRef<InsightsSubTab>(subTab);
  const activeScopeRunnerIdRef = useRef<string>(scopeRunnerId);
  activeSubTabRef.current = subTab;
  activeScopeRunnerIdRef.current = scopeRunnerId;

  const scopeRunnerExists = useMemo(
    () => scopeRunnerId === 'all' || runners.some((r) => r.id === scopeRunnerId),
    [scopeRunnerId, runners],
  );

  const selectedCapRunner = useMemo(() => {
    if (scopeRunnerId !== 'all') return scopeRunnerId;
    return runners.find((r) => r.online)?.id ?? runners[0]?.id ?? '';
  }, [scopeRunnerId, runners]);

  const loadData = useCallback(async (force = false) => {
    if (!scopeRunnerExists) return;
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const { signal } = controller;
    // Hydrate immediately from SWR cache (AgentHub v2.8.37 zero-wait switching)
    let hadCached = false;
    let cachedFresh = false;
    let cachedFetchedAt: number | null = null;
    const markCached = (fetchedAt: number, fresh: boolean) => {
      setLastFetchedAt(fetchedAt);
      setIsStale(!fresh);
      hadCached = true;
      cachedFresh = fresh;
      cachedFetchedAt = fetchedAt;
    };
    if (subTab === 'usage') {
      if (scopeRunnerId === 'all') {
        const hit = getCachedUsageSummaryMeta(period, endpointKey);
        if (hit) {
          setUsageDigest(hit.data.aggregate);
          setSummaryRunners(Array.isArray(hit.data.runners) ? hit.data.runners : []);
          markCached(hit.fetchedAt, hit.fresh);
        }
      } else {
        const hit = getCachedRunnerUsageMeta(scopeRunnerId, period, endpointKey);
        if (hit) {
          setUsageDigest(hit.data.usage);
          setSummaryRunners([]);
          markCached(hit.fetchedAt, hit.fresh);
        }
      }
    } else if (subTab === 'capabilities' && selectedCapRunner) {
      const hit = getCachedRunnerCapabilitiesMeta(selectedCapRunner, endpointKey);
      if (hit) {
        setCaps(hit.data);
        markCached(hit.fetchedAt, hit.fresh);
      }
    } else if (subTab === 'plugins') {
      const hit = getCachedRemotePluginsMeta(scopeRunnerId === 'all' ? undefined : scopeRunnerId, endpointKey);
      if (hit) {
        setPlugins(flattenRemotePlugins(hit.data));
        markCached(hit.fetchedAt, hit.fresh);
      }
    }

    if (!hadCached) {
      setUsageDigest(null);
      setSummaryRunners([]);
      setCaps(null);
      setPlugins([]);
      setLastFetchedAt(null);
      setIsStale(false);
    }

    const handleFailure = (fallback: string, res: { errorMessage?: string; errorCode?: string }) => {
      setErrorMsg(res.errorMessage ?? res.errorCode ?? fallback);
      if (hadCached) {
        const expired = cachedFetchedAt !== null && Date.now() - cachedFetchedAt > INSIGHTS_FRESH_TTL_MS;
        setIsStale(!cachedFresh || expired);
      }
    };
    const markLoaded = (res: { fetchedAt?: number; fresh?: boolean }) => {
      if (typeof res.fetchedAt === 'number') setLastFetchedAt(res.fetchedAt);
      setIsStale(res.fresh === false);
    };

    if (!hadCached || force) setLoading(true);
    setErrorMsg('');
    try {
      if (subTab === 'usage' && scopeRunnerId === 'all') {
        const res = await fetchCachedUsageSummary(period, force, signal, endpointKey);
        if (seq !== loadSeqRef.current || signal.aborted || res.superseded || res.aborted) return;
        if (!res.ok || !res.data) return handleFailure(m.ahInsightsFetchSummaryErr, res);
        setUsageDigest(res.data.aggregate);
        setSummaryRunners(Array.isArray(res.data.runners) ? res.data.runners : []);
        markLoaded(res);
      } else if (subTab === 'usage') {
        const res = await fetchCachedRunnerUsage(scopeRunnerId, period, force, signal, endpointKey);
        if (seq !== loadSeqRef.current || signal.aborted || res.superseded || res.aborted) return;
        if (!res.ok || !res.data) return handleFailure(m.ahInsightsFetchRunnerUsageErr, res);
        setUsageDigest(res.data.usage);
        setSummaryRunners([]);
        markLoaded(res);
      } else if (subTab === 'capabilities') {
        if (!selectedCapRunner) {
          setErrorMsg(m.ahInsightsNoRunnerNode);
          setCaps(null);
          setLastFetchedAt(null);
          setIsStale(false);
          return;
        }
        const res = await fetchCachedRunnerCapabilities(selectedCapRunner, force, signal, endpointKey);
        if (seq !== loadSeqRef.current || signal.aborted || res.superseded || res.aborted) return;
        if (!res.ok || !res.data) return handleFailure(m.ahInsightsFetchCapsErr, res);
        setCaps(res.data);
        markLoaded(res);
      } else {
        const res = await fetchCachedRemotePlugins(scopeRunnerId === 'all' ? undefined : scopeRunnerId, force, signal, endpointKey);
        if (seq !== loadSeqRef.current || signal.aborted || res.superseded || res.aborted) return;
        if (!res.ok || !res.data) return handleFailure(m.ahInsightsFetchPluginsErr, res);
        setPlugins(flattenRemotePlugins(res.data));
        markLoaded(res);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current || signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
      const message = err instanceof Error && err.message.trim() ? err.message.trim() : m.ahInsightsFetchGenericErr;
      handleFailure(m.ahInsightsFetchFailedShort, { errorMessage: message });
    } finally {
      if (seq === loadSeqRef.current) {
        if (loadAbortRef.current === controller) loadAbortRef.current = null;
        setLoading(false);
      }
    }
  }, [endpointKey, subTab, period, scopeRunnerId, scopeRunnerExists, selectedCapRunner, m]);

  useEffect(() => {
    void loadData(false);
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [loadData]);

  useEffect(() => {
    const checkStale = () => {
      const expired = lastFetchedAt !== null && Date.now() - lastFetchedAt > INSIGHTS_FRESH_TTL_MS;
      if (expired) setIsStale(true);
      return isStale || expired;
    };
    const doc = typeof document !== 'undefined' ? document : null;
    const win = typeof window !== 'undefined' ? window : null;
    const handleResume = (fromOnline: boolean) => {
      if (doc && doc.visibilityState !== 'visible') return;
      const stale = checkStale();
      if ((stale || lastFetchedAt === null || errorMsg !== '') && !loading && (fromOnline || isBrowserOnline())) {
        void loadData(false);
      }
    };
    const onVisibilityChange = () => handleResume(false);
    const onOnline = () => handleResume(true);
    const onPowerResumed = () => handleResume(false);

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (lastFetchedAt !== null && !isStale) {
      const remainingMs = lastFetchedAt + INSIGHTS_FRESH_TTL_MS - Date.now();
      if (remainingMs < 0) {
        setIsStale(true);
      } else {
        timer = setTimeout(checkStale, remainingMs + 1);
      }
    }
    doc?.addEventListener?.('visibilitychange', onVisibilityChange);
    win?.addEventListener?.('online', onOnline);
    win?.addEventListener?.(OSMAT_POWER_RESUMED_EVENT, onPowerResumed);
    return () => {
      if (timer !== null) clearTimeout(timer);
      doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      win?.removeEventListener?.('online', onOnline);
      win?.removeEventListener?.(OSMAT_POWER_RESUMED_EVENT, onPowerResumed);
    };
  }, [lastFetchedAt, isStale, errorMsg, loading, loadData]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!scopeRunnerExists) {
      setScopeRunnerId('all');
    }
  }, [scopeRunnerExists]);

  const handleTogglePlugin = async (plugin: RemotePluginItem) => {
    const originScopeRunnerId = scopeRunnerId;
    const mutatedRunnerId = plugin.runner_id ?? (originScopeRunnerId !== 'all' ? originScopeRunnerId : undefined);
    setPluginBusyId(pluginBusyKey(plugin));
    try {
      const nextEnabled = plugin.enabled === false;
      const res = await toggleRemotePlugin(plugin.id, nextEnabled);
      if (res.ok) {
        invalidateRemotePluginsCache(mutatedRunnerId, endpointKey);
        if (mountedRef.current) {
          onToast(m.ahInsightsPluginToggled(plugin.label || plugin.name || plugin.id, nextEnabled));
        }
        if (mountedRef.current && activeSubTabRef.current === 'plugins' && activeScopeRunnerIdRef.current === originScopeRunnerId) {
          await loadData(true);
        }
      } else if (mountedRef.current) {
        onToast(res.errorMessage ?? m.ahInsightsPluginToggleErr);
      }
    } catch (err) {
      if (mountedRef.current) {
        const message = err instanceof Error && err.message.trim() ? err.message.trim() : m.ahInsightsPluginToggleErr;
        onToast(message);
      }
    } finally {
      if (mountedRef.current) setPluginBusyId(null);
    }
  };

  const handleRefreshRunnerPlugins = async () => {
    if (!selectedCapRunner) return;
    const originScopeRunnerId = scopeRunnerId;
    const mutatedRunnerId = selectedCapRunner;
    setPluginBusyId('__sync__');
    try {
      const res = await runRemotePluginAction(mutatedRunnerId, { action: 'refresh' });
      if (res.ok) {
        invalidateRemotePluginsCache(mutatedRunnerId, endpointKey);
        if (mountedRef.current) {
          onToast(m.ahInsightsPluginSynced);
        }
        if (mountedRef.current && activeSubTabRef.current === 'plugins' && activeScopeRunnerIdRef.current === originScopeRunnerId) {
          await loadData(true);
        }
      } else if (mountedRef.current) {
        onToast(res.errorMessage ?? m.ahInsightsPluginSyncErr);
      }
    } catch (err) {
      if (mountedRef.current) {
        const message = err instanceof Error && err.message.trim() ? err.message.trim() : m.ahInsightsPluginSyncErr;
        onToast(message);
      }
    } finally {
      if (mountedRef.current) setPluginBusyId(null);
    }
  };

  const metricValue = useCallback(
    (entry: { cost?: number; tokens?: number; calls?: number }) =>
      metric === 'cost' ? (entry.cost || 0) : metric === 'calls' ? (entry.calls || 0) : (entry.tokens || 0),
    [metric],
  );
  const seriesMaxVal = useMemo(
    () => Math.max(1e-9, ...(usageDigest?.series ?? []).slice(-MAX_TREND_BUCKETS).map((p) => metricValue(p))),
    [usageDigest?.series, metricValue],
  );
  const heatMaxTokens = useMemo(
    () => Math.max(1, ...(usageDigest?.heat ?? []).slice(-MAX_HEATMAP_DAYS).map((d) => d.tokens || 0)),
    [usageDigest?.heat],
  );
  const rankRows = useMemo(() => {
    const raw = usageDigest?.by?.[rankBy] ?? [];
    return [...raw].sort((a, b) => {
      const diff = metricValue(b) - metricValue(a);
      if (diff !== 0) return diff;
      return (b.tokens || 0) - (a.tokens || 0);
    });
  }, [usageDigest?.by, rankBy, metricValue]);
  const rankMaxVal = useMemo(
    () => Math.max(1e-9, ...rankRows.map((r) => metricValue(r))),
    [rankRows, metricValue],
  );

  const usageSpeed = useMemo(
    () => (usageDigest ? resolveInsightsOutputSpeed(usageDigest, locale) : null),
    [usageDigest, locale],
  );
  const runnerDisplayLabels = useMemo(
    () => buildRunnerDeviceLabelMap(runners, isEn, verifiedLocalRunnerId),
    [runners, isEn, verifiedLocalRunnerId],
  );
  const summaryRunnerDisplayLabels = useMemo(
    () => buildRunnerDeviceLabelMap(
      [...runners, ...summaryRunners.map((r) => ({ id: r.runner, deviceName: r.device_name }))],
      isEn,
      verifiedLocalRunnerId,
    ),
    [runners, summaryRunners, isEn, verifiedLocalRunnerId],
  );
  const capFallbackLabel = useMemo(() => {
    if (subTab !== 'capabilities' || scopeRunnerId !== 'all' || !selectedCapRunner) return null;
    return runnerDisplayLabels.get(selectedCapRunner) ?? selectedCapRunner;
  }, [subTab, scopeRunnerId, selectedCapRunner, runnerDisplayLabels]);
  const fetchedAtText = useMemo(() => formatInsightsFetchedAt(lastFetchedAt), [lastFetchedAt]);
  const showStaleBadge = lastFetchedAt !== null && isStale;
  const hasActiveData =
    subTab === 'usage' ? usageDigest !== null
    : subTab === 'capabilities' ? caps !== null
    : lastFetchedAt !== null || plugins.length > 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <SegmentedControl<InsightsSubTab>
          ariaLabel={m.ahInsightsSubTabsAria}
          compact
          value={subTab}
          onChange={setSubTab}
          options={[
            { value: 'usage', label: m.ahInsightsSubTabUsage },
            { value: 'capabilities', label: 'MCP / Skills' },
            { value: 'plugins', label: m.ahInsightsSubTabPlugins },
          ]}
        />
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {runners.length > 0 ? (
            <select
              aria-label={m.ahInsightsScopeAria}
              className="field-input"
              style={{ height: 32, padding: '0 10px', fontSize: 12.5, width: 'auto' }}
              value={scopeRunnerId}
              onChange={(e) => setScopeRunnerId(e.target.value)}
            >
              <option value="all">{m.ahInsightsScopeAll}</option>
              {runners.map((r) => (
                <option key={r.id} value={r.id}>
                  {(runnerDisplayLabels.get(r.id) ?? ((r.deviceName ?? '').trim() || r.id)) + (r.online ? m.ahInsightsRunnerOnline : m.ahInsightsRunnerOffline)}
                </option>
              ))}
            </select>
          ) : null}
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadData(true)}>
            <IconRefresh size={13} />
            <span>{loading ? m.ahSyncing : m.ahInsightsForceRefresh}</span>
          </button>
        </div>
      </div>

      {subTab === 'usage' ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ flex: '1 1 220px', minWidth: 0 }}>
            <SegmentedControl<UsagePeriod>
              ariaLabel={m.ahInsightsPeriodAria}
              compact
              value={period}
              onChange={setPeriod}
              options={[
                { value: 'today', label: m.ahInsightsPeriodToday },
                { value: '7d', label: m.ahInsightsPeriod7d },
                { value: '30d', label: m.ahInsightsPeriod30d },
                { value: 'all', label: m.ahInsightsPeriodAll },
              ]}
            />
          </div>
          <div style={{ flex: '0 1 210px', minWidth: 168 }}>
            <SegmentedControl<'cost' | 'tokens' | 'calls'>
              ariaLabel={m.ahInsightsMetricAria}
              compact
              value={metric}
              onChange={setMetric}
              options={[
                { value: 'cost', label: m.ahInsightsMetricCost },
                { value: 'tokens', label: 'Tokens' },
                { value: 'calls', label: m.ahInsightsMetricCalls },
              ]}
            />
          </div>
        </div>
      ) : null}

      {fetchedAtText || capFallbackLabel || (loading && hasActiveData) ? (
        <div
          aria-live="polite"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, minHeight: 20, fontSize: 12 }}
        >
          <span className="muted-text" style={{ minWidth: 0 }}>
            {capFallbackLabel ? m.ahInsightsDefaultWorkstation(capFallbackLabel) : ''}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {fetchedAtText ? <span className="muted-text tabular mono">{m.ahInsightsUpdatedAt(fetchedAtText)}</span> : null}
            {showStaleBadge ? <span className="pill pill-warn" style={{ fontWeight: 500 }}>{m.ahInsightsCacheStale}</span> : null}
            {loading && hasActiveData ? <span className="muted-text">{m.ahInsightsRefreshing}</span> : null}
          </span>
        </div>
      ) : null}

      {errorMsg && hasActiveData ? (
        <div
          role="alert"
          className="stat-tile"
          style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0, borderColor: 'var(--danger-border)' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: '1 1 200px', flexWrap: 'wrap' }}>
            <span className="pill pill-danger"><IconAlertFence size={12} /><span>{m.ahInsightsRefreshFailed}</span></span>
            <span className="muted-text mono" style={{ fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
              {m.ahInsightsShowingCached(errorMsg)}
            </span>
          </div>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadData(true)}>
            <IconRefresh size={12} />
            <span>{m.ahRetry}</span>
          </button>
        </div>
      ) : null}

      {errorMsg && !hasActiveData ? (
        <div className="stat-tile" role="alert" style={{ gap: 8, minWidth: 0, overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <span className="pill pill-danger"><IconAlertFence size={12} /><span>{m.ahInsightsLoadFailed}</span></span>
            <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadData(true)}>
              <IconRefresh size={12} />
              <span>{m.ahRetry}</span>
            </button>
          </div>
          <span className="muted-text mono" style={{ fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{errorMsg}</span>
        </div>
      ) : subTab === 'usage' ? (
        usageDigest ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* 4-Card KPI Matrix */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(136px, 1fr))', gap: 8 }}>
              <div className="stat-tile" style={{ gap: 4 }}>
                <span className="muted-text" style={{ fontSize: 11.5 }}>{m.ahInsightsKpiTotalTokens}</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>{formatOptionalCompactTokens(usageDigest.tokens)}</strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  {m.ahInsightsKpiInOut(formatOptionalCompactTokens(usageDigest.input), formatOptionalCompactTokens(usageDigest.output))}
                </span>
              </div>
              <div className="stat-tile" style={{ gap: 4 }}>
                <span className="muted-text" style={{ fontSize: 11.5 }}>{m.ahInsightsKpiEstCost}</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>{formatOptionalUsd(usageDigest.cost)}</strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  {formatOptionalErrors(usageDigest.errors, locale)}
                </span>
              </div>
              <div className="stat-tile" style={{ gap: 4 }}>
                <span className="muted-text" style={{ fontSize: 11.5 }}>{m.ahInsightsKpiCallsSessions}</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>
                  {formatOptionalCount(usageDigest.calls)} / {formatOptionalCount(usageDigest.sessions)}
                </strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  {m.ahInsightsKpiCacheHit(formatInsightsCacheHitRate(usageDigest.input, usageDigest.cache_read, usageDigest.cache_write, { digest: usageDigest }))}
                </span>
              </div>
              <div className="stat-tile" style={{ gap: 4 }}>
                <span className="muted-text" style={{ fontSize: 11.5 }}>{usageSpeed?.label ?? m.ahInsightsOutputSpeed}</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>
                  {usageSpeed?.value ?? '--'}
                </strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  {usageSpeed?.sub ?? m.ahInsightsCacheRead(formatOptionalCompactTokens(usageDigest.cache_read))}
                </span>
              </div>
            </div>

            {/* Trend Series Mini Bar Chart */}
            <InsightsTrendChart
              series={usageDigest.series}
              metric={metric}
              seriesMaxVal={seriesMaxVal}
              resetKey={`${endpointKey ?? ''}:${period}:${metric}:${scopeRunnerId}`}
            />

            {/* Activity Heatmap */}
            <InsightsActivityHeatmap
              heat={usageDigest.heat}
              heatMaxTokens={heatMaxTokens}
              resetKey={`${endpointKey ?? ''}:${period}:${scopeRunnerId}`}
            />

            {/* Breakdown Ranking */}
            <div className="stat-tile" style={{ gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>{m.ahInsightsRankTitle}</span>
                <SegmentedControl<'model' | 'agent' | 'provider'>
                  ariaLabel={m.ahInsightsRankAria}
                  compact
                  value={rankBy}
                  onChange={setRankBy}
                  options={[
                    { value: 'model', label: m.ahInsightsRankByModel },
                    { value: 'agent', label: m.ahInsightsRankByAgent },
                    { value: 'provider', label: m.ahInsightsRankByProvider },
                  ]}
                />
              </div>
              {rankRows.length === 0 ? (
                <span className="muted-text" style={{ fontSize: 12.5 }}>{m.ahInsightsNoUsageRecords}</span>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {rankRows.slice(0, 8).map((row) => {
                    const val = metricValue(row);
                    const pct = val > 0 ? Math.max(1.5, Math.min(100, (val / rankMaxVal) * 100)) : 0;
                    const callsStr = formatOptionalCallsShort(row.calls, locale);
                    const primary =
                      metric === 'cost' ? formatOptionalUsd(row.cost)
                      : metric === 'calls' ? callsStr
                      : formatOptionalCompactTokens(row.tokens);
                    const secondary =
                      metric === 'cost' ? `${formatOptionalCompactTokens(row.tokens)} · ${callsStr}`
                      : metric === 'calls' ? `${formatOptionalUsd(row.cost)} · ${formatOptionalCompactTokens(row.tokens)}`
                      : `${formatOptionalUsd(row.cost)} · ${callsStr}`;
                    return (
                      <div key={`${row.id}-${row.name}`} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12.5 }}>
                          <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                            {row.name || row.id}
                          </span>
                          <span className="tabular mono" style={{ flexShrink: 0, display: 'inline-flex', gap: 6 }}>
                            <strong style={{ color: 'var(--remote-ink)' }}>{primary}</strong>
                            <span className="muted-text">{secondary}</span>
                          </span>
                        </div>
                        <div style={{ height: 4, borderRadius: 999, background: 'var(--well-bg)', overflow: 'hidden' }}>
                          <div style={{ width: `${pct.toFixed(1)}%`, height: '100%', borderRadius: 999, background: 'var(--cds-clay)' }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Per-Runner Summary when viewing All */}
            {scopeRunnerId === 'all' && summaryRunners.length > 0 ? (
              <div className="stat-tile" style={{ gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>{m.ahInsightsPerRunnerTitle}</span>
                {summaryRunners.map((r) => (
                  <div key={r.runner} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12.5 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span className={`remote-status-dot ${r.online ? 'online' : ''}`} />
                      <span>{summaryRunnerDisplayLabels.get(r.runner) ?? ((r.device_name ?? '').trim() || r.runner)}</span>
                    </span>
                    <span className="muted-text tabular mono">
                      {r.usage ? `${formatOptionalCompactTokens(r.usage.tokens)} · ${formatOptionalUsd(r.usage.cost)}` : r.stale_reason || m.ahInsightsNoCache}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="muted-text" style={{ fontSize: 13 }}>{loading ? m.ahInsightsLoadingUsage : m.ahInsightsNoUsageData}</div>
        )
      ) : subTab === 'capabilities' ? (
        caps ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <span className="pill pill-ok">{m.ahInsightsMcpServersPill(caps.capabilities.total_mcp_servers)}</span>
              <span className="pill pill-ok">Skills {caps.capabilities.total_skills}</span>
              <span className="pill pill-muted">Hooks {caps.capabilities.total_hooks}</span>
              <span className="pill pill-muted">{m.ahInsightsAgentsPill(caps.agents.filter((a) => a.available).length, caps.agents.length)}</span>
            </div>
            {caps.capabilities.mcp_servers.length > 0 ? (
              <div className="stat-tile" style={{ gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>{m.ahInsightsMcpServersTitle}</strong>
                {caps.capabilities.mcp_servers.slice(0, 10).map((srv) => (
                  <div key={srv.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                    <span className="mono">{srv.name}</span>
                    <span className="muted-text mono">{srv.transport} · {srv.agents.join('/')}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {caps.capabilities.skills.length > 0 ? (
              <div className="stat-tile" style={{ gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>{m.ahInsightsWorkstationSkills}</strong>
                {caps.capabilities.skills.slice(0, 10).map((s) => (
                  <div key={s.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                    <span>{s.name}</span>
                    <span className={`pill ${s.enabled ? 'pill-ok' : 'pill-muted'}`}>{s.enabled ? m.ahInsightsEnabled : m.ahInsightsDisabled}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {caps.capabilities.hooks.length > 0 ? (
              <div className="stat-tile" style={{ gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>{m.ahInsightsWorkstationHooks}</strong>
                {caps.capabilities.hooks.slice(0, 8).map((h) => (
                  <div key={h.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                    <span>{h.name} · {h.event_display || h.event}</span>
                    <span className={`pill ${h.enabled ? 'pill-ok' : 'pill-muted'}`}>{h.enabled ? m.ahInsightsEnabled : m.ahInsightsDisabled}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="muted-text" style={{ fontSize: 13 }}>{loading ? m.ahInsightsLoadingCaps : m.ahInsightsNoCapsData}</div>
        )
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={!selectedCapRunner || pluginBusyId !== null}
              onClick={() => void handleRefreshRunnerPlugins()}
            >
              <IconRefresh size={13} />
              <span>{m.ahInsightsSyncPluginsBtn}</span>
            </button>
          </div>
          {plugins.length === 0 ? (
            <div className="muted-text" style={{ fontSize: 13 }}>{m.ahInsightsNoPlugins}</div>
          ) : (
            plugins.map((p) => {
              const busyKey = pluginBusyKey(p);
              const runnerLabel = scopeRunnerId === 'all' && p.runner_id
                ? (runnerDisplayLabels.get(p.runner_id) ?? p.runner_id)
                : null;
              return (
                <div key={busyKey} className="stat-tile" style={{ gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13 }}>{p.label || p.name || p.id}</strong>
                      {runnerLabel ? <span className="pill pill-muted">{runnerLabel}</span> : null}
                      {p.version ? <span className="pill pill-muted mono">{p.version}</span> : null}
                    </div>
                    <button
                      type="button"
                      className={`btn btn-compact ${p.enabled === false ? 'btn-primary' : 'btn-subtle'}`}
                      disabled={pluginBusyId !== null}
                      onClick={() => void handleTogglePlugin(p)}
                    >
                      {p.enabled !== false ? <IconCheck size={12} /> : null}
                      <span>{pluginBusyId === busyKey ? m.ahInsightsWorking : p.enabled === false ? m.ahInsightsEnableAction : m.ahInsightsDisableAction}</span>
                    </button>
                  </div>
                  {p.description ? <span className="muted-text" style={{ fontSize: 12 }}>{p.description}</span> : null}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

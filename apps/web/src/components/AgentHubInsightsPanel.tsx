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
} from '../lib/agenthubInsightsCache';
import { collectDuplicateRunnerNames, formatRunnerDisplayLabel } from '../lib/agenthubRunnerLabels';
import {
  formatCacheHitRate,
  formatCompactTokens,
  formatOutputSpeed,
  formatUsd,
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
import { IconAlertFence, IconCheck, IconRefresh } from './Icons';
import { SegmentedControl } from './Primitives';

export interface InsightsOutputSpeedSummary {
  label: string;
  value: string;
  sub: string;
  measured: boolean;
}

export function formatInsightsCacheHitRate(
  input?: number | null,
  cacheRead?: number | null,
  cacheWrite?: number | null,
): string {
  if (typeof input !== 'number' || !Number.isFinite(input)) return '--';
  if (typeof cacheRead !== 'number' || !Number.isFinite(cacheRead)) return '--';
  const safeIn = input > 0 ? input : 0;
  const safeRead = cacheRead > 0 ? cacheRead : 0;
  const safeWrite = typeof cacheWrite === 'number' && Number.isFinite(cacheWrite) && cacheWrite > 0 ? cacheWrite : 0;
  if (safeIn + safeRead + safeWrite <= 0) return '--';
  return formatCacheHitRate(safeIn, safeRead, safeWrite);
}

export function resolveInsightsOutputSpeed(digest: RemoteUsageDigest): InsightsOutputSpeedSummary {
  const speed = formatOutputSpeed(digest);
  const cacheSub = `缓存读 ${formatCompactTokens(digest.cache_read)}`;
  if (speed.measured) {
    const ttftN = Number(digest.ttft_n) || 0;
    const ttftMs = Number(digest.ttft_ms) || 0;
    const ttftText = ttftN > 0 && ttftMs > 0 ? `平均首字 ${(ttftMs / ttftN / 1000).toFixed(1)}s · ` : '';
    return {
      label: '实测输出速度',
      value: speed.value,
      sub: `${ttftText}${cacheSub}`,
      measured: true,
    };
  }
  return {
    label: speed.label === '吞吐下限' ? '输出吞吐下界' : speed.label,
    value: speed.value,
    sub: cacheSub,
    measured: false,
  };
}

export interface AgentHubInsightsPanelProps {
  runners: ReadonlyArray<RemoteRunnerInfo>;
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

export function AgentHubInsightsPanel({ runners, onToast }: AgentHubInsightsPanelProps) {
  const [subTab, setSubTab] = useState<InsightsSubTab>('usage');
  const [period, setPeriod] = useState<UsagePeriod>('7d');
  const [scopeRunnerId, setScopeRunnerId] = useState<string>('all');
  const [rankBy, setRankBy] = useState<'model' | 'agent' | 'provider'>('model');
  const [metric, setMetric] = useState<'cost' | 'tokens' | 'calls'>('cost');

  const initialSummary = getCachedUsageSummaryMeta('7d');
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

  const selectedCapRunner = useMemo(() => {
    if (scopeRunnerId !== 'all') return scopeRunnerId;
    return runners.find((r) => r.online)?.id ?? runners[0]?.id ?? '';
  }, [scopeRunnerId, runners]);

  const loadData = useCallback(async (force = false) => {
    const seq = ++loadSeqRef.current;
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
        const hit = getCachedUsageSummaryMeta(period);
        if (hit) {
          setUsageDigest(hit.data.aggregate);
          setSummaryRunners(Array.isArray(hit.data.runners) ? hit.data.runners : []);
          markCached(hit.fetchedAt, hit.fresh);
        }
      } else {
        const hit = getCachedRunnerUsageMeta(scopeRunnerId, period);
        if (hit) {
          setUsageDigest(hit.data.usage);
          setSummaryRunners([]);
          markCached(hit.fetchedAt, hit.fresh);
        }
      }
    } else if (subTab === 'capabilities' && selectedCapRunner) {
      const hit = getCachedRunnerCapabilitiesMeta(selectedCapRunner);
      if (hit) {
        setCaps(hit.data);
        markCached(hit.fetchedAt, hit.fresh);
      }
    } else if (subTab === 'plugins') {
      const hit = getCachedRemotePluginsMeta(scopeRunnerId === 'all' ? undefined : scopeRunnerId);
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
      setLastFetchedAt(res.fetchedAt ?? Date.now());
      setIsStale(res.fresh === false);
    };

    if (!hadCached || force) setLoading(true);
    setErrorMsg('');
    try {
      if (subTab === 'usage' && scopeRunnerId === 'all') {
        const res = await fetchCachedUsageSummary(period, force);
        if (seq !== loadSeqRef.current) return;
        if (!res.ok || !res.data) return handleFailure('无法拉取用量汇总', res);
        setUsageDigest(res.data.aggregate);
        setSummaryRunners(Array.isArray(res.data.runners) ? res.data.runners : []);
        markLoaded(res);
      } else if (subTab === 'usage') {
        const res = await fetchCachedRunnerUsage(scopeRunnerId, period, force);
        if (seq !== loadSeqRef.current) return;
        if (!res.ok || !res.data) return handleFailure('无法拉取该工作站用量', res);
        setUsageDigest(res.data.usage);
        setSummaryRunners([]);
        markLoaded(res);
      } else if (subTab === 'capabilities') {
        if (!selectedCapRunner) {
          setErrorMsg('暂无可用的远端工作站节点');
          setCaps(null);
          setLastFetchedAt(null);
          setIsStale(false);
          return;
        }
        const res = await fetchCachedRunnerCapabilities(selectedCapRunner, force);
        if (seq !== loadSeqRef.current) return;
        if (!res.ok || !res.data) return handleFailure('无法拉取工作站 MCP/Skills/Hooks', res);
        setCaps(res.data);
        markLoaded(res);
      } else {
        const res = await fetchCachedRemotePlugins(scopeRunnerId === 'all' ? undefined : scopeRunnerId, force);
        if (seq !== loadSeqRef.current) return;
        if (!res.ok || !res.data) return handleFailure('无法拉取远端插件清单', res);
        setPlugins(flattenRemotePlugins(res.data));
        markLoaded(res);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      const message = err instanceof Error && err.message.trim() ? err.message.trim() : '拉取洞察数据失败，请稍后重试';
      handleFailure('拉取洞察数据失败', { errorMessage: message });
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [subTab, period, scopeRunnerId, selectedCapRunner]);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  useEffect(() => {
    if (lastFetchedAt === null || isStale) return;
    const checkStale = () => {
      if (Date.now() - lastFetchedAt > INSIGHTS_FRESH_TTL_MS) {
        setIsStale(true);
      }
    };
    const remainingMs = lastFetchedAt + INSIGHTS_FRESH_TTL_MS - Date.now();
    if (remainingMs < 0) {
      setIsStale(true);
      return;
    }
    const timer = setTimeout(checkStale, remainingMs + 1);
    const onVisibilityChange = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') checkStale();
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', checkStale);
    }
    return () => {
      clearTimeout(timer);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', checkStale);
      }
    };
  }, [lastFetchedAt, isStale]);

  useEffect(() => () => { loadSeqRef.current += 1; }, []);

  const handleTogglePlugin = async (plugin: RemotePluginItem) => {
    setPluginBusyId(plugin.id);
    try {
      const nextEnabled = plugin.enabled === false;
      const res = await toggleRemotePlugin(plugin.id, nextEnabled);
      if (res.ok) {
        onToast(`${plugin.label || plugin.name || plugin.id} 已${nextEnabled ? '启用' : '停用'}`);
        await loadData(true);
      } else {
        onToast(res.errorMessage ?? '切换插件状态失败');
      }
    } catch (err) {
      const message = err instanceof Error && err.message.trim() ? err.message.trim() : '切换插件状态失败';
      onToast(message);
    } finally {
      setPluginBusyId(null);
    }
  };

  const handleRefreshRunnerPlugins = async () => {
    if (!selectedCapRunner) return;
    setPluginBusyId('__sync__');
    try {
      const res = await runRemotePluginAction(selectedCapRunner, { action: 'refresh' });
      if (res.ok) {
        onToast('已触发工作站插件列表同步');
        await loadData(true);
      } else {
        onToast(res.errorMessage ?? '同步插件失败');
      }
    } catch (err) {
      const message = err instanceof Error && err.message.trim() ? err.message.trim() : '同步插件失败';
      onToast(message);
    } finally {
      setPluginBusyId(null);
    }
  };

  const metricValue = useCallback(
    (entry: { cost?: number; tokens?: number; calls?: number }) =>
      metric === 'cost' ? (entry.cost || 0) : metric === 'calls' ? (entry.calls || 0) : (entry.tokens || 0),
    [metric],
  );
  const seriesMaxVal = useMemo(
    () => Math.max(1e-9, ...(usageDigest?.series ?? []).map((p) => metricValue(p))),
    [usageDigest?.series, metricValue],
  );
  const heatMaxTokens = useMemo(
    () => Math.max(1, ...(usageDigest?.heat ?? []).map((d) => d.tokens || 0)),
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
    () => (usageDigest ? resolveInsightsOutputSpeed(usageDigest) : null),
    [usageDigest],
  );
  const duplicateRunnerNames = useMemo(
    () => collectDuplicateRunnerNames(runners.map((r) => (r.deviceName ?? '').trim() || r.id)),
    [runners],
  );
  const duplicateSummaryRunnerNames = useMemo(() => {
    const merged = new Set(duplicateRunnerNames);
    for (const norm of collectDuplicateRunnerNames(summaryRunners.map((r) => (r.device_name ?? '').trim() || r.runner))) {
      merged.add(norm);
    }
    return merged;
  }, [duplicateRunnerNames, summaryRunners]);
  const capFallbackLabel = useMemo(() => {
    if (subTab !== 'capabilities' || scopeRunnerId !== 'all' || !selectedCapRunner) return null;
    const matched = runners.find((r) => r.id === selectedCapRunner);
    return matched ? formatRunnerDisplayLabel(matched.deviceName, matched.id, duplicateRunnerNames) : selectedCapRunner;
  }, [subTab, scopeRunnerId, selectedCapRunner, runners, duplicateRunnerNames]);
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
          ariaLabel="洞察视图切换"
          compact
          value={subTab}
          onChange={setSubTab}
          options={[
            { value: 'usage', label: '用量统计' },
            { value: 'capabilities', label: 'MCP / Skills' },
            { value: 'plugins', label: '远端插件' },
          ]}
        />
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {runners.length > 0 ? (
            <select
              aria-label="选择统计范围"
              className="field-input"
              style={{ height: 32, padding: '0 10px', fontSize: 12.5, width: 'auto' }}
              value={scopeRunnerId}
              onChange={(e) => setScopeRunnerId(e.target.value)}
            >
              <option value="all">全部工作站聚合</option>
              {runners.map((r) => (
                <option key={r.id} value={r.id}>
                  {formatRunnerDisplayLabel(r.deviceName, r.id, duplicateRunnerNames) + (r.online ? ' (在线)' : ' (离线)')}
                </option>
              ))}
            </select>
          ) : null}
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadData(true)}>
            <IconRefresh size={13} />
            <span>{loading ? '同步中…' : '强制刷新'}</span>
          </button>
        </div>
      </div>

      {subTab === 'usage' ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ flex: '1 1 220px', minWidth: 0 }}>
            <SegmentedControl<UsagePeriod>
              ariaLabel="统计时间窗口"
              compact
              value={period}
              onChange={setPeriod}
              options={[
                { value: 'today', label: '今日' },
                { value: '7d', label: '近 7 天' },
                { value: '30d', label: '近 30 天' },
                { value: 'all', label: '全部' },
              ]}
            />
          </div>
          <div style={{ flex: '0 1 210px', minWidth: 168 }}>
            <SegmentedControl<'cost' | 'tokens' | 'calls'>
              ariaLabel="排行与趋势指标"
              compact
              value={metric}
              onChange={setMetric}
              options={[
                { value: 'cost', label: '费用' },
                { value: 'tokens', label: 'Tokens' },
                { value: 'calls', label: '调用' },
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
            {capFallbackLabel ? `默认工作站：${capFallbackLabel}` : ''}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {fetchedAtText ? <span className="muted-text tabular mono">更新于 {fetchedAtText}</span> : null}
            {showStaleBadge ? <span className="pill pill-warn" style={{ fontWeight: 500 }}>缓存已过期</span> : null}
            {loading && hasActiveData ? <span className="muted-text">刷新中…</span> : null}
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
            <span className="pill pill-danger"><IconAlertFence size={12} /><span>刷新失败</span></span>
            <span className="muted-text mono" style={{ fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
              {errorMsg}（继续展示缓存数据）
            </span>
          </div>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadData(true)}>
            <IconRefresh size={12} />
            <span>重试</span>
          </button>
        </div>
      ) : null}

      {errorMsg && !hasActiveData ? (
        <div className="stat-tile" role="alert" style={{ gap: 8, minWidth: 0, overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <span className="pill pill-danger"><IconAlertFence size={12} /><span>拉取失败</span></span>
            <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadData(true)}>
              <IconRefresh size={12} />
              <span>重试</span>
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
                <span className="muted-text" style={{ fontSize: 11.5 }}>总 Token 消耗</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>{formatCompactTokens(usageDigest.tokens)}</strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  入 {formatCompactTokens(usageDigest.input)} · 出 {formatCompactTokens(usageDigest.output)}
                </span>
              </div>
              <div className="stat-tile" style={{ gap: 4 }}>
                <span className="muted-text" style={{ fontSize: 11.5 }}>预估费用</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>{formatUsd(usageDigest.cost)}</strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  错误 {usageDigest.errors} 次
                </span>
              </div>
              <div className="stat-tile" style={{ gap: 4 }}>
                <span className="muted-text" style={{ fontSize: 11.5 }}>调用 / 会话</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>{usageDigest.calls} / {usageDigest.sessions}</strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  缓存命中 {formatInsightsCacheHitRate(usageDigest.input, usageDigest.cache_read, usageDigest.cache_write)}
                </span>
              </div>
              <div className="stat-tile" style={{ gap: 4 }}>
                <span className="muted-text" style={{ fontSize: 11.5 }}>{usageSpeed?.label ?? '输出速度'}</span>
                <strong className="tabular mono" style={{ fontSize: 18 }}>
                  {usageSpeed?.value ?? '--'}
                </strong>
                <span className="muted-text tabular" style={{ fontSize: 11 }}>
                  {usageSpeed?.sub ?? `缓存读 ${formatCompactTokens(usageDigest.cache_read)}`}
                </span>
              </div>
            </div>

            {/* Trend Series Mini Bar Chart */}
            {usageDigest.series.length > 0 ? (
              <div className="stat-tile" style={{ gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>用量趋势（按时间桶）</span>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 64, paddingTop: 4 }} aria-label="Token 趋势柱图">
                  {usageDigest.series.slice(-28).map((pt, idx) => {
                    const val = metricValue(pt);
                    const hPct = Math.max(6, Math.round((val / seriesMaxVal) * 100));
                    const d = pt.t ? new Date(pt.t) : null;
                    const tip = `${d ? `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:00` : `#${idx + 1}`}: ${formatCompactTokens(pt.tokens)} tok · ${formatUsd(pt.cost)}`;
                    return (
                      <div
                        key={`${pt.t}-${idx}`}
                        title={tip}
                        style={{
                          flex: '1 1 0',
                          height: `${hPct}%`,
                          minWidth: 4,
                          borderRadius: '4px 4px 1px 1px',
                          background: pt.errors > 0 ? 'var(--remote-amber)' : 'var(--cds-clay)',
                          opacity: pt.tokens > 0 ? 0.86 : 0.18,
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Activity Heatmap */}
            {usageDigest.heat.length > 0 ? (
              <div className="stat-tile" style={{ gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>活跃热力图（近 {usageDigest.heat.length} 天）</span>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(12px, 1fr))', gap: 3 }}>
                  {usageDigest.heat.slice(-90).map((day) => {
                    const ratio = day.tokens / heatMaxTokens;
                    const alpha = day.tokens <= 0 ? 0.08 : ratio > 0.65 ? 0.92 : ratio > 0.3 ? 0.62 : 0.34;
                    return (
                      <div
                        key={day.date}
                        title={`${day.date}: ${day.calls} 次调用 · ${formatCompactTokens(day.tokens)} tok · ${formatUsd(day.cost)}`}
                        style={{
                          aspectRatio: '1 / 1',
                          borderRadius: 3,
                          background: `color-mix(in srgb, var(--cds-clay) ${Math.round(alpha * 100)}%, var(--remote-line))`,
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* Breakdown Ranking */}
            <div className="stat-tile" style={{ gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>消费分布排行</span>
                <SegmentedControl<'model' | 'agent' | 'provider'>
                  ariaLabel="分布维度"
                  compact
                  value={rankBy}
                  onChange={setRankBy}
                  options={[
                    { value: 'model', label: '按模型' },
                    { value: 'agent', label: '按 Agent' },
                    { value: 'provider', label: '按来源' },
                  ]}
                />
              </div>
              {rankRows.length === 0 ? (
                <span className="muted-text" style={{ fontSize: 12.5 }}>该时间段暂无用量记录。</span>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {rankRows.slice(0, 8).map((row) => {
                    const val = metricValue(row);
                    const pct = val > 0 ? Math.max(1.5, Math.min(100, (val / rankMaxVal) * 100)) : 0;
                    const primary =
                      metric === 'cost' ? formatUsd(row.cost)
                      : metric === 'calls' ? `${row.calls} 次`
                      : formatCompactTokens(row.tokens);
                    const secondary =
                      metric === 'cost' ? `${formatCompactTokens(row.tokens)} · ${row.calls} 次`
                      : metric === 'calls' ? `${formatUsd(row.cost)} · ${formatCompactTokens(row.tokens)}`
                      : `${formatUsd(row.cost)} · ${row.calls} 次`;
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
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>各工作站贡献</span>
                {summaryRunners.map((r) => (
                  <div key={r.runner} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12.5 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span className={`remote-status-dot ${r.online ? 'online' : ''}`} />
                      <span>{formatRunnerDisplayLabel(r.device_name, r.runner, duplicateSummaryRunnerNames)}</span>
                    </span>
                    <span className="muted-text tabular mono">
                      {r.usage ? `${formatCompactTokens(r.usage.tokens)} · ${formatUsd(r.usage.cost)}` : r.stale_reason || '无缓存'}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="muted-text" style={{ fontSize: 13 }}>{loading ? '正在拉取真实用量统计…' : '暂无统计数据。'}</div>
        )
      ) : subTab === 'capabilities' ? (
        caps ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <span className="pill pill-ok">MCP 服务 {caps.capabilities.total_mcp_servers}</span>
              <span className="pill pill-ok">Skills {caps.capabilities.total_skills}</span>
              <span className="pill pill-muted">Hooks {caps.capabilities.total_hooks}</span>
              <span className="pill pill-muted">已检出 Agent {caps.agents.filter((a) => a.available).length}/{caps.agents.length}</span>
            </div>
            {caps.capabilities.mcp_servers.length > 0 ? (
              <div className="stat-tile" style={{ gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>MCP 服务器（凭据已脱敏）</strong>
                {caps.capabilities.mcp_servers.slice(0, 10).map((m) => (
                  <div key={m.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                    <span className="mono">{m.name}</span>
                    <span className="muted-text mono">{m.transport} · {m.agents.join('/')}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {caps.capabilities.skills.length > 0 ? (
              <div className="stat-tile" style={{ gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>工作站 Skills</strong>
                {caps.capabilities.skills.slice(0, 10).map((s) => (
                  <div key={s.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                    <span>{s.name}</span>
                    <span className={`pill ${s.enabled ? 'pill-ok' : 'pill-muted'}`}>{s.enabled ? '启用' : '停用'}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {caps.capabilities.hooks.length > 0 ? (
              <div className="stat-tile" style={{ gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>工作站 Hooks</strong>
                {caps.capabilities.hooks.slice(0, 8).map((h) => (
                  <div key={h.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                    <span>{h.name} · {h.event_display || h.event}</span>
                    <span className={`pill ${h.enabled ? 'pill-ok' : 'pill-muted'}`}>{h.enabled ? '启用' : '停用'}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="muted-text" style={{ fontSize: 13 }}>{loading ? '正在拉取工作站能力快照…' : '暂无能力数据。'}</div>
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
              <span>同步工作站插件</span>
            </button>
          </div>
          {plugins.length === 0 ? (
            <div className="muted-text" style={{ fontSize: 13 }}>当前网关下暂无已安装的第三方 ACP/Agent 插件。</div>
          ) : (
            plugins.map((p) => (
              <div key={`${p.runner_id ?? 'hub'}-${p.id}`} className="stat-tile" style={{ gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <strong style={{ fontSize: 13 }}>{p.label || p.name || p.id}</strong>
                    {p.version ? <span className="pill pill-muted mono">{p.version}</span> : null}
                  </div>
                  <button
                    type="button"
                    className={`btn btn-compact ${p.enabled === false ? 'btn-primary' : 'btn-subtle'}`}
                    disabled={pluginBusyId !== null}
                    onClick={() => void handleTogglePlugin(p)}
                  >
                    {p.enabled !== false ? <IconCheck size={12} /> : null}
                    <span>{pluginBusyId === p.id ? '处理中…' : p.enabled === false ? '启用' : '停用'}</span>
                  </button>
                </div>
                {p.description ? <span className="muted-text" style={{ fontSize: 12 }}>{p.description}</span> : null}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

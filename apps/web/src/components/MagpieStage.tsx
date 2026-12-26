/**
 * Osmat v2.6.3 — Dedicated Full-Page Magpie Cloud Gateway Console (`MagpieStage.tsx`).
 * Consolidates all read-only Magpie gateway capabilities into one cohesive full-viewport workspace:
 * 1. Quotas & Key Budget (`/quotas/cards`, `/quotas/refresh`, `/limit`)
 * 2. Usage, Breakdown Bars (By Model / By Provider / By Account) & Recent Ledger (`/usage`, `/usage/requests`)
 * 3. Upstream Accounts, Live Concurrency & Gateway Trace (`/concurrency`, `/accounts`, `/trace`)
 * 4. Model Catalog & Cloud MCP Servers (`/models`, `/mcp`, `tools/list`)
 * 5. Inline Gateway Configuration & Live Probe (`MagpiePluginSheet`)
 * Strictly read-only gateway boundary; zero control-plane writes.
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type UIEvent } from 'react';
import '../styles/magpie-plugin.css';
import '../styles/magpie-stage.css';
import '../i18n/registerMagpieMessages';
import { useI18n } from '../i18n/messages';
import { fetchMagpieModelsResultRemote } from '../lib/magpiePluginClient';
import {
  canRefreshMagpie,
  formatMagpieHttpStatus,
  formatMagpieMcpTestOutput,
  formatMagpieOptionalCount,
  formatMagpieOptionalTokens,
  formatMagpieOptionalUsd,
  formatMagpieProbedAt,
  getMagpieSectionAvailabilities,
  isMagpieAccountsHealthy,
  partitionMagpieQuotaCards,
  pickMagpieUnavailableMessage,
  type MagpieStageTabId,
} from '../lib/magpieStageHelpers';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { useAbortableProbe } from '../utils/useAbortableProbe';
import {
  IconAlertFence,
  IconArrowLeft,
  IconCheck,
  IconClose,
  IconMagpie,
  IconRefresh,
  IconSearch,
} from './Icons';
import { MagpiePluginSheet } from './MagpiePluginSheet';
import { MagpieStageQuotasTab, MagpieStageUsageTab } from './MagpieStageTabs';
import { ModelVendorIcon } from './ModelVendorIcon';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface MagpieStageProps {
  store: OsmatProductStore;
  magpiePlugin: MagpiePluginStore;
  visible?: boolean;
  onBackToChat: () => void;
  onScroll?: (event: UIEvent<HTMLDivElement>) => void;
}

export function MagpieStage({
  store,
  magpiePlugin,
  visible = true,
  onBackToChat,
  onScroll,
}: MagpieStageProps) {
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
  const tabsId = useId().replace(/:/g, '');
  const [activeTab, setActiveTab] = useState<MagpieStageTabId>(() =>
    magpiePlugin.config.enabled ? 'quotas' : 'settings',
  );
  const [models, setModels] = useState<Array<{ id: string; provider?: string }>>([]);
  const [loadingModels, setLoadingModels] = useState<boolean>(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelsRefreshSeq, setModelsRefreshSeq] = useState<number>(0);
  const loadedModelsKeyRef = useRef<string>('');
  const [modelSearch, setModelSearch] = useState<string>('');
  const {
    activeKey: testingServer,
    result: mcpTestOutput,
    run: runMcpProbe,
    invalidate: invalidateMcpProbe,
  } = useAbortableProbe<string, string>();

  const { config, dashboard, loadingDashboard, refreshingQuotas, savingConfig, window: win } = magpiePlugin;
  const telemetryVersion = magpiePlugin.telemetryVersion ?? 0;
  const refreshError = magpiePlugin.dashboardError || magpiePlugin.statuslineError || null;
  const canRefresh = canRefreshMagpie(config);
  const hasHealthySnapshot = Boolean(dashboard?.ok);
  const errorMessage = refreshError || dashboard?.error || null;
  const isConnected = canRefresh && hasHealthySnapshot && !errorMessage;
  const hasErrorState = Boolean(errorMessage) || Boolean(dashboard && !dashboard.ok);

  useEffect(() => {
    setModels([]);
    setModelsError(null);
    loadedModelsKeyRef.current = '';
    invalidateMcpProbe();
  }, [config.effectiveBaseUrl, config.enabled, telemetryVersion]);

  useEffect(() => {
    if (!visible || !canRefresh) return;
    void magpiePlugin.refreshDashboard(win);
  }, [visible, canRefresh, config.effectiveBaseUrl, win, telemetryVersion, magpiePlugin.refreshDashboard]);

  useEffect(() => {
    if (!visible || !canRefresh || activeTab !== 'models') {
      setLoadingModels(false);
      return;
    }
    const reqKey = `${config.effectiveBaseUrl || ''}#${telemetryVersion}#${modelsRefreshSeq}`;
    if (loadedModelsKeyRef.current === reqKey) return;
    const controller = new AbortController();
    setLoadingModels(true);
    setModelsError(null);
    void fetchMagpieModelsResultRemote({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.ok) {
          setModels(res.models);
          setModelsError(null);
          loadedModelsKeyRef.current = reqKey;
        } else {
          setModels([]);
          setModelsError(res.error || m.mpModelsLoadFailed);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingModels(false);
      });
    return () => { controller.abort(); };
  }, [visible, activeTab, canRefresh, config.effectiveBaseUrl, telemetryVersion, modelsRefreshSeq, m.mpModelsLoadFailed]);

  const { unreadCards, activeQuotaCards, issueCards } = partitionMagpieQuotaCards(dashboard?.quotas?.cards ?? []);
  const degradedSet = useMemo(() => new Set(dashboard?.degradedEndpoints ?? []), [dashboard?.degradedEndpoints]);
  const sectionAvailability = useMemo(
    () => getMagpieSectionAvailabilities({ config, dashboard, loadingDashboard, degradedSet }),
    [config, dashboard, loadingDashboard, degradedSet],
  );
  const usage = dashboard?.usage ?? null;
  const requests = dashboard?.recentRequests ?? [];
  const concurrency = dashboard?.concurrency ?? null;
  const accounts = dashboard?.accounts ?? [];
  const traces = dashboard?.trace ?? [];
  const mcpServers = dashboard?.mcpServers ?? [];
  const limit = dashboard?.limit ?? null;
  const quotasHealthy = Boolean(dashboard && dashboard.quotas && dashboard.quotas.ok !== false && !degradedSet.has('quotas'));
  const usageHealthy = Boolean(dashboard && usage && usage.ok !== false && !degradedSet.has('usage'));
  const concurrencyHealthy = Boolean(dashboard && concurrency && concurrency.ok !== false && !degradedSet.has('concurrency'));
  const accountsHealthy = isMagpieAccountsHealthy(dashboard, degradedSet);
  const usageWindowMismatch = Boolean(usage?.window && usage.window !== win);
  const usageWindowLabel = usageWindowMismatch
    ? (isEn ? `${usage!.window} · stale` : `${usage!.window} · 旧快照`)
    : win;

  const displayModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) => `${m.id} ${m.provider ?? ''}`.toLowerCase().includes(q));
  }, [modelSearch, models]);

  const lowestQuotaPct = useMemo(() => {
    const vals = activeQuotaCards
      .map((c) => c.remainingPct)
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
    return vals.length > 0 ? Math.min(...vals) : null;
  }, [activeQuotaCards]);

  const stageTabs = useMemo(
    () => [
      { id: 'quotas' as const, label: isEn ? 'Quotas' : '配额监控', badge: quotasHealthy && activeQuotaCards.length > 0 ? String(activeQuotaCards.length) : '' },
      { id: 'usage' as const, label: isEn ? 'Usage & Ledger' : '用量账本', badge: '' },
      { id: 'accounts' as const, label: isEn ? 'Accounts & Trace' : '账号与追踪', badge: accountsHealthy && accounts.length > 0 ? String(accounts.length) : '' },
      { id: 'models' as const, label: isEn ? 'Models & MCP' : '模型与 MCP', badge: '' },
      { id: 'settings' as const, label: isEn ? 'Gateway Config' : '网关配置', badge: '' },
    ],
    [accounts.length, accountsHealthy, activeQuotaCards.length, isEn, quotasHealthy],
  );

  const selectStageTab = (next: MagpieStageTabId) => {
    setActiveTab(next);
    window.requestAnimationFrame(() => {
      document
        .getElementById(`${tabsId}-tab-${next}`)
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  };

  const handleStageTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % stageTabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + stageTabs.length) % stageTabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = stageTabs.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextTab = stageTabs[nextIdx]!;
    selectStageTab(nextTab.id);
    document.getElementById(`${tabsId}-tab-${nextTab.id}`)?.focus();
  };

  const handleTestMcp = async (serverName: string) => {
    if (!canRefresh) return;
    await runMcpProbe(async (signal) => {
      const res = await magpiePlugin.listMcpTools(serverName, { signal });
      return formatMagpieMcpTestOutput(serverName, res, locale);
    }, serverName);
  };

  return (
    <div className="mp-stage-root">
      <div className="mp-stage-scroll" onScroll={onScroll}>
        <div className="mp-stage-inner">
          {/* 1. Full-Page Magpie Hero & KPI Overview */}
          <section className="mp-stage-hero" aria-labelledby="osmat-stage-heading">
            <div className="mp-stage-hero-top">
              <div className="mp-stage-brand">
                <span className="mp-stage-emblem" aria-hidden="true">
                  <IconMagpie size={22} />
                </span>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <h2 id="osmat-stage-heading" tabIndex={-1}>
                      {isEn ? 'Magpie Cloud Gateway' : 'Magpie 网关控制台'}
                    </h2>
                    <span className={`pill ${isConnected ? 'pill-ok' : config.enabled ? 'pill-warn' : 'pill-muted'}`}>
                      <span className={`remote-status-dot ${isConnected ? 'online' : ''}`} />
                      <span>
                        {!config.enabled
                          ? (isEn ? 'Disabled' : '未启用')
                          : !canRefresh
                            ? m.mpUnconfiguredStatus
                            : isConnected
                              ? (isEn ? 'Connected' : '已连通')
                              : hasErrorState
                                ? (hasHealthySnapshot ? m.mpStaleData : m.mpSyncFailed)
                                : (isEn ? 'Pending sync' : '待同步')}
                      </span>
                    </span>
                    {dashboard?.hello?.version ? (
                      <span className="pill pill-muted mono">v{dashboard.hello.version}</span>
                    ) : null}
                  </div>
                  <p className="mono">
                    {config.effectiveBaseUrl || (isEn ? 'Gateway URL not configured' : '尚未配置网关地址')}
                    {dashboard?.probedAt ? ` · ${isEn ? 'Synced' : '同步于'} ${formatMagpieProbedAt(dashboard.probedAt)}` : ''}
                  </p>
                </div>
              </div>

              <div className="mp-stage-actions">
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  onClick={onBackToChat}
                >
                  <IconArrowLeft size={14} />
                  <span>{isEn ? 'Back to Chat' : '返回对话'}</span>
                </button>
                {config.enabled ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={!canRefresh || loadingDashboard || (activeTab === 'models' && loadingModels)}
                      onClick={() => {
                        if (!canRefresh) return;
                        void magpiePlugin.refreshDashboard(win, { forceRefresh: true });
                        if (activeTab === 'models' || loadedModelsKeyRef.current || modelsError) {
                          setModelsRefreshSeq((n) => n + 1);
                        }
                      }}
                    >
                      <IconRefresh size={13} className={loadingDashboard ? 'is-spinning' : undefined} />
                      <span>{loadingDashboard ? (isEn ? 'Syncing…' : '同步中…') : (isEn ? 'Refresh' : '刷新数据')}</span>
                    </button>
                    {!dashboard?.heldKeyMode ? (
                      <button
                        type="button"
                        className="btn btn-compact btn-primary"
                        disabled={!canRefresh || refreshingQuotas}
                        onClick={() => {
                          if (!canRefresh) return;
                          void magpiePlugin.refreshQuotas();
                        }}
                      >
                        <IconRefresh size={13} className={refreshingQuotas ? 'is-spinning' : undefined} />
                        <span>{refreshingQuotas ? (isEn ? 'Refreshing…' : '刷新配额中…') : (isEn ? 'Refresh Quotas' : '刷新配额')}</span>
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>

            {config.enabled ? (
              <div className="mp-stage-kpi-grid">
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{isEn ? 'Active Quotas' : '活跃配额卡'}</span>
                  <strong className="mp-kpi-val tabular">
                    <span>{quotasHealthy ? activeQuotaCards.length : '--'}</span>
                    {quotasHealthy && lowestQuotaPct !== null ? (
                      <span className="mp-kpi-sub">
                        {isEn ? `min ${Math.round(lowestQuotaPct)}%` : `最低 ${Math.round(lowestQuotaPct)}%`}
                      </span>
                    ) : null}
                  </strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{isEn ? `Requests (${usageWindowLabel})` : `请求数 (${usageWindowLabel})`}</span>
                  <strong className="mp-kpi-val tabular">{formatMagpieOptionalCount(usageHealthy ? usage?.requests : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{isEn ? `Tokens (${usageWindowLabel})` : `总 Token (${usageWindowLabel})`}</span>
                  <strong className="mp-kpi-val tabular">{formatMagpieOptionalTokens(usageHealthy ? usage?.totalTokens : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{isEn ? `Cost (${usageWindowLabel}) / Active` : `预估费用 (${usageWindowLabel}) / 并发`}</span>
                  <strong className="mp-kpi-val tabular">
                    <span>{formatMagpieOptionalUsd(usageHealthy ? usage?.costUsd : null)}</span>
                    <span className="mp-kpi-sub">
                      · {formatMagpieOptionalCount(concurrencyHealthy ? concurrency?.active : null)} {isEn ? 'live' : '并发'}
                    </span>
                  </strong>
                </div>
              </div>
            ) : null}

            <div className="mp-stage-tablist" role="tablist" aria-label={isEn ? 'Magpie sections' : 'Magpie 功能分区'}>
              {stageTabs.map((tab, idx) => {
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    id={`${tabsId}-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    tabIndex={selected ? 0 : -1}
                    aria-selected={selected}
                    aria-controls={`${tabsId}-panel-${tab.id}`}
                    className="mp-stage-tab"
                    onClick={() => selectStageTab(tab.id)}
                    onKeyDown={(e) => handleStageTabKeyDown(e, idx)}
                  >
                    <span>{tab.label}</span>
                    {tab.badge ? <span className="mp-stage-tab-badge tabular">{tab.badge}</span> : null}
                  </button>
                );
              })}
            </div>
          </section>

          {dashboard?.heldKeyMode ? (
            <div className="mp-notice is-info" role="status">
              <IconAlertFence size={14} />
              <span>{m.mpHeldStageNotice}</span>
            </div>
          ) : null}

          {errorMessage && activeTab !== 'settings' ? (
            <div className="mp-notice is-warn" role="alert">
              <IconAlertFence size={14} />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          {dashboard?.degradedEndpoints && dashboard.degradedEndpoints.length > 0 && activeTab !== 'settings' ? (
            <div className="mp-notice is-warn" role="alert">
              <IconAlertFence size={14} />
              <span>{isEn ? `Degraded endpoints: ${dashboard.degradedEndpoints.join(', ')}` : `部分只读接口降级：${dashboard.degradedEndpoints.join(', ')}`}</span>
            </div>
          ) : null}

          <div
            role="tabpanel"
            id={`${tabsId}-panel-${activeTab}`}
            aria-labelledby={`${tabsId}-tab-${activeTab}`}
          >
          {/* Tab 1: Quotas */}
          {activeTab === 'quotas' ? (
            <MagpieStageQuotasTab
              isEn={isEn}
              enabled={config.enabled}
              loadingDashboard={loadingDashboard}
              limit={limit}
              activeQuotaCards={activeQuotaCards}
              issueCards={issueCards}
              unreadCards={unreadCards}
              quotasAvailability={sectionAvailability.quotas}
              heldKeyMode={Boolean(dashboard?.heldKeyMode)}
            />
          ) : null}

          {/* Tab 2: Usage, Breakdowns & Ledger */}
          {activeTab === 'usage' ? (
            <MagpieStageUsageTab
              win={win}
              onChangeWindow={magpiePlugin.setWindow}
              usage={usage}
              usageHealthy={usageHealthy}
              usageWindowMismatch={usageWindowMismatch}
              usageWindowLabel={usageWindowLabel}
              requests={requests}
              requestsAvailability={sectionAvailability.requests}
              enabled={config.enabled}
            />
          ) : null}

          {/* Tab 3: Accounts, Concurrency & Live Trace */}
          {activeTab === 'accounts' ? (
            <div className="mp-pane">
              <div className="mp-kpi-row">
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiCurrentConcurrency}</span>
                  <strong className="mp-kpi-val tabular">{formatMagpieOptionalCount(concurrencyHealthy ? concurrency?.active : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiWaiting}</span>
                  <strong className="mp-kpi-val tabular">{formatMagpieOptionalCount(concurrencyHealthy ? concurrency?.waiting : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiUpstreamPool}</span>
                  <strong className="mp-kpi-val tabular">{accountsHealthy ? accounts.length : '--'}</strong>
                </div>
              </div>

              {concurrency?.requests && concurrency.requests.length > 0 ? (
                <div className="mp-card">
                  <div className="mp-card-head">
                    <strong>{m.mpActiveRequestsTitle(concurrency.requests.length)}</strong>
                  </div>
                  <div className="mp-ledger-list">
                    {concurrency.requests.slice(0, 12).map((req, idx) => {
                      const modelName = String(req.model ?? req.req ?? 'in-flight');
                      const agentName = typeof req.agent === 'string' ? req.agent : '';
                      const phase = typeof req.phase === 'string' ? req.phase : 'active';
                      const elapsedMs = typeof req.ms === 'number' ? req.ms : undefined;
                      return (
                        <div key={`live-${String(req.id ?? idx)}`} className="mp-ledger-row">
                          <div className="mp-ledger-main">
                            <strong className="mono">{modelName}</strong>
                            <span className="mp-muted tabular">
                              {agentName || String(req.provider ?? 'cloud')} · {phase}
                              {elapsedMs !== undefined ? ` · ${(elapsedMs / 1000).toFixed(1)}s` : ''}
                            </span>
                          </div>
                          <span className="pill pill-ok">{m.mpInProgressPill}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {accounts.length > 0 ? (
                <div className="mp-card">
                  <div className="mp-card-head">
                    <strong>{m.mpUpstreamPoolTitle}</strong>
                  </div>
                  <div className="mp-account-chips">
                    {accounts.map((a) => (
                      <span key={a.id} className={`pill ${a.active ? 'pill-ok' : 'pill-warn'}`}>
                        <span className={`remote-status-dot ${a.active ? 'online' : ''}`} />
                        <span>{a.label} ({a.provider})</span>
                        {a.cooldownUntil ? <span>{m.mpCooldownBadge}</span> : null}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="mp-card">
                <div className="mp-card-head">
                  <strong>{m.mpLiveRouteTraceTitle(sectionAvailability.traces === 'ready' ? traces.length : '--')}</strong>
                </div>
                {sectionAvailability.traces !== 'ready' ? (
                  <div className="mp-empty">
                    {pickMagpieUnavailableMessage(sectionAvailability.traces, config.enabled, {
                      disabled: m.mpEnableInSettingsHint,
                      unconfigured: m.mpUnconfiguredGatewayHint,
                      loading: m.mpLoadingSection,
                      degraded: m.mpTracesDegraded,
                      unsynced: m.mpTracesUnavailable,
                    })}
                  </div>
                ) : traces.length === 0 ? (
                  <div className="mp-empty">{m.mpNoTraces}</div>
                ) : (
                  <div className="mp-ledger-list">
                    {traces.slice(0, 30).map((tr) => {
                      const st = formatMagpieHttpStatus(tr.status);
                      return (
                        <div key={tr.id} className="mp-ledger-row">
                          <div className="mp-ledger-main">
                            <strong className="mono">{tr.model || tr.path || 'request'}</strong>
                            <span className="mp-muted tabular">
                              {tr.provider || ''} {tr.account ? `· ${tr.account}` : ''}
                              {tr.ttftMs !== undefined ? ` · TTFT ${tr.ttftMs}ms` : ''}
                              {tr.latencyMs !== undefined ? ` · ${tr.latencyMs}ms` : ''}
                            </span>
                          </div>
                          <span className={`pill ${st.pillClass} tabular`}>{st.label}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {/* Tab 4: Gateway Models & Cloud MCP */}
          {activeTab === 'models' ? (
            <div className="mp-pane">
              <div className="mp-card">
                <div className="mp-card-head">
                  <strong>{m.mpAvailableModelsTitle(canRefresh && !modelsError ? displayModels.length : '--')}</strong>
                  <div className="mp-model-search">
                    <IconSearch size={13} />
                    <input
                      type="search"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder={isEn ? 'Search models…' : '筛选模型 ID 或供应商…'}
                      aria-label={isEn ? 'Search Magpie models' : '筛选网关模型'}
                    />
                    {modelSearch ? (
                      <button type="button" className="remote-search-clear" aria-label={isEn ? 'Clear search' : '清空搜索'} onClick={() => setModelSearch('')}>
                        <IconClose size={11} />
                      </button>
                    ) : null}
                  </div>
                </div>
                {modelsError ? (
                  <div className="mp-notice is-warn" role="alert">
                    <IconAlertFence size={14} />
                    <span style={{ flex: 1 }}>
                      {isEn ? `Failed to load gateway models: ${modelsError}` : `拉取网关模型目录失败：${modelsError}`}
                    </span>
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      style={{ flexShrink: 0 }}
                      disabled={!canRefresh || loadingModels}
                      onClick={() => setModelsRefreshSeq((n) => n + 1)}
                    >
                      <IconRefresh size={12} className={loadingModels ? 'is-spinning' : undefined} />
                      <span>{isEn ? 'Retry' : '重试'}</span>
                    </button>
                  </div>
                ) : null}
                {!canRefresh ? (
                  <div className="mp-empty">{!config.enabled ? m.mpEnableInSettingsHint : m.mpUnconfiguredGatewayHint}</div>
                ) : loadingModels && displayModels.length === 0 ? (
                  <div className="mp-empty">{isEn ? 'Loading gateway model catalog…' : '正在拉取网关模型目录…'}</div>
                ) : !modelsError && displayModels.length === 0 ? (
                  <div className="mp-empty">
                    {modelSearch.trim()
                      ? (isEn ? 'No matching gateway models' : '暂无匹配的网关模型')
                      : (isEn ? 'No models returned by this Magpie gateway' : '当前网关未返回可用模型目录')}
                  </div>
                ) : displayModels.length > 0 ? (
                  <div className="mp-models-grid">
                    {displayModels.slice(0, 48).map((item) => (
                      <div key={item.id} className="mp-model-chip">
                        <ModelVendorIcon modelId={item.id} provider={item.provider} size={16} />
                        <div className="mp-model-chip-copy">
                          <strong className="mono" title={item.id}>{item.id}</strong>
                          {item.provider ? <small>{item.provider}</small> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="mp-card">
                <div className="mp-card-head">
                  <strong>{m.mpCloudMcpServersTitle(sectionAvailability.mcp === 'ready' ? mcpServers.length : '--')}</strong>
                </div>
                {sectionAvailability.mcp !== 'ready' ? (
                  <div className="mp-empty">
                    {pickMagpieUnavailableMessage(sectionAvailability.mcp, config.enabled, {
                      disabled: m.mpEnableInSettingsHint,
                      unconfigured: m.mpUnconfiguredGatewayHint,
                      loading: m.mpLoadingSection,
                      degraded: m.mpMcpDegraded,
                      unsynced: m.mpMcpUnavailable,
                    })}
                  </div>
                ) : mcpServers.length === 0 ? (
                  <div className="mp-empty">{m.mpNoMcpServers}</div>
                ) : (
                  <div className="mp-ledger-list">
                    {mcpServers.map((srv) => {
                      const enabled = config.enabledMcpServers.includes(srv.name);
                      return (
                        <div key={srv.name} className="mp-mcp-row">
                          <div className="mp-ledger-main">
                            <strong>{srv.name}</strong>
                            <span className="mp-muted mono">{srv.description || srv.endpoint}</span>
                          </div>
                          <div className="mp-mcp-actions">
                            {enabled ? (
                              <button
                                type="button"
                                className="btn btn-compact btn-subtle"
                                disabled={testingServer === srv.name}
                                onClick={() => void handleTestMcp(srv.name)}
                              >
                                {testingServer === srv.name ? m.mpProbing : m.mpListToolsBtn}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className={`btn btn-compact ${enabled ? 'btn-primary' : 'btn-subtle'}`}
                              disabled={savingConfig}
                              onClick={() => void magpiePlugin.toggleMcpServer(srv.name)}
                            >
                              {enabled ? <><IconCheck size={12} /><span>{m.mpEnabledBadge}</span></> : <span>{m.mpEnableBtn}</span>}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {mcpTestOutput ? <ScrollableCodeRegion className="mp-mcp-output mono" aria-label={isEn ? 'MCP test output' : 'MCP 测试输出'}>{mcpTestOutput}</ScrollableCodeRegion> : null}
              </div>
            </div>
          ) : null}

          {/* Tab 5: Inline Gateway Configuration */}
          {activeTab === 'settings' ? (
            <div className="mp-card">
              <MagpiePluginSheet
                open
                inline
                onClose={() => {}}
                magpiePlugin={magpiePlugin}
                onToast={store.pushToast}
                onOpenTelemetry={() => {
                  void magpiePlugin.refreshDashboard(win);
                  setActiveTab('quotas');
                }}
              />
            </div>
          ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

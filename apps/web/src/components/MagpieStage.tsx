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
import { useI18n } from '../i18n/messages';
import { formatCompactTokens, formatUsd } from '../lib/agenthubRemoteClient';
import { fetchMagpieModelsRemote } from '../lib/magpiePluginClient';
import {
  cardAccountIdentity,
  cleanMagpieCardTitle,
  formatMagpieHttpStatus,
  formatMagpieMcpTestOutput,
  formatMagpieProbedAt,
  formatMagpieResetTime,
  getMagpieQuotaScaleX,
  getMagpieQuotaTone,
  partitionMagpieQuotaCards,
  resolveMagpieQuotaRemainingPct,
  selectMagpieDisplayWindows,
  type MagpieStageTabId,
} from '../lib/magpieStageHelpers';
import type { MagpiePluginStore, MagpieUsageWindow } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import {
  IconAlertFence,
  IconArrowLeft,
  IconCheck,
  IconChevronRight,
  IconClose,
  IconMagpie,
  IconRefresh,
  IconSearch,
} from './Icons';
import { MagpiePluginSheet } from './MagpiePluginSheet';
import { ModelVendorIcon } from './ModelVendorIcon';
import { SegmentedControl } from './Primitives';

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
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const tabsId = useId().replace(/:/g, '');
  const [activeTab, setActiveTab] = useState<MagpieStageTabId>(() =>
    magpiePlugin.config.enabled ? 'quotas' : 'settings',
  );
  const [models, setModels] = useState<Array<{ id: string; provider?: string }>>([]);
  const [loadingModels, setLoadingModels] = useState<boolean>(false);
  const [modelsRefreshSeq, setModelsRefreshSeq] = useState<number>(0);
  const loadedModelsKeyRef = useRef<string>('');
  const [modelSearch, setModelSearch] = useState<string>('');
  const [mcpTestOutput, setMcpTestOutput] = useState<string>('');
  const [testingServer, setTestingServer] = useState<string | null>(null);

  const { config, dashboard, loadingDashboard, refreshingQuotas, window: win } = magpiePlugin;

  useEffect(() => {
    setModels([]);
    loadedModelsKeyRef.current = '';
  }, [config.effectiveBaseUrl, config.enabled]);

  useEffect(() => {
    if (!visible || !config.enabled) return;
    void magpiePlugin.refreshDashboard(win);
  }, [visible, config.enabled, config.effectiveBaseUrl, win, magpiePlugin.refreshDashboard]);

  useEffect(() => {
    if (!visible || !config.enabled || activeTab !== 'models') {
      setLoadingModels(false);
      return;
    }
    const reqKey = `${config.effectiveBaseUrl || ''}#${modelsRefreshSeq}`;
    if (loadedModelsKeyRef.current === reqKey) return;
    const controller = new AbortController();
    setLoadingModels(true);
    void fetchMagpieModelsRemote({ signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) {
          setModels(list);
          loadedModelsKeyRef.current = reqKey;
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingModels(false);
      });
    return () => { controller.abort(); };
  }, [visible, activeTab, config.enabled, config.effectiveBaseUrl, modelsRefreshSeq]);

  const { unreadCards, activeQuotaCards, issueCards } = partitionMagpieQuotaCards(dashboard?.quotas?.cards ?? []);
  const usage = dashboard?.usage ?? null;
  const requests = dashboard?.recentRequests ?? [];
  const concurrency = dashboard?.concurrency ?? null;
  const accounts = dashboard?.accounts ?? [];
  const traces = dashboard?.trace ?? [];
  const mcpServers = dashboard?.mcpServers ?? [];
  const limit = dashboard?.limit ?? null;

  const displayModels = useMemo(() => {
    const base =
      models.length > 0
        ? models
        : (store.models ?? []).map((m) => ({ id: m.id, provider: m.provider }));
    const q = modelSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((m) => `${m.id} ${m.provider ?? ''}`.toLowerCase().includes(q));
  }, [modelSearch, models, store.models]);

  const lowestQuotaPct = useMemo(() => {
    const vals = activeQuotaCards
      .map((c) => c.remainingPct)
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
    return vals.length > 0 ? Math.min(...vals) : null;
  }, [activeQuotaCards]);

  const stageTabs = useMemo(
    () => [
      { id: 'quotas' as const, label: isEn ? 'Quotas' : '配额监控', badge: activeQuotaCards.length > 0 ? String(activeQuotaCards.length) : '' },
      { id: 'usage' as const, label: isEn ? 'Usage & Ledger' : '用量账本', badge: '' },
      { id: 'accounts' as const, label: isEn ? 'Accounts & Trace' : '账号与追踪', badge: accounts.length > 0 ? String(accounts.length) : '' },
      { id: 'models' as const, label: isEn ? 'Models & MCP' : '模型与 MCP', badge: '' },
      { id: 'settings' as const, label: isEn ? 'Gateway Config' : '网关配置', badge: '' },
    ],
    [accounts.length, activeQuotaCards.length, isEn],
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
    setTestingServer(serverName);
    setMcpTestOutput('');
    try {
      setMcpTestOutput(formatMagpieMcpTestOutput(serverName, await magpiePlugin.listMcpTools(serverName)));
    } finally {
      setTestingServer(null);
    }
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
                    <span className={`pill ${dashboard?.ok ? 'pill-ok' : config.enabled ? 'pill-warn' : 'pill-muted'}`}>
                      <span className={`remote-status-dot ${dashboard?.ok ? 'online' : ''}`} />
                      <span>
                        {dashboard?.ok
                          ? (isEn ? 'Connected' : '已连通')
                          : config.enabled
                            ? (isEn ? 'Pending sync' : '待同步')
                            : (isEn ? 'Disabled' : '未启用')}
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
                      disabled={loadingDashboard || (activeTab === 'models' && loadingModels)}
                      onClick={() => {
                        void magpiePlugin.refreshDashboard(win);
                        if (activeTab === 'models' || loadedModelsKeyRef.current) {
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
                        disabled={refreshingQuotas}
                        onClick={() => void magpiePlugin.refreshQuotas()}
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
                    <span>{activeQuotaCards.length}</span>
                    {lowestQuotaPct !== null ? (
                      <span className="mp-kpi-sub">
                        {isEn ? `min ${Math.round(lowestQuotaPct)}%` : `最低 ${Math.round(lowestQuotaPct)}%`}
                      </span>
                    ) : null}
                  </strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{isEn ? `Requests (${win})` : `请求数 (${win})`}</span>
                  <strong className="mp-kpi-val tabular">{usage?.requests ?? 0}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{isEn ? `Tokens (${win})` : `总 Token (${win})`}</span>
                  <strong className="mp-kpi-val tabular">{formatCompactTokens(usage?.totalTokens ?? 0)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{isEn ? 'Cost / Active' : '预估费用 / 并发'}</span>
                  <strong className="mp-kpi-val tabular">
                    <span>{formatUsd(usage?.costUsd ?? 0)}</span>
                    <span className="mp-kpi-sub">
                      · {concurrency?.active ?? 0} {isEn ? 'live' : '并发'}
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
            <div className="mp-notice is-info">
              <IconAlertFence size={14} />
              <span>当前凭证为受限调用 Key，已自动切换为个人额度与账本只读视图。</span>
            </div>
          ) : null}

          {dashboard?.error && activeTab !== 'settings' ? (
            <div className="mp-notice is-warn">
              <IconAlertFence size={14} />
              <span>{dashboard.error}</span>
            </div>
          ) : null}

          {dashboard?.degradedEndpoints && dashboard.degradedEndpoints.length > 0 && activeTab !== 'settings' ? (
            <div className="mp-notice is-warn">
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
            <div className="mp-pane">
              {limit && (limit.dailyBudgetUsd !== undefined || limit.monthlyBudgetUsd !== undefined || limit.rpmLimit !== undefined || !limit.full) ? (
                <div className="mp-card">
                  <div className="mp-card-head">
                    <strong>{limit.label ? `Caller Key 预算 · ${limit.label}` : 'Caller Key 预算'}</strong>
                    <span className={`pill ${limit.full ? 'pill-ok' : 'pill-muted'}`}>
                      {limit.full ? 'Full Key' : '受限 Key'}
                    </span>
                  </div>
                  <div className="mp-kpi-row">
                    {limit.dailyBudgetUsd !== undefined ? (
                      <div className="mp-kpi-tile">
                        <span className="mp-kpi-label">日耗 / 日限额</span>
                        <strong className="mp-kpi-val tabular">
                          {formatUsd(limit.dailySpentUsd ?? 0)} / {formatUsd(limit.dailyBudgetUsd)}
                        </strong>
                      </div>
                    ) : null}
                    {limit.monthlyBudgetUsd !== undefined ? (
                      <div className="mp-kpi-tile">
                        <span className="mp-kpi-label">月耗 / 月限额</span>
                        <strong className="mp-kpi-val tabular">
                          {formatUsd(limit.monthlySpentUsd ?? 0)} / {formatUsd(limit.monthlyBudgetUsd)}
                        </strong>
                      </div>
                    ) : null}
                    {limit.rpmLimit !== undefined ? (
                      <div className="mp-kpi-tile">
                        <span className="mp-kpi-label">RPM 速率上限</span>
                        <strong className="mp-kpi-val tabular">{limit.rpmLimit}</strong>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {activeQuotaCards.length > 0 ? (
                <div className="mp-quota-grid">
                  {activeQuotaCards.map((card) => {
                    const wins = selectMagpieDisplayWindows(card);
                    const identity = cardAccountIdentity(card);
                    const title = cleanMagpieCardTitle(card);
                    const cardRemain = resolveMagpieQuotaRemainingPct(card.remainingPct, card.usedPct);
                    return (
                      <div key={card.id} className="mp-card">
                        <div className="mp-card-head">
                          <div className="mp-quota-title-wrap">
                            <strong>{title}</strong>
                            {identity && identity !== title ? <span className="mp-quota-identity mono">{identity}</span> : null}
                          </div>
                          <div className="mp-quota-head-tags">
                            {card.stale ? <span className="pill pill-warn">{isEn ? 'Stale' : '数据过期'}</span> : null}
                            {card.plan ? <span className="pill pill-muted">{card.plan}</span> : null}
                            {card.balance ? <span className="pill pill-ok tabular">{card.balance}</span> : null}
                          </div>
                        </div>
                        {wins.length > 0 ? (
                          <div className="mp-quota-windows">
                            {wins.map((w, idx) => {
                              const remain = resolveMagpieQuotaRemainingPct(w.remainingPct, w.usedPct);
                              const tone = getMagpieQuotaTone(remain);
                              return (
                                <div key={`${card.id}-w-${idx}`} className="mp-quota-win-row">
                                  <div className="mp-quota-win-meta">
                                    <span className="mp-quota-win-label">{w.label || '窗口配额'}</span>
                                    <span className="mp-quota-win-val tabular">
                                      {w.display ? w.display : remain !== null ? `余 ${remain}%` : '--'}
                                      {w.resetsAt ? ` · ${formatMagpieResetTime(w.resetsAt)}` : ''}
                                    </span>
                                  </div>
                                  <div className="mp-quota-bar">
                                    <div className={`mp-quota-bar-fill is-${tone}`} style={{ transform: `scaleX(${getMagpieQuotaScaleX(remain)})` }} />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : cardRemain !== null ? (
                          <div className="mp-quota-windows">
                            <div className="mp-quota-win-meta">
                              <span className="mp-quota-win-label">剩余可用</span>
                              <strong className="tabular">{cardRemain}%</strong>
                            </div>
                            <div className="mp-quota-bar">
                              <div className={`mp-quota-bar-fill is-${getMagpieQuotaTone(cardRemain)}`} style={{ transform: `scaleX(${getMagpieQuotaScaleX(cardRemain)})` }} />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="mp-empty">
                  {loadingDashboard
                    ? '正在拉取 Magpie 配额快照…'
                    : !config.enabled
                      ? '请先在「网关配置」开启 Magpie 插件并测试连通性。'
                      : '暂无活跃配额卡片，可点击右上角「刷新配额」主动探测。'}
                </div>
              )}

              {issueCards.length > 0 ? (
                <div className="mp-card">
                  <div className="mp-card-head">
                    <strong>异常状态账号 ({issueCards.length})</strong>
                  </div>
                  <div className="mp-ledger-list">
                    {issueCards.map((c) => (
                      <div key={c.id} className="mp-ledger-row">
                        <div className="mp-ledger-main">
                          <strong>{cleanMagpieCardTitle(c)}</strong>
                          <span className="mp-muted">{c.error || '未能获取额度'}</span>
                        </div>
                        <span className="pill pill-warn">{c.provider}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {unreadCards.length > 0 ? (
                <details className="mp-unread-details">
                  <summary className="mp-unread-summary">
                    <span>另有 {unreadCards.length} 个未探测按需配额账号</span>
                    <IconChevronRight size={14} />
                  </summary>
                  <div className="mp-account-chips" style={{ paddingTop: 8 }}>
                    {unreadCards.map((c) => (
                      <span key={c.id} className="pill pill-muted">
                        {cleanMagpieCardTitle(c)}{c.alias ? ` · ${c.alias}` : ''}
                      </span>
                    ))}
                  </div>
                </details>
              ) : null}
            </div>
          ) : null}

          {/* Tab 2: Usage, Breakdowns & Ledger */}
          {activeTab === 'usage' ? (
            <div className="mp-pane">
              <div className="mp-pane-head">
                <SegmentedControl<MagpieUsageWindow>
                  ariaLabel="统计时间窗口"
                  compact
                  value={win}
                  onChange={magpiePlugin.setWindow}
                  options={[
                    { value: '24h', label: '24 小时' },
                    { value: '7d', label: '近 7 天' },
                    { value: '30d', label: '近 30 天' },
                  ]}
                />
                {usage ? (
                  <span className="mp-muted tabular">
                    输入 {formatCompactTokens(usage.inputTokens)} · 输出 {formatCompactTokens(usage.outputTokens)} · 缓存命中 {formatCompactTokens(usage.cacheReadTokens)}
                  </span>
                ) : null}
              </div>

              {usage && (usage.byModel.length > 0 || usage.byProvider.length > 0) ? (
                <div className="mp-breakdown-grid">
                  {usage.byModel.length > 0 ? (
                    <div className="mp-card">
                      <div className="mp-card-head">
                        <strong>按模型分布</strong>
                        <span className="mp-muted tabular">{usage.byModel.length} 个模型</span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                        {(() => {
                          const top = [...usage.byModel].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 8);
                          const maxTok = Math.max(1, ...top.map((r) => r.totalTokens));
                          return top.map((row) => (
                            <div key={row.key} className="mp-bar-row">
                              <div className="mp-bar-head">
                                <span className="mp-bar-label mono" title={row.label || row.key}>{row.label || row.key}</span>
                                <span className="mp-bar-val tabular">
                                  {row.requests} 次 · {formatCompactTokens(row.totalTokens)} · {formatUsd(row.costUsd)}
                                </span>
                              </div>
                              <div className="mp-bar-track">
                                <div className="mp-bar-fill" style={{ width: `${Math.max(4, Math.round((row.totalTokens / maxTok) * 100))}%` }} />
                              </div>
                            </div>
                          ));
                        })()}
                      </div>
                    </div>
                  ) : null}

                  {usage.byProvider.length > 0 ? (
                    <div className="mp-card">
                      <div className="mp-card-head">
                        <strong>按渠道 / 供应商分布</strong>
                        <span className="mp-muted tabular">{usage.byProvider.length} 个渠道</span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                        {(() => {
                          const top = [...usage.byProvider].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 8);
                          const maxTok = Math.max(1, ...top.map((r) => r.totalTokens));
                          return top.map((row) => (
                            <div key={row.key} className="mp-bar-row">
                              <div className="mp-bar-head">
                                <span className="mp-bar-label">{row.label || row.key}</span>
                                <span className="mp-bar-val tabular">
                                  {row.requests} 次 · {formatCompactTokens(row.totalTokens)} · {formatUsd(row.costUsd)}
                                </span>
                              </div>
                              <div className="mp-bar-track">
                                <div className="mp-bar-fill" style={{ width: `${Math.max(4, Math.round((row.totalTokens / maxTok) * 100))}%` }} />
                              </div>
                            </div>
                          ));
                        })()}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="mp-card">
                <div className="mp-card-head">
                  <strong>最近请求账本 ({requests.length})</strong>
                </div>
                {requests.length === 0 ? (
                  <div className="mp-empty">暂无最近请求记录</div>
                ) : (
                  <div className="mp-ledger-list">
                    {requests.slice(0, 30).map((r) => {
                      const st = formatMagpieHttpStatus(r.status);
                      return (
                        <div key={r.id} className="mp-ledger-row">
                          <div className="mp-ledger-main">
                            <strong className="mono">{r.model}</strong>
                            <span className="mp-muted tabular">
                              {r.account || r.provider || 'default'} · ↑{formatCompactTokens(r.inputTokens)} ↓{formatCompactTokens(r.outputTokens)}
                              {r.ttftMs !== undefined ? ` · TTFT ${r.ttftMs}ms` : ''}
                              {r.latencyMs !== undefined ? ` · ${r.latencyMs}ms` : ''}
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

          {/* Tab 3: Accounts, Concurrency & Live Trace */}
          {activeTab === 'accounts' ? (
            <div className="mp-pane">
              <div className="mp-kpi-row">
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">当前并发</span>
                  <strong className="mp-kpi-val tabular">{concurrency?.active ?? 0}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">排队等待</span>
                  <strong className="mp-kpi-val tabular">{concurrency?.waiting ?? 0}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">上游账号池</span>
                  <strong className="mp-kpi-val tabular">{accounts.length}</strong>
                </div>
              </div>

              {concurrency?.requests && concurrency.requests.length > 0 ? (
                <div className="mp-card">
                  <div className="mp-card-head">
                    <strong>正在进行中的请求 ({concurrency.requests.length})</strong>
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
                          <span className="pill pill-ok">进行中</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {accounts.length > 0 ? (
                <div className="mp-card">
                  <div className="mp-card-head">
                    <strong>上游账号池状态</strong>
                  </div>
                  <div className="mp-account-chips">
                    {accounts.map((a) => (
                      <span key={a.id} className={`pill ${a.active ? 'pill-ok' : 'pill-warn'}`}>
                        <span className={`remote-status-dot ${a.active ? 'online' : ''}`} />
                        <span>{a.label} ({a.provider})</span>
                        {a.cooldownUntil ? <span>· 冷却中</span> : null}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="mp-card">
                <div className="mp-card-head">
                  <strong>实时路由追踪 ({traces.length})</strong>
                </div>
                {traces.length === 0 ? (
                  <div className="mp-empty">暂无最近路由追踪记录</div>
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
                  <strong>网关可用模型 ({displayModels.length})</strong>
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
                      <button type="button" className="remote-search-clear" onClick={() => setModelSearch('')}>
                        <IconClose size={11} />
                      </button>
                    ) : null}
                  </div>
                </div>
                {loadingModels && displayModels.length === 0 ? (
                  <div className="mp-empty">正在拉取网关模型目录…</div>
                ) : displayModels.length === 0 ? (
                  <div className="mp-empty">暂无匹配的模型目录</div>
                ) : (
                  <div className="mp-models-grid">
                    {displayModels.slice(0, 48).map((m) => (
                      <div key={m.id} className="mp-model-chip">
                        <ModelVendorIcon modelId={m.id} provider={m.provider} size={16} />
                        <div className="mp-model-chip-copy">
                          <strong className="mono" title={m.id}>{m.id}</strong>
                          {m.provider ? <small>{m.provider}</small> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="mp-card">
                <div className="mp-card-head">
                  <strong>云端 MCP 服务器 ({mcpServers.length})</strong>
                </div>
                {mcpServers.length === 0 ? (
                  <div className="mp-empty">当前网关未暴露云端 MCP 服务</div>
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
                                {testingServer === srv.name ? '探测中…' : '列出工具'}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className={`btn btn-compact ${enabled ? 'btn-primary' : 'btn-subtle'}`}
                              onClick={() => void magpiePlugin.toggleMcpServer(srv.name)}
                            >
                              {enabled ? <><IconCheck size={12} /><span>已启用</span></> : <span>启用</span>}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {mcpTestOutput ? <pre className="mp-mcp-output mono">{mcpTestOutput}</pre> : null}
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

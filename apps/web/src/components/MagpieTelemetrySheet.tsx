/**
 * Osmat v2.4.8 — Locked-Height 4-Tab Magpie Cloud Telemetry Sheet (`MagpieTelemetrySheet.tsx`).
 * Strictly read-only `:3425` plugin panel:
 * 1. Quotas (`/quotas/cards`, `/quotas/refresh`, `/limit`)
 * 2. Usage & Ledger (`/usage?window=...`, `/usage/requests`)
 * 3. Live Trace & Concurrency (`/concurrency`, `/accounts`, `/trace`)
 * 4. Cloud MCP (`/mcp`, enable toggles, live test call)
 * Automatically downgrades gracefully when Caller Key returns `403 gateway_key_held`.
 * Adheres to `ui-design` Rules 1, 10, 11 and `modern-web-guidance` accessible `tabs` pattern.
 * Author: Tanner
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import '../styles/magpie-plugin.css';
import { formatCompactTokens, formatUsd } from '../lib/agenthubRemoteClient';
import {
  cardAccountIdentity,
  cleanMagpieCardTitle,
  formatMagpieHttpStatus,
  formatMagpieMcpTestOutput,
  formatMagpieOptionalCount,
  formatMagpieOptionalTokens,
  formatMagpieOptionalUsd,
  formatMagpieProbedAt,
  formatMagpieResetTime,
  getMagpieQuotaTone,
  getMagpieQuotaWidthPct,
  partitionMagpieQuotaCards,
  resolveMagpieQuotaRemainingPct,
  selectMagpieDisplayWindows,
} from '../lib/magpieStageHelpers';
import type { MagpiePluginStore, MagpieUsageWindow } from '../state/useMagpiePluginStore';
import { IconAlertFence, IconCheck, IconChevronRight, IconRefresh, IconSliders } from './Icons';
import { BottomSheet, SegmentedControl } from './Primitives';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

type MagpieTabId = 'quotas' | 'usage' | 'trace' | 'mcp';

const TABS: ReadonlyArray<{ id: MagpieTabId; label: string }> = [
  { id: 'quotas', label: '配额卡片' },
  { id: 'usage', label: '用量账本' },
  { id: 'trace', label: '路由追踪' },
  { id: 'mcp', label: '云端 MCP' },
];

export interface MagpieTelemetrySheetProps {
  magpiePlugin: MagpiePluginStore;
  onOpenSettings: () => void;
  inline?: boolean;
}

export function MagpieTelemetrySheet({
  magpiePlugin,
  onOpenSettings,
  inline = false,
}: MagpieTelemetrySheetProps) {
  const baseId = useId().replace(/:/g, '');
  const [activeTab, setActiveTab] = useState<MagpieTabId>('quotas');
  const [mcpTestOutput, setMcpTestOutput] = useState<string>('');
  const [testingServer, setTestingServer] = useState<string | null>(null);
  const mcpProbeAbortRef = useRef<AbortController | null>(null);
  const mcpProbeSeqRef = useRef<number>(0);

  const { config, dashboard, loadingDashboard, refreshingQuotas, savingConfig, window: win } = magpiePlugin;
  const refreshError = magpiePlugin.dashboardError || magpiePlugin.statuslineError || null;
  const isConnected = Boolean(dashboard?.ok) && !refreshError;
  const errorMessage = refreshError || dashboard?.error || null;

  useEffect(() => {
    mcpProbeSeqRef.current += 1;
    mcpProbeAbortRef.current?.abort();
    mcpProbeAbortRef.current = null;
    setTestingServer(null);
    setMcpTestOutput('');
  }, [config.enabled, config.effectiveBaseUrl]);

  useEffect(() => () => {
    mcpProbeSeqRef.current += 1;
    mcpProbeAbortRef.current?.abort();
    mcpProbeAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (!inline || !config.enabled) return;
    void magpiePlugin.refreshDashboard(win);
  }, [inline, config.enabled, config.effectiveBaseUrl, win, magpiePlugin.refreshDashboard]);

  const handleTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = TABS.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextTab = TABS[nextIdx]!;
    setActiveTab(nextTab.id);
    document.getElementById(`${baseId}-tab-${nextTab.id}`)?.focus();
  };

  const handleQuickMcpPing = async (serverName: string) => {
    if (!config.enabled || !config.effectiveBaseUrl) return;
    const seq = ++mcpProbeSeqRef.current;
    mcpProbeAbortRef.current?.abort();
    const controller = new AbortController();
    mcpProbeAbortRef.current = controller;
    setTestingServer(serverName);
    setMcpTestOutput('');
    try {
      const res = await magpiePlugin.listMcpTools(serverName, { signal: controller.signal });
      if (seq !== mcpProbeSeqRef.current || controller.signal.aborted) return;
      setMcpTestOutput(formatMagpieMcpTestOutput(serverName, res));
    } finally {
      if (seq === mcpProbeSeqRef.current) {
        if (mcpProbeAbortRef.current === controller) mcpProbeAbortRef.current = null;
        setTestingServer(null);
      }
    }
  };

  const cards = dashboard?.quotas?.cards ?? [];
  const { unreadCards, activeQuotaCards, issueCards } = partitionMagpieQuotaCards(cards);
  const unreadProviders = Array.from(new Set(unreadCards.map((c) => c.provider)));
  const degradedSet = new Set(dashboard?.degradedEndpoints ?? []);
  const usage = dashboard?.usage ?? null;
  const requests = dashboard?.recentRequests ?? [];
  const concurrency = dashboard?.concurrency ?? null;
  const accounts = dashboard?.accounts ?? [];
  const traces = dashboard?.trace ?? [];
  const mcpServers = dashboard?.mcpServers ?? [];
  const limit = dashboard?.limit ?? null;
  const usageHealthy = Boolean(dashboard && usage && usage.ok !== false && !degradedSet.has('usage'));
  const concurrencyHealthy = Boolean(dashboard && concurrency && concurrency.ok !== false && !degradedSet.has('concurrency'));
  const accountsHealthy = Boolean(dashboard && !degradedSet.has('accounts'));
  const usageWindowMismatch = Boolean(usage?.window && usage.window !== win);
  const usageMismatchSuffix = usageWindowMismatch ? ` (${usage!.window} · 旧快照)` : '';

  const telemetryBody = (
      <div className="mp-telemetry-shell">
        {/* Top Meta Bar */}
        <div className="mp-telemetry-top">
          <div className="mp-telemetry-host">
            <span className={`remote-status-dot ${isConnected ? 'online' : ''}`} />
            <span className="mono">{config.effectiveBaseUrl || '未配置地址'}</span>
            {refreshError ? (
              <span className="pill pill-warn">{dashboard ? '数据过期' : '同步失败'}</span>
            ) : null}
            {dashboard?.hello?.version ? <span className="pill pill-muted mono">v{dashboard.hello.version}</span> : null}
            {dashboard?.probedAt ? <span className="muted-text tabular" style={{ fontSize: 11.5 }}>同步于 {formatMagpieProbedAt(dashboard.probedAt)}</span> : null}
          </div>
          <div className="mp-telemetry-top-actions">
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={loadingDashboard}
              onClick={() => void magpiePlugin.refreshDashboard(win, { forceRefresh: true })}
            >
              <IconRefresh size={13} />
              <span>{loadingDashboard ? '同步中…' : '刷新'}</span>
            </button>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={() => {
                magpiePlugin.setSheetOpen(false);
                onOpenSettings();
              }}
            >
              <IconSliders size={13} />
              <span>配置</span>
            </button>
          </div>
        </div>

        {/* Held Key / Error / Degraded Notices */}
        {dashboard?.heldKeyMode ? (
          <div className="mp-held-banner" role="status">
            <IconAlertFence size={15} />
            <span>
              当前 Caller Key 处于受限只读模式（gateway_key_held），已自动降级为展示个人预算与自有请求账本。
            </span>
          </div>
        ) : null}

        {errorMessage ? (
          <div className="mp-notice is-warn" role="alert">
            <IconAlertFence size={14} />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {dashboard?.degradedEndpoints && dashboard.degradedEndpoints.length > 0 ? (
          <div className="mp-notice is-warn" role="alert">
            <IconAlertFence size={14} />
            <span>部分只读接口降级：{dashboard.degradedEndpoints.join(', ')}</span>
          </div>
        ) : null}

        {/* Accessible Single-Row Tablist (`modern-web-guidance` `tabs` pattern) */}
        <div className="mp-tablist" role="tablist" aria-label="Magpie 云端遥测视图">
          {TABS.map((tab, idx) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                id={`${baseId}-tab-${tab.id}`}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${tab.id}`}
                className="mp-tab-btn"
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Locked-Height Panel Viewport (`ui-design` Rule 10: Zero Layout Shift in drawer; natural height inline) */}
        <div
          role="tabpanel"
          id={`${baseId}-panel-${activeTab}`}
          aria-labelledby={`${baseId}-tab-${activeTab}`}
          className={`mp-tabpanel-locked${inline ? ' is-inline' : ''}`}
        >
          {activeTab === 'quotas' ? (
            <div className="mp-panel-stack">
              <div className="mp-row-between">
                <span className="muted-text" style={{ fontSize: 13 }}>
                  {cards.length > 0
                    ? `共 ${cards.length} 张配额卡${activeQuotaCards.length > 0 ? ` · ${activeQuotaCards.length} 张已就绪` : ''}${unreadCards.length > 0 ? ` · ${unreadCards.length} 张待按需刷新` : ''}`
                    : '配额卡片（只读镜像）'}
                </span>
                {!dashboard?.heldKeyMode ? (
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={refreshingQuotas}
                    onClick={() => void magpiePlugin.refreshQuotas()}
                  >
                    <IconRefresh size={12} />
                    <span>{refreshingQuotas ? '刷新中…' : '手动刷新配额'}</span>
                  </button>
                ) : null}
              </div>

              {limit && (limit.dailyBudgetUsd !== undefined || limit.monthlyBudgetUsd !== undefined || limit.rpmLimit !== undefined || !limit.full) ? (
                <div className="mp-card">
                  <div className="mp-row-between">
                    <strong>当前 Caller Key 预算</strong>
                    <span className={`pill ${limit.full ? 'pill-ok' : 'pill-muted'}`}>
                      {limit.full ? 'Full Key' : '受限 Key'}
                    </span>
                  </div>
                  {(limit.dailyBudgetUsd !== undefined || limit.monthlyBudgetUsd !== undefined || limit.rpmLimit !== undefined) ? (
                    <div className="mp-kpi-strip tabular">
                      {limit.dailyBudgetUsd !== undefined ? (
                        <span>日耗：{formatMagpieOptionalUsd(limit.dailySpentUsd)} / {formatUsd(limit.dailyBudgetUsd)}</span>
                      ) : null}
                      {limit.monthlyBudgetUsd !== undefined ? (
                        <span>月耗：{formatMagpieOptionalUsd(limit.monthlySpentUsd)} / {formatUsd(limit.monthlyBudgetUsd)}</span>
                      ) : null}
                      {limit.rpmLimit !== undefined ? <span>RPM：{limit.rpmLimit}</span> : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {cards.length === 0 ? (
                <div className="mp-empty">
                  {loadingDashboard
                    ? '正在拉取云端 Magpie 配额卡片…'
                    : dashboard?.heldKeyMode
                      ? '受限 Key 不返回全局配额卡，请查看上方个人 Key 预算或切换至「用量账本」。'
                      : '当前网关未返回配额卡片。'}
                </div>
              ) : (
                <>
                  {activeQuotaCards.length > 0 ? (
                    <div className="mp-quota-grid">
                      {activeQuotaCards.map((card) => {
                        const accountId = cardAccountIdentity(card);
                        const wins = selectMagpieDisplayWindows(card);
                        const fallbackRemain = resolveMagpieQuotaRemainingPct(card.remainingPct, card.usedPct);
                        return (
                          <div key={card.id} className="mp-card">
                            <div className="mp-row-between">
                              <strong className="mp-card-title">{cleanMagpieCardTitle(card)}</strong>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                {card.stale ? <span className="pill pill-warn">数据过期</span> : null}
                                <span className="pill pill-muted">{card.provider}</span>
                              </span>
                            </div>
                            {accountId || card.plan ? (
                              <div className="mp-card-identity">
                                {accountId ? <span className="mp-card-account" title={accountId}>{accountId}</span> : null}
                                {card.plan ? <span className="mp-card-plan">{card.plan}</span> : null}
                              </div>
                            ) : null}

                            {card.balance ? (
                              <div className="mp-balance-row">
                                <span className="mp-balance-label">账户余额</span>
                                <strong className="mp-balance-val tabular">{card.balance}</strong>
                              </div>
                            ) : null}

                            {wins.length > 0 ? (
                              <div className="mp-windows-list">
                                {wins.map((w, wIdx) => {
                                  const wRemain = resolveMagpieQuotaRemainingPct(w.remainingPct, w.usedPct);
                                  const resetLabel = formatMagpieResetTime(w.resetsAt);
                                  return (
                                    <div key={`${card.id}-w-${wIdx}`} className="mp-window-item">
                                      <div className="mp-window-head">
                                        <span className="mp-window-name">{w.label || '配额窗口'}</span>
                                        <span className="mp-progress-val tabular">
                                          {wRemain !== null ? `剩余 ${wRemain}%` : '--'}
                                        </span>
                                      </div>
                                      <div className="mp-progress-track">
                                        <div
                                          className={`mp-progress-fill tone-${getMagpieQuotaTone(wRemain)}`}
                                          style={{ width: `${getMagpieQuotaWidthPct(wRemain)}%` }}
                                        />
                                      </div>
                                      {w.display || resetLabel ? (
                                        <div className="mp-window-meta tabular">
                                          {w.display ? <span>{w.display}</span> : null}
                                          {resetLabel ? <span>重置 {resetLabel}</span> : null}
                                        </div>
                                      ) : null}
                                    </div>
                                  );
                                })}
                              </div>
                            ) : fallbackRemain !== null ? (
                              <div className="mp-progress-wrap">
                                <div className="mp-progress-track">
                                  <div
                                    className={`mp-progress-fill tone-${getMagpieQuotaTone(fallbackRemain)}`}
                                    style={{ width: `${getMagpieQuotaWidthPct(fallbackRemain)}%` }}
                                  />
                                </div>
                                <span className="mp-progress-val tabular">剩余 {fallbackRemain}%</span>
                              </div>
                            ) : null}

                            {wins.length === 0 && card.resetsAt ? (
                              <div className="mp-card-sub tabular">
                                <span>重置：{formatMagpieResetTime(card.resetsAt)}</span>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {issueCards.length > 0 ? (
                    <div className="mp-quota-grid">
                      {issueCards.map((card) => {
                        const accountId = cardAccountIdentity(card);
                        return (
                          <div key={card.id} className="mp-card mp-card-issue">
                            <div className="mp-row-between">
                              <strong className="mp-card-title">{cleanMagpieCardTitle(card)}</strong>
                              <span className="pill pill-danger">状态异常</span>
                            </div>
                            {accountId ? (
                              <div className="mp-card-identity">
                                <span className="mp-card-account" title={accountId}>{accountId}</span>
                                <span className="mp-card-plan">{card.provider}</span>
                              </div>
                            ) : null}
                            <div className="mp-card-error">
                              <IconAlertFence size={13} />
                              <span>{card.error || '暂无可用配额窗口'}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {unreadCards.length > 0 ? (
                    <details className="mp-unread-disclosure">
                      <summary className="mp-unread-summary">
                        <span className="mp-unread-summary-left">
                          <IconChevronRight size={14} className="mp-unread-chev" />
                          <strong>按需拉取账号（{unreadCards.length} 个未查询）</strong>
                          {unreadProviders.map((p) => (
                            <span key={p} className="pill pill-muted">{p}</span>
                          ))}
                        </span>
                        <span className="mp-unread-hint">默认不自动轮询，点「手动刷新配额」拉取</span>
                      </summary>
                      <div className="mp-unread-list">
                        {unreadCards.map((card) => {
                          const accountId = cardAccountIdentity(card) || cleanMagpieCardTitle(card);
                          return (
                            <div key={card.id} className="mp-unread-row">
                              <span className="mp-unread-account" title={accountId}>{accountId}</span>
                              <span className="pill pill-muted">待刷新</span>
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {activeTab === 'usage' ? (
            <div className="mp-panel-stack">
              <div className="mp-row-between">
                <strong style={{ fontSize: 13.5 }}>云端总用量统计</strong>
                <SegmentedControl<MagpieUsageWindow>
                  ariaLabel="用量统计周期"
                  compact
                  value={win}
                  onChange={magpiePlugin.setWindow}
                  options={[
                    { value: '24h', label: '24 小时' },
                    { value: '7d', label: '7 天' },
                    { value: '30d', label: '30 天' },
                  ]}
                />
              </div>

              <div className="mp-kpi-grid tabular">
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">请求数{usageMismatchSuffix}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalCount(usageHealthy ? usage?.requests : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">总 Token{usageMismatchSuffix}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalTokens(usageHealthy ? usage?.totalTokens : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">估算费用</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalUsd(usageHealthy ? usage?.costUsd : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">缓存命中</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalTokens(usageHealthy ? usage?.cacheReadTokens : null)}</strong>
                </div>
              </div>

              <div className="mp-list-section">
                <div className="mp-subhead">最近请求账本 ({requests.length})</div>
                {requests.length === 0 ? (
                  <div className="mp-empty">暂无最近请求记录。</div>
                ) : (
                  <div className="mp-ledger-list">
                    {requests.slice(0, 20).map((row) => {
                      const rowTotalTokens =
                        row.totalTokens !== undefined
                          ? row.totalTokens
                          : row.inputTokens !== null || row.outputTokens !== null
                            ? (row.inputTokens ?? 0) + (row.outputTokens ?? 0)
                            : null;
                      return (
                        <div key={row.id} className="mp-ledger-row">
                          <div className="mp-row-between">
                            <strong className="mono" style={{ fontSize: 12.5 }}>{row.model}</strong>
                            <span className="tabular muted-text" style={{ fontSize: 12 }}>
                              {formatMagpieOptionalTokens(rowTotalTokens)}
                              {rowTotalTokens !== null ? ' tok' : ''}
                              {typeof row.cacheReadTokens === 'number' && row.cacheReadTokens > 0
                                ? ` · 缓存读 ${formatCompactTokens(row.cacheReadTokens)}`
                                : ''}
                              {row.costUsd !== undefined ? ` · ${formatMagpieOptionalUsd(row.costUsd)}` : ''}
                            </span>
                          </div>
                          <div className="mp-card-sub tabular">
                            {row.provider ? <span>{row.provider}</span> : null}
                            {row.latencyMs !== undefined ? <span>{Math.round(row.latencyMs)} ms</span> : null}
                            <span>{row.status ? `HTTP ${row.status}` : '--'}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {activeTab === 'trace' ? (
            <div className="mp-panel-stack">
              <div className="mp-kpi-grid tabular">
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">在途并发</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalCount(concurrencyHealthy ? concurrency?.active : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">排队等待</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalCount(concurrencyHealthy ? concurrency?.waiting : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">上游账号</span>
                  <strong className="mp-kpi-num">{accountsHealthy ? accounts.length : '--'}</strong>
                </div>
              </div>

              {accounts.length > 0 ? (
                <div className="mp-account-chips">
                  {accounts.slice(0, 12).map((acc) => (
                    <span key={acc.id} className={`pill ${acc.active ? 'pill-ok' : 'pill-muted'}`}>
                      {acc.label} ({acc.provider})
                    </span>
                  ))}
                </div>
              ) : null}

              <div className="mp-list-section">
                <div className="mp-subhead">实时网关追踪 ({traces.length})</div>
                {traces.length === 0 ? (
                  <div className="mp-empty">暂无最近路由追踪记录。</div>
                ) : (
                  <div className="mp-ledger-list">
                    {traces.slice(0, 20).map((tr) => {
                      const st = formatMagpieHttpStatus(tr.status, 'HTTP ');
                      return (
                        <div key={tr.id} className="mp-ledger-row">
                          <div className="mp-row-between">
                            <strong className="mono" style={{ fontSize: 12.5 }}>{tr.model || tr.path || tr.id}</strong>
                            <span className={`pill ${st.pillClass} tabular`}>
                              {st.label}
                              {tr.ttftMs !== undefined ? ` · TTFT ${Math.round(tr.ttftMs)}ms` : ''}
                            </span>
                          </div>
                          <div className="mp-card-sub">
                            {tr.provider ? <span>{tr.provider}</span> : null}
                            {tr.account ? <span>{tr.account}</span> : null}
                            {tr.latencyMs !== undefined ? <span className="tabular">{Math.round(tr.latencyMs)} ms</span> : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {activeTab === 'mcp' ? (
            <div className="mp-panel-stack">
              <p className="muted-text" style={{ margin: 0, fontSize: 13, lineHeight: 1.55 }}>
                按需启用云端 Magpie Streamable HTTP MCP 工具（如 web-search、vision、image）。仅在 Osmat 本地直连对话中生效。
              </p>
              {mcpServers.length === 0 ? (
                <div className="mp-empty">当前网关未暴露云端 MCP 服务列表。</div>
              ) : (
                <div className="mp-ledger-list">
                  {mcpServers.map((srv) => {
                    const enabled = config.enabledMcpServers.includes(srv.name);
                    return (
                      <div key={srv.name} className="mp-mcp-row">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <strong className="mono" style={{ fontSize: 13 }}>{srv.name}</strong>
                            {enabled ? <span className="pill pill-ok"><IconCheck size={10} /> 已启用</span> : null}
                          </div>
                          <div className="muted-text" style={{ fontSize: 12 }}>
                            {srv.description || srv.endpoint}
                          </div>
                        </div>
                        <div style={{ display: 'inline-flex', gap: 6, flexShrink: 0 }}>
                          {enabled ? (
                            <button
                              type="button"
                              className="btn btn-compact btn-subtle"
                              disabled={testingServer === srv.name}
                              onClick={() => void handleQuickMcpPing(srv.name)}
                            >
                              <span>{testingServer === srv.name ? '探测…' : '测试'}</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className={`btn btn-compact ${enabled ? 'btn-subtle' : 'btn-primary'}`}
                            disabled={savingConfig}
                            onClick={() => void magpiePlugin.toggleMcpServer(srv.name)}
                          >
                            <span>{enabled ? '关闭' : '启用'}</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {mcpTestOutput ? <ScrollableCodeRegion className="ah-code-pre mono" aria-label="MCP 测试输出">{mcpTestOutput}</ScrollableCodeRegion> : null}
            </div>
          ) : null}
        </div>
      </div>
  );

  if (inline) return telemetryBody;

  return (
    <BottomSheet
      open={magpiePlugin.sheetOpen}
      onClose={() => magpiePlugin.setSheetOpen(false)}
      title="Magpie 云端遥测"
    >
      {telemetryBody}
    </BottomSheet>
  );
}

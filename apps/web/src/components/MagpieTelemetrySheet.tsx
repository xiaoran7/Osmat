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
import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import '../styles/magpie-plugin.css';
import '../i18n/registerMagpieMessages';
import { useI18n } from '../i18n/messages';
import { formatCompactTokens, formatUsd } from '../lib/agenthubRemoteClient';
import {
  canRefreshMagpie,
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
  getMagpieSectionAvailabilities,
  isMagpieAccountsHealthy,
  partitionMagpieQuotaCards,
  pickMagpieUnavailableMessage,
  resolveMagpieQuotaRemainingPct,
  selectMagpieDisplayWindows,
} from '../lib/magpieStageHelpers';
import type { MagpiePluginStore, MagpieUsageWindow } from '../state/useMagpiePluginStore';
import { useAbortableProbe } from '../utils/useAbortableProbe';
import { IconAlertFence, IconCheck, IconChevronRight, IconRefresh, IconSliders } from './Icons';
import { BottomSheet, SegmentedControl } from './Primitives';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

type MagpieTabId = 'quotas' | 'usage' | 'trace' | 'mcp';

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
  const { locale, m } = useI18n();
  const tabs: ReadonlyArray<{ id: MagpieTabId; label: string }> = [
    { id: 'quotas', label: m.mpTabQuotas },
    { id: 'usage', label: m.mpTabUsage },
    { id: 'trace', label: m.mpTabTrace },
    { id: 'mcp', label: m.mpTabMcp },
  ];
  const baseId = useId().replace(/:/g, '');
  const [activeTab, setActiveTab] = useState<MagpieTabId>('quotas');
  const {
    activeKey: testingServer,
    result: mcpTestOutput,
    run: runMcpProbe,
    invalidate: invalidateMcpProbe,
  } = useAbortableProbe<string, string>();

  const { config, dashboard, loadingDashboard, refreshingQuotas, savingConfig, window: win } = magpiePlugin;
  const telemetryVersion = magpiePlugin.telemetryVersion ?? 0;
  const refreshError = magpiePlugin.dashboardError || magpiePlugin.statuslineError || null;
  const hasHealthySnapshot = Boolean(dashboard?.ok);
  const errorMessage = refreshError || dashboard?.error || null;
  const canRefresh = canRefreshMagpie(config);
  const isConnected = canRefresh && hasHealthySnapshot && !errorMessage;
  const hasErrorState = Boolean(errorMessage) || Boolean(dashboard && !dashboard.ok);

  useEffect(() => {
    invalidateMcpProbe();
  }, [config.enabled, config.effectiveBaseUrl, telemetryVersion]);

  useEffect(() => {
    if (!inline || !config.enabled) return;
    if (!canRefresh) return;
    void magpiePlugin.refreshDashboard(win);
  }, [inline, config.enabled, canRefresh, config.effectiveBaseUrl, win, telemetryVersion, magpiePlugin.refreshDashboard]);

  const handleTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextTab = tabs[nextIdx]!;
    setActiveTab(nextTab.id);
    document.getElementById(`${baseId}-tab-${nextTab.id}`)?.focus();
  };

  const handleQuickMcpPing = async (serverName: string) => {
    if (!canRefresh) return;
    await runMcpProbe(async (signal) => {
      const res = await magpiePlugin.listMcpTools(serverName, { signal });
      return formatMagpieMcpTestOutput(serverName, res, locale);
    }, serverName);
  };

  const cards = dashboard?.quotas?.cards ?? [];
  const { unreadCards, activeQuotaCards, issueCards } = partitionMagpieQuotaCards(cards);
  const unreadProviders = Array.from(new Set(unreadCards.map((c) => c.provider)));
  const degradedSet = new Set(dashboard?.degradedEndpoints ?? []);
  const sectionAvailability = getMagpieSectionAvailabilities({ config, dashboard, loadingDashboard, degradedSet });
  const usage = dashboard?.usage ?? null;
  const requests = dashboard?.recentRequests ?? [];
  const concurrency = dashboard?.concurrency ?? null;
  const accounts = dashboard?.accounts ?? [];
  const traces = dashboard?.trace ?? [];
  const mcpServers = dashboard?.mcpServers ?? [];
  const limit = dashboard?.limit ?? null;
  const usageHealthy = Boolean(dashboard && usage && usage.ok !== false && !degradedSet.has('usage'));
  const concurrencyHealthy = Boolean(dashboard && concurrency && concurrency.ok !== false && !degradedSet.has('concurrency'));
  const accountsHealthy = isMagpieAccountsHealthy(dashboard, degradedSet);
  const usageWindowMismatch = Boolean(usage?.window && usage.window !== win);
  const usageMismatchSuffix = usageWindowMismatch ? m.mpStaleSnapshotSuffix(usage!.window) : '';

  const telemetryBody = (
      <div className="mp-telemetry-shell">
        {/* Top Meta Bar */}
        <div className="mp-telemetry-top">
          <div className="mp-telemetry-host">
            <span className={`remote-status-dot ${isConnected ? 'online' : ''}`} />
            <span className="mono">{config.effectiveBaseUrl || m.mpUnconfiguredAddress}</span>
            {!config.enabled ? (
              <span className="pill pill-muted">{locale === 'en' ? 'Disabled' : '未启用'}</span>
            ) : !canRefresh ? (
              <span className="pill pill-warn">{m.mpUnconfiguredStatus}</span>
            ) : hasErrorState ? (
              <span className="pill pill-warn">{hasHealthySnapshot ? m.mpStaleData : m.mpSyncFailed}</span>
            ) : null}
            {dashboard?.hello?.version ? <span className="pill pill-muted mono">v{dashboard.hello.version}</span> : null}
            {dashboard?.probedAt ? <span className="muted-text tabular" style={{ fontSize: 11.5 }}>{m.mpSyncedAt(formatMagpieProbedAt(dashboard.probedAt))}</span> : null}
          </div>
          <div className="mp-telemetry-top-actions">
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={!canRefresh || loadingDashboard}
              onClick={() => void magpiePlugin.refreshDashboard(win, { forceRefresh: true })}
            >
              <IconRefresh size={13} />
              <span>{loadingDashboard ? m.mpSyncing : m.mpRefresh}</span>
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
              <span>{m.mpConfigBtn}</span>
            </button>
          </div>
        </div>

        {/* Held Key / Error / Degraded Notices */}
        {dashboard?.heldKeyMode ? (
          <div className="mp-held-banner" role="status">
            <IconAlertFence size={15} />
            <span>{m.mpHeldBannerText}</span>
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
            <span>{m.mpDegradedEndpoints(dashboard.degradedEndpoints.join(', '))}</span>
          </div>
        ) : null}

        {/* Accessible Single-Row Tablist (`modern-web-guidance` `tabs` pattern) */}
        <div className="mp-tablist" role="tablist" aria-label={m.mpTablistAria}>
          {tabs.map((tab, idx) => {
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
                  {sectionAvailability.quotas === 'ready' && cards.length > 0
                    ? m.mpQuotaCardsSummary(cards.length, activeQuotaCards.length, unreadCards.length)
                    : m.mpQuotaCardsMirror}
                </span>
                {!dashboard?.heldKeyMode ? (
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={!canRefresh || refreshingQuotas}
                    onClick={() => void magpiePlugin.refreshQuotas()}
                  >
                    <IconRefresh size={12} />
                    <span>{refreshingQuotas ? m.mpRefreshingQuotas : m.mpManualRefreshQuotas}</span>
                  </button>
                ) : null}
              </div>

              {limit && (limit.dailyBudgetUsd !== undefined || limit.monthlyBudgetUsd !== undefined || limit.rpmLimit !== undefined || !limit.full) ? (
                <div className="mp-card">
                  <div className="mp-row-between">
                    <strong>{m.mpCallerKeyBudgetTitle}</strong>
                    <span className={`pill ${limit.full ? 'pill-ok' : 'pill-muted'}`}>
                      {limit.full ? 'Full Key' : m.mpRestrictedKey}
                    </span>
                  </div>
                  {(limit.dailyBudgetUsd !== undefined || limit.monthlyBudgetUsd !== undefined || limit.rpmLimit !== undefined) ? (
                    <div className="mp-kpi-strip tabular">
                      {limit.dailyBudgetUsd !== undefined ? (
                        <span>{m.mpDailySpentLabel}{formatMagpieOptionalUsd(limit.dailySpentUsd)} / {formatUsd(limit.dailyBudgetUsd)}</span>
                      ) : null}
                      {limit.monthlyBudgetUsd !== undefined ? (
                        <span>{m.mpMonthlySpentLabel}{formatMagpieOptionalUsd(limit.monthlySpentUsd)} / {formatUsd(limit.monthlyBudgetUsd)}</span>
                      ) : null}
                      {limit.rpmLimit !== undefined ? <span>RPM: {limit.rpmLimit}</span> : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {sectionAvailability.quotas !== 'ready' || cards.length === 0 ? (
                <div className="mp-empty">
                  {sectionAvailability.quotas !== 'ready'
                    ? (dashboard?.heldKeyMode && sectionAvailability.quotas === 'degraded'
                        ? m.mpHeldKeyNoGlobalQuotas
                        : pickMagpieUnavailableMessage(sectionAvailability.quotas, config.enabled, {
                            disabled: m.mpEnableInSettingsHint,
                            unconfigured: m.mpUnconfiguredGatewayHint,
                            loading: m.mpLoadingQuotaCards,
                            degraded: m.mpQuotasDegraded,
                            unsynced: m.mpQuotasUnavailable,
                          }))
                    : dashboard?.heldKeyMode
                      ? m.mpHeldKeyNoGlobalQuotas
                      : m.mpNoQuotaCards}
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
                                {card.stale ? <span className="pill pill-warn">{m.mpStaleData}</span> : null}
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
                                <span className="mp-balance-label">{m.mpAccountBalance}</span>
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
                                        <span className="mp-window-name">{w.label || m.mpQuotaWindowFallback}</span>
                                        <span className="mp-progress-val tabular">
                                          {wRemain !== null ? m.mpRemainingPct(wRemain) : '--'}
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
                                          {resetLabel ? <span>{m.mpResetPrefix}{resetLabel}</span> : null}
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
                                <span className="mp-progress-val tabular">{m.mpRemainingPct(fallbackRemain)}</span>
                              </div>
                            ) : null}

                            {wins.length === 0 && card.resetsAt ? (
                              <div className="mp-card-sub tabular">
                                <span>{m.mpResetColonPrefix}{formatMagpieResetTime(card.resetsAt)}</span>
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
                              <span className="pill pill-danger">{m.mpStatusIssue}</span>
                            </div>
                            {accountId ? (
                              <div className="mp-card-identity">
                                <span className="mp-card-account" title={accountId}>{accountId}</span>
                                <span className="mp-card-plan">{card.provider}</span>
                              </div>
                            ) : null}
                            <div className="mp-card-error">
                              <IconAlertFence size={13} />
                              <span>{card.error || m.mpNoQuotaWindowFallback}</span>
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
                          <strong>{m.mpUnreadAccountsTitle(unreadCards.length)}</strong>
                          {unreadProviders.map((p) => (
                            <span key={p} className="pill pill-muted">{p}</span>
                          ))}
                        </span>
                        <span className="mp-unread-hint">{m.mpUnreadHint}</span>
                      </summary>
                      <div className="mp-unread-list">
                        {unreadCards.map((card) => {
                          const accountId = cardAccountIdentity(card) || cleanMagpieCardTitle(card);
                          return (
                            <div key={card.id} className="mp-unread-row">
                              <span className="mp-unread-account" title={accountId}>{accountId}</span>
                              <span className="pill pill-muted">{m.mpPendingRefresh}</span>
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
                <strong style={{ fontSize: 13.5 }}>{m.mpCloudUsageTitle}</strong>
                <SegmentedControl<MagpieUsageWindow>
                  ariaLabel={m.mpUsageWindowAria}
                  compact
                  value={win}
                  onChange={magpiePlugin.setWindow}
                  options={[
                    { value: '24h', label: m.mpWin24h },
                    { value: '7d', label: m.mpWin7d },
                    { value: '30d', label: m.mpWin30d },
                  ]}
                />
              </div>

              <div className="mp-kpi-grid tabular">
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiRequests}{usageMismatchSuffix}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalCount(usageHealthy ? usage?.requests : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiTotalTokens}{usageMismatchSuffix}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalTokens(usageHealthy ? usage?.totalTokens : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiEstCost}{usageMismatchSuffix}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalUsd(usageHealthy ? usage?.costUsd : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiCacheHit}{usageMismatchSuffix}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalTokens(usageHealthy ? usage?.cacheReadTokens : null)}</strong>
                </div>
              </div>

              <div className="mp-list-section">
                <div className="mp-subhead">
                  {m.mpRecentRequestsTitle(sectionAvailability.requests === 'ready' ? requests.length : '--')}
                </div>
                {sectionAvailability.requests !== 'ready' ? (
                  <div className="mp-empty">
                    {pickMagpieUnavailableMessage(sectionAvailability.requests, config.enabled, {
                      disabled: m.mpEnableInSettingsHint,
                      unconfigured: m.mpUnconfiguredGatewayHint,
                      loading: m.mpLoadingSection,
                      degraded: m.mpRequestsDegraded,
                      unsynced: m.mpRequestsUnavailable,
                    })}
                  </div>
                ) : requests.length === 0 ? (
                  <div className="mp-empty">{m.mpNoRecentRequests}</div>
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
                                ? `${m.mpCacheReadPrefix}${formatCompactTokens(row.cacheReadTokens)}`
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
                  <span className="mp-kpi-label">{m.mpKpiInFlight}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalCount(concurrencyHealthy ? concurrency?.active : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiWaiting}</span>
                  <strong className="mp-kpi-num">{formatMagpieOptionalCount(concurrencyHealthy ? concurrency?.waiting : null)}</strong>
                </div>
                <div className="mp-kpi-tile">
                  <span className="mp-kpi-label">{m.mpKpiUpstreamAccounts}</span>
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
                <div className="mp-subhead">
                  {m.mpLiveTraceTitle(sectionAvailability.traces === 'ready' ? traces.length : '--')}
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
                {m.mpMcpIntro}
              </p>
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
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <strong className="mono" style={{ fontSize: 13 }}>{srv.name}</strong>
                            {enabled ? <span className="pill pill-ok"><IconCheck size={10} /> {m.mpEnabledBadge}</span> : null}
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
                              <span>{testingServer === srv.name ? m.mpTestingShort : m.mpTestBtn}</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className={`btn btn-compact ${enabled ? 'btn-subtle' : 'btn-primary'}`}
                            disabled={savingConfig}
                            onClick={() => void magpiePlugin.toggleMcpServer(srv.name)}
                          >
                            <span>{enabled ? m.mpDisableBtn : m.mpEnableBtn}</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {mcpTestOutput ? <ScrollableCodeRegion className="ah-code-pre mono" aria-label={m.mpMcpTestOutputAria}>{mcpTestOutput}</ScrollableCodeRegion> : null}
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
      title={m.mpTelemetrySheetTitle}
    >
      {telemetryBody}
    </BottomSheet>
  );
}

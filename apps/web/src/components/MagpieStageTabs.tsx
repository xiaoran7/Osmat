/**
 * Osmat — Quotas & Usage/Ledger Tab Panels extracted from `MagpieStage.tsx` (`MagpieStageTabs.tsx`).
 * Keeps `MagpieStage.tsx` well below the 800-line ceiling while preserving honest telemetry rendering.
 * Author: Tanner
 */
import type {
  MagpieKeyLimitResponse,
  MagpieQuotaCard,
  MagpieUsageRequestRow,
  MagpieUsageSummaryResponse,
} from '@osmat/protocol';
import { getMessages, useI18n } from '../i18n/messages';
import { formatCompactTokens, formatUsd } from '../lib/agenthubRemoteClient';
import {
  cardAccountIdentity,
  cleanMagpieCardTitle,
  formatMagpieHttpStatus,
  formatMagpieOptionalCount,
  formatMagpieOptionalTokens,
  formatMagpieOptionalUsd,
  formatMagpieResetTime,
  getMagpieQuotaScaleX,
  getMagpieQuotaTone,
  pickMagpieUnavailableMessage,
  resolveMagpieQuotaRemainingPct,
  selectMagpieDisplayWindows,
  type MagpieSectionAvailability,
} from '../lib/magpieStageHelpers';
import type { MagpieUsageWindow } from '../state/useMagpiePluginStore';
import { IconChevronRight } from './Icons';
import { SegmentedControl } from './Primitives';

export interface MagpieStageQuotasTabProps {
  isEn: boolean;
  enabled: boolean;
  loadingDashboard: boolean;
  limit: MagpieKeyLimitResponse | null;
  activeQuotaCards: MagpieQuotaCard[];
  issueCards: MagpieQuotaCard[];
  unreadCards: MagpieQuotaCard[];
  quotasAvailability?: MagpieSectionAvailability;
  heldKeyMode?: boolean;
}

export function MagpieStageQuotasTab({
  isEn,
  enabled,
  loadingDashboard,
  limit,
  activeQuotaCards,
  issueCards,
  unreadCards,
  quotasAvailability,
  heldKeyMode = false,
}: MagpieStageQuotasTabProps) {
  const m = getMessages(isEn ? 'en' : 'zh');
  const availability: MagpieSectionAvailability =
    quotasAvailability ?? (!enabled ? 'unconfigured' : loadingDashboard ? 'loading' : 'ready');
  const isReady = availability === 'ready';
  return (
    <div className="mp-pane">
      {limit && (limit.dailyBudgetUsd !== undefined || limit.monthlyBudgetUsd !== undefined || limit.rpmLimit !== undefined || !limit.full) ? (
        <div className="mp-card">
          <div className="mp-card-head">
            <strong>{m.mpCallerKeyBudgetWithLabel(limit.label)}</strong>
            <span className={`pill ${limit.full ? 'pill-ok' : 'pill-muted'}`}>
              {limit.full ? 'Full Key' : m.mpRestrictedKey}
            </span>
          </div>
          <div className="mp-kpi-row">
            {limit.dailyBudgetUsd !== undefined ? (
              <div className="mp-kpi-tile">
                <span className="mp-kpi-label">{m.mpDailyBudgetHeader}</span>
                <strong className="mp-kpi-val tabular">
                  {formatMagpieOptionalUsd(limit.dailySpentUsd)} / {formatUsd(limit.dailyBudgetUsd)}
                </strong>
              </div>
            ) : null}
            {limit.monthlyBudgetUsd !== undefined ? (
              <div className="mp-kpi-tile">
                <span className="mp-kpi-label">{m.mpMonthlyBudgetHeader}</span>
                <strong className="mp-kpi-val tabular">
                  {formatMagpieOptionalUsd(limit.monthlySpentUsd)} / {formatUsd(limit.monthlyBudgetUsd)}
                </strong>
              </div>
            ) : null}
            {limit.rpmLimit !== undefined ? (
              <div className="mp-kpi-tile">
                <span className="mp-kpi-label">{m.mpRpmLimitHeader}</span>
                <strong className="mp-kpi-val tabular">{limit.rpmLimit}</strong>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {isReady && activeQuotaCards.length > 0 ? (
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
                    {card.stale ? <span className="pill pill-warn">{m.mpStaleData}</span> : null}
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
                            <span className="mp-quota-win-label">{w.label || m.mpWindowQuotaFallback}</span>
                            <span className="mp-quota-win-val tabular">
                              {w.display ? w.display : remain !== null ? m.mpRemainingShortPct(remain) : '--'}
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
                      <span className="mp-quota-win-label">{m.mpRemainingAvail}</span>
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
          {!isReady
            ? (heldKeyMode && availability === 'degraded'
                ? m.mpHeldKeyNoGlobalQuotas
                : pickMagpieUnavailableMessage(availability, enabled, {
                    disabled: m.mpEnableInSettingsHint,
                    unconfigured: m.mpUnconfiguredGatewayHint,
                    loading: m.mpLoadingQuotaSnap,
                    degraded: m.mpQuotasDegraded,
                    unsynced: m.mpQuotasUnavailable,
                  }))
            : heldKeyMode
              ? m.mpHeldKeyNoGlobalQuotas
              : m.mpNoActiveQuotaCardsHint}
        </div>
      )}

      {isReady && issueCards.length > 0 ? (
        <div className="mp-card">
          <div className="mp-card-head">
            <strong>{m.mpIssueAccountsTitle(issueCards.length)}</strong>
          </div>
          <div className="mp-ledger-list">
            {issueCards.map((c) => (
              <div key={c.id} className="mp-ledger-row">
                <div className="mp-ledger-main">
                  <strong>{cleanMagpieCardTitle(c)}</strong>
                  <span className="mp-muted">{c.error || m.mpQuotaFetchFailedFallback}</span>
                </div>
                <span className="pill pill-warn">{c.provider}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {isReady && unreadCards.length > 0 ? (
        <details className="mp-unread-details">
          <summary className="mp-unread-summary">
            <span>{m.mpUnreadAccountsStage(unreadCards.length)}</span>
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
  );
}

export interface MagpieStageUsageTabProps {
  win: MagpieUsageWindow;
  onChangeWindow: (win: MagpieUsageWindow) => void;
  usage: MagpieUsageSummaryResponse | null;
  usageHealthy?: boolean;
  usageWindowMismatch?: boolean;
  usageWindowLabel?: string;
  requests: MagpieUsageRequestRow[];
  requestsAvailability?: MagpieSectionAvailability;
  enabled?: boolean;
}

export function MagpieStageUsageTab({
  win,
  onChangeWindow,
  usage,
  usageHealthy,
  usageWindowMismatch,
  usageWindowLabel,
  requests,
  requestsAvailability = 'ready',
  enabled = true,
}: MagpieStageUsageTabProps) {
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
  const isUsageHealthy = usageHealthy ?? Boolean(usage && usage.ok !== false);
  const windowMismatch = usageWindowMismatch ?? Boolean(usage?.window && usage.window !== win);
  const windowSuffix = isUsageHealthy && windowMismatch
    ? (usage?.window ? m.mpStaleSnapshotSuffix(usage.window) : usageWindowLabel ? ` (${usageWindowLabel})` : '')
    : '';
  return (
    <div className="mp-pane">
      <div className="mp-pane-head">
        <SegmentedControl<MagpieUsageWindow>
          ariaLabel={m.mpStatsWindowAria}
          compact
          value={win}
          onChange={onChangeWindow}
          options={[
            { value: '24h', label: m.mpWin24h },
            { value: '7d', label: m.mpWin7dRecent },
            { value: '30d', label: m.mpWin30dRecent },
          ]}
        />
        {usage ? (
          <span className="mp-muted tabular">
            {m.mpUsageLineSummary(
              formatMagpieOptionalTokens(isUsageHealthy ? usage.inputTokens : null),
              formatMagpieOptionalTokens(isUsageHealthy ? usage.outputTokens : null),
              formatMagpieOptionalTokens(isUsageHealthy ? usage.cacheReadTokens : null),
            )}
            {windowSuffix}
          </span>
        ) : null}
      </div>

      {usage && !isUsageHealthy ? (
        <div className="mp-card">
          <div className="mp-empty">
            {isEn
              ? 'Usage breakdown is unavailable while the usage endpoint is degraded.'
              : '用量接口当前降级，暂不展示模型与渠道分布明细。'}
          </div>
        </div>
      ) : usage && (usage.byModel.length > 0 || usage.byProvider.length > 0) ? (
        <div className="mp-breakdown-grid">
          {usage.byModel.length > 0 ? (
            <div className="mp-card">
              <div className="mp-card-head">
                <strong>{m.mpByModelTitle}{windowSuffix}</strong>
                <span className="mp-muted tabular">{m.mpModelsCount(usage.byModel.length)}</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                {(() => {
                  const top = [...usage.byModel].sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1)).slice(0, 8);
                  const maxTok = Math.max(1, ...top.map((r) => r.totalTokens ?? 0));
                  return top.map((row) => {
                    const widthPct = row.totalTokens !== null && row.totalTokens > 0
                      ? Math.max(4, Math.round((row.totalTokens / maxTok) * 100))
                      : 0;
                    return (
                      <div key={row.key} className="mp-bar-row">
                        <div className="mp-bar-head">
                          <span className="mp-bar-label mono" title={row.label || row.key}>{row.label || row.key}</span>
                          <span className="mp-bar-val tabular">
                            {m.mpRequestsCount(formatMagpieOptionalCount(row.requests))} · {formatMagpieOptionalTokens(row.totalTokens)} · {formatMagpieOptionalUsd(row.costUsd)}
                          </span>
                        </div>
                        <div className="mp-bar-track">
                          <div className="mp-bar-fill" style={{ width: `${widthPct}%` }} />
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          ) : null}

          {usage.byProvider.length > 0 ? (
            <div className="mp-card">
              <div className="mp-card-head">
                <strong>{m.mpByProviderTitle}{windowSuffix}</strong>
                <span className="mp-muted tabular">{m.mpProvidersCount(usage.byProvider.length)}</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                {(() => {
                  const top = [...usage.byProvider].sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1)).slice(0, 8);
                  const maxTok = Math.max(1, ...top.map((r) => r.totalTokens ?? 0));
                  return top.map((row) => {
                    const widthPct = row.totalTokens !== null && row.totalTokens > 0
                      ? Math.max(4, Math.round((row.totalTokens / maxTok) * 100))
                      : 0;
                    return (
                      <div key={row.key} className="mp-bar-row">
                        <div className="mp-bar-head">
                          <span className="mp-bar-label">{row.label || row.key}</span>
                          <span className="mp-bar-val tabular">
                            {m.mpRequestsCount(formatMagpieOptionalCount(row.requests))} · {formatMagpieOptionalTokens(row.totalTokens)} · {formatMagpieOptionalUsd(row.costUsd)}
                          </span>
                        </div>
                        <div className="mp-bar-track">
                          <div className="mp-bar-fill" style={{ width: `${widthPct}%` }} />
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mp-card">
        <div className="mp-card-head">
          <strong>{m.mpRecentRequestsTitle(requestsAvailability === 'ready' ? requests.length : '--')}</strong>
        </div>
        {requestsAvailability !== 'ready' ? (
          <div className="mp-empty">
            {pickMagpieUnavailableMessage(requestsAvailability, enabled, {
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
            {requests.slice(0, 30).map((r) => {
              const st = formatMagpieHttpStatus(r.status);
              return (
                <div key={r.id} className="mp-ledger-row">
                  <div className="mp-ledger-main">
                    <strong className="mono">{r.model}</strong>
                    <span className="mp-muted tabular">
                      {r.account || r.provider || 'default'} · ↑{formatMagpieOptionalTokens(r.inputTokens)} ↓{formatMagpieOptionalTokens(r.outputTokens)}
                      {r.cacheReadTokens && r.cacheReadTokens > 0 ? `${m.mpCacheShortPrefix}${formatCompactTokens(r.cacheReadTokens)}` : ''}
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
  );
}

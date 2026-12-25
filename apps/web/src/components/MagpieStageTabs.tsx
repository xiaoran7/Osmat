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
  resolveMagpieQuotaRemainingPct,
  selectMagpieDisplayWindows,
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
}

export function MagpieStageQuotasTab({
  isEn,
  enabled,
  loadingDashboard,
  limit,
  activeQuotaCards,
  issueCards,
  unreadCards,
}: MagpieStageQuotasTabProps) {
  return (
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
                  {formatMagpieOptionalUsd(limit.dailySpentUsd)} / {formatUsd(limit.dailyBudgetUsd)}
                </strong>
              </div>
            ) : null}
            {limit.monthlyBudgetUsd !== undefined ? (
              <div className="mp-kpi-tile">
                <span className="mp-kpi-label">月耗 / 月限额</span>
                <strong className="mp-kpi-val tabular">
                  {formatMagpieOptionalUsd(limit.monthlySpentUsd)} / {formatUsd(limit.monthlyBudgetUsd)}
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
            : !enabled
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
  );
}

export interface MagpieStageUsageTabProps {
  win: MagpieUsageWindow;
  onChangeWindow: (win: MagpieUsageWindow) => void;
  usage: MagpieUsageSummaryResponse | null;
  requests: MagpieUsageRequestRow[];
}

export function MagpieStageUsageTab({
  win,
  onChangeWindow,
  usage,
  requests,
}: MagpieStageUsageTabProps) {
  return (
    <div className="mp-pane">
      <div className="mp-pane-head">
        <SegmentedControl<MagpieUsageWindow>
          ariaLabel="统计时间窗口"
          compact
          value={win}
          onChange={onChangeWindow}
          options={[
            { value: '24h', label: '24 小时' },
            { value: '7d', label: '近 7 天' },
            { value: '30d', label: '近 30 天' },
          ]}
        />
        {usage ? (
          <span className="mp-muted tabular">
            输入 {formatMagpieOptionalTokens(usage.ok !== false ? usage.inputTokens : null)} · 输出 {formatMagpieOptionalTokens(usage.ok !== false ? usage.outputTokens : null)} · 缓存命中 {formatMagpieOptionalTokens(usage.ok !== false ? usage.cacheReadTokens : null)}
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
                            {formatMagpieOptionalCount(row.requests)} 次 · {formatMagpieOptionalTokens(row.totalTokens)} · {formatMagpieOptionalUsd(row.costUsd)}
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
                <strong>按渠道 / 供应商分布</strong>
                <span className="mp-muted tabular">{usage.byProvider.length} 个渠道</span>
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
                            {formatMagpieOptionalCount(row.requests)} 次 · {formatMagpieOptionalTokens(row.totalTokens)} · {formatMagpieOptionalUsd(row.costUsd)}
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
                      {r.account || r.provider || 'default'} · ↑{formatMagpieOptionalTokens(r.inputTokens)} ↓{formatMagpieOptionalTokens(r.outputTokens)}
                      {r.cacheReadTokens && r.cacheReadTokens > 0 ? ` · 缓存 ${formatCompactTokens(r.cacheReadTokens)}` : ''}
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

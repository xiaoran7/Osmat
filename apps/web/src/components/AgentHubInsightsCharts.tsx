/**
 * Accessible Insights Charts (`AgentHubInsightsCharts.tsx`).
 * Provides WCAG 2.2 Level A compliant Trend Bar Chart and 90-day Activity Heatmap
 * with semantic landmarks, roving-tabindex keyboard navigation, non-color error cues,
 * polite live readouts, and visually-hidden data tables.
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { getMessages, useI18n, type OsmatLocale } from '../i18n/messages';
import {
  asFiniteNonNegative,
  formatOptionalCallsUnit,
  formatOptionalCompactTokens,
  formatOptionalCount,
  formatOptionalTokensWithUnit,
  formatOptionalUsd,
} from '../lib/agenthubInsightsFormatting';
import {
  formatCompactTokens,
  type RemoteUsageDayPoint,
  type RemoteUsageSeriesPoint,
} from '../lib/agenthubRemoteClient';

export type InsightsChartMetric = 'cost' | 'tokens' | 'calls';

export const MAX_TREND_BUCKETS = 28;
export const MAX_HEATMAP_DAYS = 90;

function getMetricLabel(metric: InsightsChartMetric, locale: OsmatLocale): string {
  const m = getMessages(locale);
  if (metric === 'cost') return m.ahInsightsMetricCost;
  if (metric === 'calls') return m.ahInsightsMetricCalls;
  return 'Tokens';
}

function safeNonNegative(value: number | undefined | null): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function seriesMetricValue(pt: RemoteUsageSeriesPoint, metric: InsightsChartMetric): number {
  if (metric === 'cost') return safeNonNegative(pt.cost);
  if (metric === 'calls') return safeNonNegative(pt.calls);
  return safeNonNegative(pt.tokens);
}

function formatMetricPrimary(
  pt: RemoteUsageSeriesPoint,
  metric: InsightsChartMetric,
  locale: OsmatLocale = 'zh',
): string {
  if (metric === 'cost') return formatOptionalUsd(pt.cost);
  if (metric === 'calls') return formatOptionalCallsUnit(pt.calls, locale);
  return formatOptionalTokensWithUnit(pt.tokens);
}

export function formatTrendBucketTime(t: number | undefined | null, idx: number): string {
  if (typeof t === 'number' && Number.isFinite(t) && t > 0) {
    const d = new Date(t);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
  }
  return `#${idx + 1}`;
}

export function formatTrendBucketLabel(
  pt: RemoteUsageSeriesPoint,
  idx: number,
  locale: OsmatLocale = 'zh',
): string {
  const m = getMessages(locale);
  const timeLabel = formatTrendBucketTime(pt.t, idx);
  const errors = asFiniteNonNegative(pt.errors);
  const base = `${timeLabel}: ${formatOptionalCallsUnit(pt.calls, locale)} · ${formatOptionalTokensWithUnit(pt.tokens)} · ${formatOptionalUsd(pt.cost)}`;
  return errors !== null && errors > 0 ? `${base} · ${m.ahInsightsKpiErrors(errors)}` : base;
}

export function summarizeTrendSeries(
  points: ReadonlyArray<RemoteUsageSeriesPoint>,
  metric: InsightsChartMetric,
  locale: OsmatLocale = 'zh',
): string {
  const m = getMessages(locale);
  if (points.length === 0) return m.ahInsightsTrendSummaryEmpty;
  let peakIdx = 0;
  let peakVal = -1;
  let errorBuckets = 0;
  let totalErrors = 0;
  let missingMetric = false;
  let missingErrors = false;
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]!;
    const val = seriesMetricValue(pt, metric);
    missingMetric ||= asFiniteNonNegative(pt[metric]) === null;
    missingErrors ||= asFiniteNonNegative(pt.errors) === null;
    if (val > peakVal) {
      peakVal = val;
      peakIdx = i;
    }
    const errs = safeNonNegative(pt.errors);
    if (errs > 0) {
      errorBuckets += 1;
      totalErrors += errs;
    }
  }
  let errorText =
    errorBuckets > 0 ? m.ahInsightsTrendErrorBuckets(errorBuckets, totalErrors)
      : missingErrors ? m.ahInsightsTrendUnknownErrors : m.ahInsightsTrendNoErrors;
  if (errorBuckets > 0 && missingErrors) errorText = m.ahInsightsKnownOnly(errorText);
  let peakText =
    peakVal > 0
      ? m.ahInsightsTrendPeak(formatTrendBucketTime(points[peakIdx]!.t, peakIdx), formatMetricPrimary(points[peakIdx]!, metric, locale))
      : missingMetric ? m.ahInsightsTrendUnknownUsage : m.ahInsightsTrendNoUsage;
  if (peakVal > 0 && missingMetric) peakText = m.ahInsightsKnownOnly(peakText);
  return m.ahInsightsTrendSummary(points.length, getMetricLabel(metric, locale), peakText, errorText);
}

export function formatHeatmapDayLabel(
  day: RemoteUsageDayPoint,
  idx: number,
  locale: OsmatLocale = 'zh',
): string {
  const m = getMessages(locale);
  const dateLabel = typeof day.date === 'string' && day.date.trim() ? day.date.trim() : m.ahInsightsHeatmapDayFallback(idx + 1);
  const errors = asFiniteNonNegative(day.errors);
  const base = `${dateLabel}: ${formatOptionalCallsUnit(day.calls, locale)} · ${formatOptionalTokensWithUnit(day.tokens)} · ${formatOptionalUsd(day.cost)}`;
  return errors !== null && errors > 0 ? `${base} · ${m.ahInsightsKpiErrors(errors)}` : base;
}

export function summarizeHeatmapDays(
  days: ReadonlyArray<RemoteUsageDayPoint>,
  locale: OsmatLocale = 'zh',
): string {
  const m = getMessages(locale);
  if (days.length === 0) return m.ahInsightsHeatmapSummaryEmpty;
  let activeDays = 0;
  let unknownDays = 0;
  let missingTokens = false;
  let peakIdx = -1;
  let peakTokens = 0;
  for (let i = 0; i < days.length; i += 1) {
    const day = days[i]!;
    const tokens = asFiniteNonNegative(day.tokens);
    const calls = asFiniteNonNegative(day.calls);
    missingTokens ||= tokens === null;
    if ((tokens ?? 0) > 0 || (calls ?? 0) > 0) activeDays += 1;
    else if (tokens === null || calls === null) unknownDays += 1;
    if (tokens !== null && tokens > peakTokens) {
      peakTokens = tokens;
      peakIdx = i;
    }
  }
  let peakText =
    peakIdx >= 0
      ? m.ahInsightsHeatmapPeak(formatHeatmapDayLabel(days[peakIdx]!, peakIdx, locale).split(':')[0]!, formatCompactTokens(peakTokens))
      : activeDays > 0 || unknownDays > 0 ? m.ahInsightsHeatmapNoTokenPeak : m.ahInsightsHeatmapNoActivity;
  if (peakIdx >= 0 && missingTokens) peakText = m.ahInsightsKnownOnly(peakText);
  if (unknownDays > 0) peakText += ` · ${m.ahInsightsHeatmapUnknownDays(unknownDays)}`;
  return m.ahInsightsHeatmapSummary(days.length, activeDays, peakText);
}

export function computeRovingIndex(
  currentIndex: number,
  length: number,
  key: string,
  columns?: number,
): number | null {
  if (length <= 0) return null;
  const cur = Math.min(Math.max(0, currentIndex), length - 1);
  if (key === 'ArrowLeft') return Math.max(0, cur - 1);
  if (key === 'ArrowRight') return Math.min(length - 1, cur + 1);
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  if (typeof columns === 'number' && Number.isFinite(columns) && columns >= 1) {
    const stride = Math.floor(columns);
    if (key === 'ArrowUp') return Math.max(0, cur - stride);
    if (key === 'ArrowDown') return Math.min(length - 1, cur + stride);
  }
  return null;
}

export function estimateHeatmapColumns(gridEl: HTMLElement | null, fallback = 7): number {
  if (!gridEl) return fallback;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const template = window.getComputedStyle(gridEl).gridTemplateColumns;
    if (template && template !== 'none') {
      const tracks = template.trim().split(/\s+/).filter(Boolean);
      if (tracks.length >= 1) return tracks.length;
    }
  }
  if (gridEl.clientWidth > 0) {
    return Math.max(1, Math.floor((gridEl.clientWidth + 3) / 15));
  }
  return fallback;
}

function isImeComposing(e: KeyboardEvent): boolean {
  return Boolean(e.nativeEvent?.isComposing) || e.keyCode === 229;
}

export interface InsightsTrendChartProps {
  series: ReadonlyArray<RemoteUsageSeriesPoint>;
  metric: InsightsChartMetric;
  seriesMaxVal: number;
  resetKey?: string;
}

export function InsightsTrendChart({
  series,
  metric,
  seriesMaxVal,
  resetKey = '',
}: InsightsTrendChartProps) {
  const { locale, m } = useI18n();
  const headingId = useId();
  const summaryId = useId();
  const points = useMemo(() => series.slice(-MAX_TREND_BUCKETS), [series]);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [inspectedIndex, setInspectedIndex] = useState<number | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setActiveIndex(0);
    setInspectedIndex(null);
  }, [resetKey]);

  const summaryText = useMemo(() => summarizeTrendSeries(points, metric, locale), [points, metric, locale]);
  const hasAnyError = useMemo(() => points.some((pt) => safeNonNegative(pt.errors) > 0), [points]);

  if (points.length === 0) return null;

  const safeMax = Number.isFinite(seriesMaxVal) && seriesMaxVal > 0 ? seriesMaxVal : 1e-9;
  const safeActiveIndex = Math.min(Math.max(0, activeIndex), points.length - 1);
  const safeInspectedIndex =
    inspectedIndex !== null && inspectedIndex >= 0 && inspectedIndex < points.length ? inspectedIndex : null;
  const readoutText =
    safeInspectedIndex !== null ? formatTrendBucketLabel(points[safeInspectedIndex]!, safeInspectedIndex, locale) : '';

  const handleKeyDown = (idx: number, e: KeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposing(e)) return;
    const nextIdx = computeRovingIndex(idx, points.length, e.key);
    if (nextIdx === null) return;
    e.preventDefault();
    setActiveIndex(nextIdx);
    setInspectedIndex(nextIdx);
    buttonRefs.current[nextIdx]?.focus();
  };

  return (
    <section
      className="stat-tile ah-insights-chart"
      aria-labelledby={headingId}
      aria-describedby={summaryId}
    >
      <div className="ah-insights-chart-head">
        <h4 id={headingId} className="ah-insights-chart-title">{m.ahInsightsTrendTitle}</h4>
        {hasAnyError ? (
          <span className="ah-insights-error-legend" aria-hidden="true">
            <span className="ah-insights-error-swatch" />
            <span>{m.ahInsightsTrendErrorLegend}</span>
          </span>
        ) : null}
      </div>
      <p id={summaryId} className="visually-hidden">{summaryText}</p>
      <div className="ah-trend-bars" role="group" aria-label={m.ahInsightsTrendAria}>
        {points.map((pt, idx) => {
          const val = seriesMetricValue(pt, metric);
          const hPct = Math.max(6, Math.min(100, Math.round((val / safeMax) * 100)));
          const hasError = safeNonNegative(pt.errors) > 0;
          const isEmpty = val <= 0;
          const label = formatTrendBucketLabel(pt, idx, locale);
          const isActive = idx === safeInspectedIndex;
          return (
            <button
              key={`${pt.t ?? 'bucket'}-${idx}`}
              ref={(el) => { buttonRefs.current[idx] = el; }}
              type="button"
              className={`ah-trend-bar-btn${isActive ? ' is-active' : ''}`}
              tabIndex={idx === safeActiveIndex ? 0 : -1}
              aria-label={label}
              title={label}
              onFocus={() => {
                setActiveIndex(idx);
                setInspectedIndex(idx);
              }}
              onMouseEnter={() => setInspectedIndex(idx)}
              onClick={() => {
                setActiveIndex(idx);
                setInspectedIndex(idx);
              }}
              onKeyDown={(e) => handleKeyDown(idx, e)}
            >
              <span
                className={`ah-trend-bar-fill${hasError ? ' is-error' : ''}${isEmpty ? ' is-empty' : ''}`}
                style={{ height: `${hPct}%` }}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>
      <div className="ah-insights-chart-readout tabular mono" aria-live="polite" aria-atomic="true">
        {readoutText}
      </div>
      <table className="visually-hidden">
        <caption>{m.ahInsightsTrendTableCaption}</caption>
        <thead>
          <tr>
            <th scope="col">{m.ahInsightsColTime}</th>
            <th scope="col">{m.ahInsightsMetricCalls}</th>
            <th scope="col">Tokens</th>
            <th scope="col">{m.ahInsightsMetricCost}</th>
            <th scope="col">{m.ahInsightsColErrors}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((pt, idx) => (
            <tr key={`${pt.t ?? 'row'}-${idx}`}>
              <td>{formatTrendBucketTime(pt.t, idx)}</td>
              <td>{formatOptionalCount(pt.calls)}</td>
              <td>{formatOptionalCompactTokens(pt.tokens)}</td>
              <td>{formatOptionalUsd(pt.cost)}</td>
              <td>{formatOptionalCount(pt.errors)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export interface InsightsActivityHeatmapProps {
  heat: ReadonlyArray<RemoteUsageDayPoint>;
  heatMaxTokens: number;
  resetKey?: string;
}

export function InsightsActivityHeatmap({
  heat,
  heatMaxTokens,
  resetKey = '',
}: InsightsActivityHeatmapProps) {
  const { locale, m } = useI18n();
  const headingId = useId();
  const summaryId = useId();
  const days = useMemo(() => heat.slice(-MAX_HEATMAP_DAYS), [heat]);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [inspectedIndex, setInspectedIndex] = useState<number | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const cellRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setActiveIndex(0);
    setInspectedIndex(null);
  }, [resetKey]);

  const summaryText = useMemo(() => summarizeHeatmapDays(days, locale), [days, locale]);

  if (days.length === 0) return null;

  const safeMax = Number.isFinite(heatMaxTokens) && heatMaxTokens > 0 ? heatMaxTokens : 1;
  const safeActiveIndex = Math.min(Math.max(0, activeIndex), days.length - 1);
  const safeInspectedIndex =
    inspectedIndex !== null && inspectedIndex >= 0 && inspectedIndex < days.length ? inspectedIndex : null;
  const readoutText =
    safeInspectedIndex !== null ? formatHeatmapDayLabel(days[safeInspectedIndex]!, safeInspectedIndex, locale) : '';

  const handleKeyDown = (idx: number, e: KeyboardEvent<HTMLButtonElement>) => {
    if (isImeComposing(e)) return;
    const cols = estimateHeatmapColumns(gridRef.current);
    const nextIdx = computeRovingIndex(idx, days.length, e.key, cols);
    if (nextIdx === null) return;
    e.preventDefault();
    setActiveIndex(nextIdx);
    setInspectedIndex(nextIdx);
    cellRefs.current[nextIdx]?.focus();
  };

  return (
    <section
      className="stat-tile ah-insights-chart"
      aria-labelledby={headingId}
      aria-describedby={summaryId}
    >
      <div className="ah-insights-chart-head">
        <h4 id={headingId} className="ah-insights-chart-title">{m.ahInsightsHeatmapTitle(days.length)}</h4>
      </div>
      <p id={summaryId} className="visually-hidden">{summaryText}</p>
      <div ref={gridRef} className="ah-heatmap-grid" role="group" aria-label={m.ahInsightsHeatmapGridAria}>
        {days.map((day, idx) => {
          const tokens = safeNonNegative(day.tokens);
          const ratio = tokens / safeMax;
          const alpha = tokens <= 0 ? 0.08 : ratio > 0.65 ? 0.92 : ratio > 0.3 ? 0.62 : 0.34;
          const label = formatHeatmapDayLabel(day, idx, locale);
          const isActive = idx === safeInspectedIndex;
          return (
            <button
              key={`${day.date || 'day'}-${idx}`}
              ref={(el) => { cellRefs.current[idx] = el; }}
              type="button"
              className={`ah-heatmap-cell${isActive ? ' is-active' : ''}`}
              tabIndex={idx === safeActiveIndex ? 0 : -1}
              aria-label={label}
              title={label}
              style={{
                background: `color-mix(in srgb, var(--cds-clay) ${Math.round(alpha * 100)}%, var(--remote-line))`,
              }}
              onFocus={() => {
                setActiveIndex(idx);
                setInspectedIndex(idx);
              }}
              onMouseEnter={() => setInspectedIndex(idx)}
              onClick={() => {
                setActiveIndex(idx);
                setInspectedIndex(idx);
              }}
              onKeyDown={(e) => handleKeyDown(idx, e)}
            />
          );
        })}
      </div>
      <div className="ah-insights-chart-readout tabular mono" aria-live="polite" aria-atomic="true">
        {readoutText}
      </div>
      <table className="visually-hidden">
        <caption>{m.ahInsightsHeatmapTableCaption}</caption>
        <thead>
          <tr>
            <th scope="col">{m.ahInsightsColDate}</th>
            <th scope="col">{m.ahInsightsMetricCalls}</th>
            <th scope="col">Tokens</th>
            <th scope="col">{m.ahInsightsMetricCost}</th>
          </tr>
        </thead>
        <tbody>
          {days.map((day, idx) => (
            <tr key={`${day.date || 'day-row'}-${idx}`}>
              <td>{(day.date ?? '').trim() || m.ahInsightsHeatmapDayFallback(idx + 1)}</td>
              <td>{formatOptionalCount(day.calls)}</td>
              <td>{formatOptionalCompactTokens(day.tokens)}</td>
              <td>{formatOptionalUsd(day.cost)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

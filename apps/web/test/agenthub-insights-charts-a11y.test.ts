/**
 * Behavioral Accessibility Regression Suite for Insights Trend Chart & Activity Heatmap.
 * Covers WCAG 2.2 Level A SC 1.1.1 (Non-text Content), SC 1.4.1 (Use of Color),
 * and SC 2.1.1 (Keyboard): semantic landmarks, non-color error cues, visually-hidden
 * data tables, roving tabIndex keyboard navigation, live readouts, and edge cases.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effectDeps: Array<unknown[] | undefined>;
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
  idIdx: number;
  pendingEffects: Array<() => void>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return `:r${h.idIdx++}:`;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effectDeps[idx];
      const changed =
        !prev || !deps || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        h.effectDeps[idx] = deps;
        h.pendingEffects.push(() => { fn(); });
      }
    },
  };
});

import {
  computeRovingIndex,
  estimateHeatmapColumns,
  formatHeatmapDayLabel,
  formatTrendBucketLabel,
  formatTrendBucketTime,
  InsightsActivityHeatmap,
  InsightsTrendChart,
  summarizeHeatmapDays,
  summarizeTrendSeries,
} from '../src/components/AgentHubInsightsCharts';
import type { RemoteUsageDayPoint, RemoteUsageSeriesPoint } from '../src/lib/agenthubRemoteClient';

function makeSeriesPoint(overrides: Partial<RemoteUsageSeriesPoint> = {}): RemoteUsageSeriesPoint {
  return {
    t: Date.UTC(2026, 11, 24, 10, 0, 0),
    calls: 4,
    input: 800,
    output: 400,
    cache_read: 100,
    cache_write: 0,
    tokens: 1200,
    cost: 0.12,
    errors: 0,
    floor_out: 400,
    floor_ms: 1000,
    ...overrides,
  };
}

function makeDayPoint(overrides: Partial<RemoteUsageDayPoint> = {}): RemoteUsageDayPoint {
  return {
    date: '2026-12-24',
    calls: 6,
    tokens: 2400,
    cost: 0.35,
    errors: 0,
    ...overrides,
  };
}

function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    effectDeps: [],
    stateIdx: 0,
    refIdx: 0,
    effectIdx: 0,
    idIdx: 0,
    pendingEffects: [],
  };
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.effectIdx = 0;
  h.idIdx = 0;
  h.pendingEffects = [];
  harnessBox.current = h;
  try {
    return renderFn();
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const effect of queue) effect();
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, predicate, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props?.children !== undefined) {
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function makeKeyEvent(key: string, opts: { isComposing?: boolean; keyCode?: number } = {}) {
  let prevented = false;
  return {
    key,
    keyCode: opts.keyCode ?? 0,
    nativeEvent: { isComposing: opts.isComposing ?? false },
    preventDefault() {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
  };
}

afterEach(() => {
  harnessBox.current = null;
});

describe('AgentHubInsightsCharts pure formatting & keyboard helpers', () => {
  it.each([
    [0, '05:00'],
    [5, '05:05'],
    [30, '05:30'],
  ] as const)('formats a local trend bucket at minute %i', (minute, time) => {
    const t = new Date(2026, 11, 29, 5, minute).getTime();
    expect(formatTrendBucketTime(t, 0)).toBe(`12/29 ${time}`);
  });

  it('formats trend bucket times and labels with error counts only when errors > 0', () => {
    const okPt = makeSeriesPoint({ calls: 3, tokens: 1500, cost: 0.25, errors: 0 });
    const errPt = makeSeriesPoint({ calls: 5, tokens: 2000, cost: 0.4, errors: 2 });
    const missingTimePt = makeSeriesPoint({ t: 0, calls: 0, tokens: 0, cost: 0, errors: 0 });

    const okLabel = formatTrendBucketLabel(okPt, 0);
    expect(okLabel).toContain('3 次调用');
    expect(okLabel).toContain('1.5K tok');
    expect(okLabel).toContain('$0.25');
    expect(okLabel).not.toContain('错误');

    const errLabel = formatTrendBucketLabel(errPt, 1);
    expect(errLabel).toContain('5 次调用');
    expect(errLabel).toContain('错误 2 次');

    expect(formatTrendBucketTime(0, 4)).toBe('#5');
    expect(formatTrendBucketTime(Number.NaN, 2)).toBe('#3');
    const zeroLabel = formatTrendBucketLabel(missingTimePt, 2);
    expect(zeroLabel).toContain('#3:');
    expect(zeroLabel).not.toContain('NaN');
    expect(zeroLabel).not.toContain('错误');
  });

  it('summarizes trend series and heatmap days accurately including zero-activity states', () => {
    const series = [
      makeSeriesPoint({ tokens: 500, cost: 0.1, errors: 0 }),
      makeSeriesPoint({ tokens: 3000, cost: 0.8, errors: 2 }),
    ];
    const trendSummary = summarizeTrendSeries(series, 'cost');
    expect(trendSummary).toContain('共 2 个时间桶');
    expect(trendSummary).toContain('按费用展示');
    expect(trendSummary).toContain('含 1 个错误时段（共 2 次错误）');

    const emptyTrendSummary = summarizeTrendSeries([makeSeriesPoint({ tokens: 0, cost: 0, calls: 0 })], 'tokens');
    expect(emptyTrendSummary).toContain('当前时间段无用量');
    expect(emptyTrendSummary).toContain('无错误');

    const heat = [
      makeDayPoint({ date: '2026-12-22', calls: 0, tokens: 0, cost: 0 }),
      makeDayPoint({ date: '2026-12-23', calls: 4, tokens: 5000, cost: 0.5 }),
      makeDayPoint({ date: '2026-12-24', calls: 2, tokens: 1200, cost: 0.2 }),
    ];
    const heatSummary = summarizeHeatmapDays(heat);
    expect(heatSummary).toContain('共 3 天，活跃 2 天');
    expect(heatSummary).toContain('峰值 2026-12-23');
    expect(formatHeatmapDayLabel(heat[1]!, 1)).toContain('2026-12-23: 4 次调用');
  });

  it('distinguishes omitted metrics from zero and qualifies partial chart summaries', () => {
    const missing = makeSeriesPoint({ tokens: undefined, cost: undefined, errors: undefined });
    const unknown = summarizeTrendSeries([missing], 'tokens', 'zh');
    expect(unknown).toContain('当前指标用量未知');
    expect(unknown).toContain('错误数量未知');
    expect(unknown).not.toContain('无用量');
    expect(unknown).not.toContain('无错误');

    const partial = summarizeTrendSeries([makeSeriesPoint({ errors: 2, cost: 0.8 }), missing], 'cost', 'en');
    expect(partial.match(/known data only/g)).toHaveLength(2);
    expect(partial).toContain('2 errors total');

    const callsOnly = summarizeHeatmapDays([makeDayPoint({ calls: 2, tokens: 0 })], 'zh');
    expect(callsOnly).toContain('活跃 1 天');
    expect(callsOnly).toContain('无可用 Token 峰值');
    expect(callsOnly).not.toContain('暂无活跃记录');
    const mixed = summarizeHeatmapDays([
      makeDayPoint({ tokens: 1200, calls: 2 }),
      makeDayPoint({ tokens: undefined, calls: undefined }),
    ], 'en');
    expect(mixed).toContain('1 active');
    expect(mixed).toContain('known data only');
    expect(mixed).toContain('1 day with unknown activity');
    expect(summarizeHeatmapDays([makeDayPoint({ calls: 0, tokens: 0 })])).toContain('暂无活跃记录');
  });

  it('computes roving index for horizontal, vertical, Home/End, and clamps at bounds', () => {
    expect(computeRovingIndex(0, 5, 'ArrowLeft')).toBe(0);
    expect(computeRovingIndex(0, 5, 'ArrowRight')).toBe(1);
    expect(computeRovingIndex(4, 5, 'ArrowRight')).toBe(4);
    expect(computeRovingIndex(2, 5, 'Home')).toBe(0);
    expect(computeRovingIndex(2, 5, 'End')).toBe(4);
    expect(computeRovingIndex(2, 5, 'Enter')).toBeNull();
    expect(computeRovingIndex(0, 0, 'ArrowRight')).toBeNull();

    // 2D grid stepping with 7 columns
    expect(computeRovingIndex(2, 20, 'ArrowDown', 7)).toBe(9);
    expect(computeRovingIndex(9, 20, 'ArrowUp', 7)).toBe(2);
    expect(computeRovingIndex(15, 20, 'ArrowDown', 7)).toBe(19);
    expect(computeRovingIndex(2, 20, 'ArrowUp', 7)).toBe(0);

    // Fallback when grid element is null
    expect(estimateHeatmapColumns(null)).toBe(7);
  });
});

describe('InsightsTrendChart accessibility & keyboard behavior', () => {
  it('keeps local minutes in the peak summary, bar label, and accessible table', () => {
    const series = [makeSeriesPoint({ t: new Date(2026, 11, 29, 5, 45).getTime() })];
    const html = renderToStaticMarkup(
      createElement(InsightsTrendChart, { series, metric: 'calls', seriesMaxVal: 4 }),
    );
    expect(html).toContain('峰值 12/29 05:45');
    expect(html).toContain('aria-label="12/29 05:45: 4 次调用');
    expect(html).toContain('<td>12/29 05:45</td>');
  });

  it('renders semantic section, error pattern & legend, 28 bar buttons, and visually-hidden table', () => {
    const series = Array.from({ length: 32 }, (_, i) =>
      makeSeriesPoint({
        t: Date.UTC(2026, 11, 23, i % 24, 0, 0) + Math.floor(i / 24) * 86400_000,
        calls: i + 1,
        tokens: i === 5 ? 0 : (i + 1) * 100,
        cost: (i + 1) * 0.05,
        errors: i === 30 ? 3 : 0,
      }),
    );

    const html = renderToStaticMarkup(
      createElement(InsightsTrendChart, {
        series,
        metric: 'cost',
        seriesMaxVal: 2,
        resetKey: '7d:cost:all',
      }),
    );

    // Semantic <section> with aria-labelledby & aria-describedby referencing real IDs
    const labelledBy = html.match(/aria-labelledby="([^"]+)"/)?.[1];
    const describedBy = html.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(describedBy).toBeTruthy();
    expect(html).toContain(`<h4 id="${labelledBy}"`);
    expect(html).toContain(`<p id="${describedBy}" class="visually-hidden"`);

    // Exactly 28 native buttons sliced from the tail of 32 points
    const buttons = html.match(/<button type="button"/g) ?? [];
    expect(buttons).toHaveLength(28);

    // Roving tabIndex: exactly one tabIndex="0", rest "-1"
    expect(html.match(/tabIndex="0"|tabindex="0"/g) ?? []).toHaveLength(1);
    expect(html.match(/tabIndex="-1"|tabindex="-1"/g) ?? []).toHaveLength(27);

    // Non-color error pattern class, legend, and explicit error count text
    expect(html).toContain('ah-insights-error-legend');
    expect(html).toContain('ah-trend-bar-fill is-error');
    expect(html).toContain('错误 3 次');

    // Visually-hidden data table with 28 rows
    expect(html).toContain('<table class="visually-hidden">');
    expect(html).toContain('<caption>用量趋势明细（按时间桶）</caption>');
    expect(html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr>/g) ?? []).toHaveLength(28);

    // Live region exists
    expect(html).toContain('aria-live="polite"');
  });

  it('omits error legend and error class when all buckets have errors === 0, and returns null when empty', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(InsightsTrendChart, { series: [], metric: 'tokens', seriesMaxVal: 1 }),
    );
    expect(emptyHtml).toBe('');

    const cleanHtml = renderToStaticMarkup(
      createElement(InsightsTrendChart, {
        series: [makeSeriesPoint({ t: 0, tokens: 0, cost: 0, calls: 0, errors: 0 })],
        metric: 'tokens',
        seriesMaxVal: 0,
      }),
    );
    expect(cleanHtml).not.toContain('ah-insights-error-legend');
    expect(cleanHtml).not.toContain('is-error');
    expect(cleanHtml).not.toContain('NaN');
  });

  it('supports roving tabIndex keyboard navigation, focus/hover/click readout updates, IME guard, and resetKey reset', () => {
    const h = createHarness();
    const series = [
      makeSeriesPoint({ calls: 2, tokens: 1000, cost: 0.1, errors: 0 }),
      makeSeriesPoint({ calls: 4, tokens: 2000, cost: 0.2, errors: 2 }),
      makeSeriesPoint({ calls: 6, tokens: 3000, cost: 0.3, errors: 0 }),
    ];

    const renderChart = (resetKey: string) =>
      renderWithHarness(h, () =>
        InsightsTrendChart({ series, metric: 'cost', seriesMaxVal: 0.3, resetKey }),
      );

    let tree = renderChart('7d:cost:all');
    flushEffects(h);
    let buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.props.tabIndex)).toEqual([0, -1, -1]);

    // Attach mock focus targets to button refs
    const focused: number[] = [];
    buttons.forEach((b, idx) => {
      const refCb = b.props.ref as ((el: unknown) => void) | undefined;
      refCb?.({ focus: () => focused.push(idx) });
    });

    // ArrowRight moves roving focus from 0 -> 1 and updates readout with error count
    const rightEvt = makeKeyEvent('ArrowRight');
    (buttons[0]!.props.onKeyDown as (e: unknown) => void)(rightEvt);
    expect(rightEvt.defaultPrevented).toBe(true);
    expect(focused).toEqual([1]);

    tree = renderChart('7d:cost:all');
    buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons.map((b) => b.props.tabIndex)).toEqual([-1, 0, -1]);
    let readout = collectElements(tree, (el) => el.props['aria-live'] === 'polite')[0]!;
    expect(String(readout.props.children)).toContain('4 次调用');
    expect(String(readout.props.children)).toContain('错误 2 次');

    // End jumps to last bar (2)
    const endEvt = makeKeyEvent('End');
    (buttons[1]!.props.onKeyDown as (e: unknown) => void)(endEvt);
    expect(focused).toEqual([1, 2]);
    tree = renderChart('7d:cost:all');
    buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons.map((b) => b.props.tabIndex)).toEqual([-1, -1, 0]);

    // IME composing keydown is ignored
    const imeEvt = makeKeyEvent('Home', { isComposing: true });
    (buttons[2]!.props.onKeyDown as (e: unknown) => void)(imeEvt);
    expect(imeEvt.defaultPrevented).toBe(false);

    // Hover on bar 0 updates live readout without throwing
    (buttons[0]!.props.onMouseEnter as () => void)();
    tree = renderChart('7d:cost:all');
    readout = collectElements(tree, (el) => el.props['aria-live'] === 'polite')[0]!;
    expect(String(readout.props.children)).toContain('2 次调用');

    // Changing resetKey resets active index to 0 and clears readout
    tree = renderChart('30d:tokens:runner-1');
    flushEffects(h);
    tree = renderChart('30d:tokens:runner-1');
    buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons.map((b) => b.props.tabIndex)).toEqual([0, -1, -1]);
    readout = collectElements(tree, (el) => el.props['aria-live'] === 'polite')[0]!;
    expect(readout.props.children).toBe('');
  });
});

describe('InsightsActivityHeatmap accessibility & keyboard behavior', () => {
  it('renders semantic section, up to 90 day buttons, roving tabIndex, and visually-hidden table', () => {
    const heat = Array.from({ length: 95 }, (_, i) =>
      makeDayPoint({
        date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
        calls: i % 5,
        tokens: i % 5 === 0 ? 0 : i * 100,
        cost: i * 0.02,
      }),
    );

    const html = renderToStaticMarkup(
      createElement(InsightsActivityHeatmap, { heat, heatMaxTokens: 10000, resetKey: '7d:all' }),
    );

    const labelledBy = html.match(/aria-labelledby="([^"]+)"/)?.[1];
    const describedBy = html.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(describedBy).toBeTruthy();
    expect(html).toContain(`<h4 id="${labelledBy}"`);
    expect(html).toContain(`<p id="${describedBy}" class="visually-hidden"`);

    const buttons = html.match(/<button type="button"/g) ?? [];
    expect(buttons).toHaveLength(90);
    expect(html.match(/tabIndex="0"|tabindex="0"/g) ?? []).toHaveLength(1);
    expect(html.match(/tabIndex="-1"|tabindex="-1"/g) ?? []).toHaveLength(89);

    expect(html).toContain('<table class="visually-hidden">');
    expect(html).toContain('<caption>活跃热力图每日明细</caption>');
    expect(html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr>/g) ?? []).toHaveLength(90);
    expect(html).toContain('aria-live="polite"');

    // Empty heat returns null
    expect(
      renderToStaticMarkup(createElement(InsightsActivityHeatmap, { heat: [], heatMaxTokens: 1 })),
    ).toBe('');
  });

  it('navigates heatmap cells with ArrowDown/ArrowUp/Home/End and updates live readout on click', () => {
    const h = createHarness();
    const heat = Array.from({ length: 14 }, (_, i) =>
      makeDayPoint({
        date: `2026-12-${String(i + 1).padStart(2, '0')}`,
        calls: i + 1,
        tokens: (i + 1) * 500,
        cost: (i + 1) * 0.1,
      }),
    );

    const renderMap = (resetKey: string) =>
      renderWithHarness(h, () =>
        InsightsActivityHeatmap({ heat, heatMaxTokens: 7000, resetKey }),
      );

    let tree = renderMap('7d:all');
    flushEffects(h);
    let buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons).toHaveLength(14);

    const focused: number[] = [];
    buttons.forEach((b, idx) => {
      const refCb = b.props.ref as ((el: unknown) => void) | undefined;
      refCb?.({ focus: () => focused.push(idx) });
    });

    // ArrowDown steps by default 7 columns (0 -> 7)
    const downEvt = makeKeyEvent('ArrowDown');
    (buttons[0]!.props.onKeyDown as (e: unknown) => void)(downEvt);
    expect(downEvt.defaultPrevented).toBe(true);
    expect(focused).toEqual([7]);

    tree = renderMap('7d:all');
    buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons[7]!.props.tabIndex).toBe(0);
    let readout = collectElements(tree, (el) => el.props['aria-live'] === 'polite')[0]!;
    expect(String(readout.props.children)).toContain('2026-12-08: 8 次调用');

    // Click on cell 2 updates readout and active index
    (buttons[2]!.props.onClick as () => void)();
    tree = renderMap('7d:all');
    buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons[2]!.props.tabIndex).toBe(0);
    readout = collectElements(tree, (el) => el.props['aria-live'] === 'polite')[0]!;
    expect(String(readout.props.children)).toContain('2026-12-03: 3 次调用');

    // Reset via resetKey
    tree = renderMap('30d:runner-1');
    flushEffects(h);
    tree = renderMap('30d:runner-1');
    buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons[0]!.props.tabIndex).toBe(0);
    readout = collectElements(tree, (el) => el.props['aria-live'] === 'polite')[0]!;
    expect(readout.props.children).toBe('');
  });

  it('ties .is-empty to active cost/calls metric when tokens are zero or omitted and renders missing values as --', () => {
    const costOnlyPt = {
      t: Date.UTC(2026, 11, 25, 9, 0, 0),
      calls: 4,
      tokens: 0,
      cost: 0.42,
      errors: 0,
    } as unknown as RemoteUsageSeriesPoint;
    const omittedPt = {
      t: Date.UTC(2026, 11, 25, 10, 0, 0),
    } as unknown as RemoteUsageSeriesPoint;

    const costHtml = renderToStaticMarkup(
      createElement(InsightsTrendChart, {
        series: [costOnlyPt, omittedPt],
        metric: 'cost',
        seriesMaxVal: 0.42,
      }),
    );
    const fillMatches = costHtml.match(/class="ah-trend-bar-fill[^"]*"/g) ?? [];
    expect(fillMatches).toHaveLength(2);
    expect(fillMatches[0]).not.toContain('is-empty');
    expect(fillMatches[1]).toContain('is-empty');

    const callsHtml = renderToStaticMarkup(
      createElement(InsightsTrendChart, {
        series: [costOnlyPt, omittedPt],
        metric: 'calls',
        seriesMaxVal: 4,
      }),
    );
    const callFillMatches = callsHtml.match(/class="ah-trend-bar-fill[^"]*"/g) ?? [];
    expect(callFillMatches[0]).not.toContain('is-empty');
    expect(callFillMatches[1]).toContain('is-empty');

    const omittedLabel = formatTrendBucketLabel(omittedPt, 1);
    expect(omittedLabel).toContain('-- · -- · --');
    expect(omittedLabel).not.toContain('$0.00');
    expect(omittedLabel).not.toContain('undefined');

    const omittedDayLabel = formatHeatmapDayLabel({ date: '2026-12-25' } as unknown as RemoteUsageDayPoint, 0);
    expect(omittedDayLabel).toBe('2026-12-25: -- · -- · --');
  });
});


it('styles empty trend buckets according to the selected metric', () => {
  const points = [{t: 1, calls: 3, tokens: 0, cost: 0, errors: 0}, {t: 2, calls: 0, tokens: 5, cost: 0, errors: 0}] as RemoteUsageSeriesPoint[];
  const html = renderToStaticMarkup(createElement(InsightsTrendChart, { series: points, metric: 'calls', seriesMaxVal: 3 }));
  expect([...html.matchAll(/class="ah-trend-bar-fill([^"]*)"/g)].map(match => match[1])).toEqual(['', ' is-empty']);
});

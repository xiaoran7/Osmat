/**
 * Regression assertion helpers for Codex takeover scroll/anchor migration and
 * unified control strip CSS (WCAG contrast, glass exclusion, focus-ring clearance).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect } from 'vitest';
import { AgentHubControlStrip } from '../../src/components/AgentHubControlStrip';
import { migrateRemoteHubIdentityState } from '../../src/lib/remoteCandidateConnect';
import {
  migrateScrollPosition,
  readHistoryStart,
  readMessageAnchor,
  readScrollPosition,
  resetScrollMapCacheForTest,
  saveScrollPosition,
} from '../../src/utils/experienceContinuity';

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

function parseHexColor(hex: string): Rgb {
  const clean = hex.trim().replace(/^#/, '');
  expect(clean).toMatch(/^[0-9a-f]{6}$/i);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function parseRgbaColor(raw: string): Rgba {
  const m = raw.trim().match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/i);
  expect(m, `Expected rgba(...) color, got: ${raw}`).not.toBeNull();
  return [Number(m![1]), Number(m![2]), Number(m![3]), Number(m![4])];
}

function compositeOver(fg: Rgba, bg: Rgb): Rgb {
  const a = fg[3];
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssVar(block: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = block.match(new RegExp(`${escaped}\\s*:\\s*([^;]+);`));
  expect(m, `Missing CSS token ${name}`).not.toBeNull();
  return m![1]!.trim();
}

function resolveCssVar(block: string, name: string, fallbackBlock?: string): string {
  let val = extractCssVar(block, name);
  const ref = val.match(/^var\((--[^,)]+)\)$/);
  if (ref) {
    try {
      val = extractCssVar(block, ref[1]!);
    } catch {
      val = extractCssVar(fallbackBlock ?? block, ref[1]!);
    }
  }
  return val;
}

export function assertTakeoverMigratesScrollContinuity(): void {
  resetScrollMapCacheForTest();
  let losses = 0;

  for (let i = 0; i < 20; i++) {
    resetScrollMapCacheForTest();
    const runnerId = `pc-${i}`;
    const fromHub = `preview-${i}`;
    const toHub = `controlled-${i}`;
    const fromKey = `ah:${runnerId}::${fromHub}`;
    const toKey = `ah:${runnerId}::${toHub}`;
    const anchor = { id: `msg-${i}`, offset: 42 + i };
    saveScrollPosition(fromKey, 640 + i, 12, anchor);

    expect(
      migrateRemoteHubIdentityState({
        runnerId,
        fromHubSessionId: fromHub,
        toHubSessionId: toHub,
      }),
    ).toBe(true);

    const movedTop = readScrollPosition(toKey);
    const movedStart = readHistoryStart(toKey);
    const movedAnchor = readMessageAnchor(toKey);
    if (movedTop !== 640 + i || movedStart !== 12 || movedAnchor?.id !== anchor.id || movedAnchor?.offset !== anchor.offset) {
      losses += 1;
    }
    expect(readScrollPosition(fromKey)).toBeNull();
    expect(readHistoryStart(fromKey)).toBeUndefined();
    expect(readMessageAnchor(fromKey)).toBeUndefined();
  }
  expect(losses).toBe(0);

  // Never overwrite an existing target entry
  resetScrollMapCacheForTest();
  saveScrollPosition('ah:pc::from', 320, 8, { id: 'old-msg', offset: 14 });
  saveScrollPosition('ah:pc::to', 910, 24, { id: 'target-msg', offset: 6 });
  migrateRemoteHubIdentityState({ runnerId: 'pc', fromHubSessionId: 'from', toHubSessionId: 'to' });
  expect(readScrollPosition('ah:pc::to')).toBe(910);
  expect(readHistoryStart('ah:pc::to')).toBe(24);
  expect(readMessageAnchor('ah:pc::to')).toEqual({ id: 'target-msg', offset: 6 });
  expect(readScrollPosition('ah:pc::from')).toBe(320);

  // Guard checks and scrollTop === 0 preservation
  expect(migrateScrollPosition('', 'ah:pc::x')).toBe(false);
  expect(migrateScrollPosition('ah:pc::x', '')).toBe(false);
  expect(migrateScrollPosition('ah:pc::same', 'ah:pc::same')).toBe(false);
  expect(migrateScrollPosition('ah:pc::missing', 'ah:pc::dest')).toBe(false);

  resetScrollMapCacheForTest();
  saveScrollPosition('ah:pc::zero', 0);
  expect(migrateScrollPosition('ah:pc::zero', 'ah:pc::zero-next')).toBe(true);
  expect(readScrollPosition('ah:pc::zero-next')).toBe(0);
  expect(readScrollPosition('ah:pc::zero')).toBeNull();

  resetScrollMapCacheForTest();
}

export function assertControlStripCssAccessibilityAndGlass(): void {
  const stylesDir = resolve(process.cwd(), 'apps/web/src/styles');
  const tokensCss = readFileSync(resolve(stylesDir, 'cds-tokens.css'), 'utf8');
  const legacyCss = readFileSync(resolve(stylesDir, 'legacy-bridge.css'), 'utf8');
  const uxCss = readFileSync(resolve(stylesDir, 'ux-v269.css'), 'utf8');
  const glassCss = readFileSync(resolve(stylesDir, 'mchose-glass.css'), 'utf8');
  const hubCss = readFileSync(resolve(stylesDir, 'agenthub-hub.css'), 'utf8');

  // 1. Light & dark danger pill WCAG AA contrast >= 4.5:1
  const darkMarker = ':root[data-theme="dark"]';
  const darkIdx = tokensCss.indexOf(darkMarker);
  expect(darkIdx).toBeGreaterThan(0);
  const lightBlock = tokensCss.slice(0, darkIdx);
  const darkBlock = tokensCss.slice(darkIdx);

  const lightBg = parseHexColor(extractCssVar(lightBlock, '--remote-bg'));
  const whiteBg: Rgb = [255, 255, 255];
  const lightDangerInk = parseHexColor(resolveCssVar(lightBlock, '--danger-ink'));
  const lightDangerTint = parseRgbaColor(extractCssVar(lightBlock, '--danger-tint'));

  const lightOnRemoteBg = contrastRatio(lightDangerInk, compositeOver(lightDangerTint, lightBg));
  const lightOnWhite = contrastRatio(lightDangerInk, compositeOver(lightDangerTint, whiteBg));
  expect(lightOnRemoteBg).toBeGreaterThanOrEqual(4.5);
  expect(lightOnWhite).toBeGreaterThanOrEqual(4.5);

  const darkBg = parseHexColor(extractCssVar(darkBlock, '--remote-bg'));
  const darkDangerInk = parseHexColor(extractCssVar(darkBlock, '--remote-red'));
  const darkDangerTint = parseRgbaColor(extractCssVar(darkBlock, '--danger-tint'));
  const darkOnRemoteBg = contrastRatio(darkDangerInk, compositeOver(darkDangerTint, darkBg));
  expect(darkOnRemoteBg).toBeGreaterThanOrEqual(4.5);

  // 2. Glass-mode selectors must exclude `.is-unified` so unified strips stay transparent
  const glassRuleRe = /:root\[data-glass-active="true"\]([^{]*)\{/g;
  for (const [label, css] of [
    ['mchose-glass.css', glassCss],
    ['agenthub-hub.css', hubCss],
  ] as const) {
    const stripSelectors = Array.from(css.matchAll(glassRuleRe))
      .map((m) => m[1]!)
      .filter((sel) => sel.includes('.ah-context-strip'));
    expect(stripSelectors.length, `${label} should style non-unified .ah-context-strip in glass mode`).toBeGreaterThan(0);
    for (const selectorList of stripSelectors) {
      expect(selectorList, `${label} must narrow .ah-context-strip to :not(.is-unified)`).toContain(
        '.ah-context-strip:not(.is-unified)',
      );
      expect(selectorList, `${label} must not match bare .ah-context-strip`).not.toMatch(
        /\.ah-context-strip(?!:not\(\.is-unified\))/,
      );
    }
  }

  // 3. Focus-ring vertical clearance for desktop (28px) and coarse pointer (44px)
  const focusMatch = legacyCss.match(/\.btn:focus-visible\s*\{([^}]+)\}/);
  expect(focusMatch).not.toBeNull();
  const outlineWidth = Number(focusMatch![1]!.match(/outline:\s*(\d+)px/)?.[1] ?? 0);
  const outlineOffset = Number(focusMatch![1]!.match(/outline-offset:\s*(-?\d+)px/)?.[1] ?? 0);
  const requiredOutwardPx = Math.max(0, outlineWidth + outlineOffset);
  expect(requiredOutwardPx).toBeGreaterThan(0);

  const unifiedRule = uxCss.match(/\.ah-context-strip\.is-unified\s*\{([^}]+)\}/);
  expect(unifiedRule).not.toBeNull();
  const unifiedBody = unifiedRule![1]!;
  const paddingBlockMatch =
    unifiedBody.match(/padding-block\s*:\s*(\d+)px/) ??
    unifiedBody.match(/padding\s*:\s*(\d+)px(?:\s+\d+(?:px)?)?\s*;/);
  const insetFocusMatch = uxCss.match(/\.ah-context-strip\.is-unified[^{]*\.ah-strip-action-btn:focus-visible\s*\{[^}]*outline-offset\s*:\s*(-\d+)px/);
  const verticalPaddingPx = paddingBlockMatch ? Number(paddingBlockMatch[1]) : 0;
  expect(
    verticalPaddingPx >= requiredOutwardPx || Boolean(insetFocusMatch),
    `Expected .ah-context-strip.is-unified vertical padding (${verticalPaddingPx}px) >= ${requiredOutwardPx}px or inset focus ring`,
  ).toBe(true);
  expect(uxCss).toMatch(
    /@media\s*\(pointer:\s*coarse\)\s*\{[^}]*\.ah-strip-action-btn[^}]*min-block-size:\s*(?:var\(--osmat-target-coarse,\s*44px\)|44px)/,
  );

  // 4. Component renders unified strip with offline danger pill
  const offlineHtml = renderToStaticMarkup(
    createElement(AgentHubControlStrip, {
      control: {
        start: async () => {},
        stop: () => {},
        pending: false,
        notice: '',
        label: null,
        writerStatus: '',
        released: false,
        stopLabel: 'Stop waiting',
        takeoverLabel: 'Take over',
      },
      canRelease: false,
      canAcquire: false,
      busy: false,
      statusNote: 'Offline',
      workspace: 'osmat/apps/web',
      isEn: true,
      connected: false,
      offline: true,
    }),
  );
  expect(offlineHtml).toContain('ah-context-strip is-unified');
  expect(offlineHtml).toContain('pill pill-danger');
}

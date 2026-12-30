/**
 * Accessibility, contrast, glass-exclusion, and backdrop-scrim regressions
 * for the Codex handoff control strip (`AgentHubControlStrip`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentHubControlStrip } from '../src/components/AgentHubControlStrip';
import { ACCENT_PALETTES } from '../src/utils/accentTokens';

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
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssVar(block: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = block.match(new RegExp(`${escaped}\\s*:\\s*([^;]+);`));
  expect(m, `Missing CSS token ${name}`).not.toBeNull();
  return m![1]!.trim();
}

function renderStrip(overrides: Partial<Parameters<typeof AgentHubControlStrip>[0]> = {}): string {
  return renderToStaticMarkup(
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
      canAcquire: true,
      busy: false,
      statusNote: '',
      workspace: 'osmat/apps/web',
      isEn: true,
      connected: true,
      offline: false,
      ...overrides,
    }),
  );
}

describe('AgentHubControlStrip accessibility, glass exclusion & backdrop scrim', () => {
  it('mounts persistent visually-hidden live regions across idle, pending, error, and released states without duplicate roles', () => {
    const scenarios = [
      {
        name: 'idle',
        html: renderStrip(),
        expectedStatus: '',
        expectedAlert: '',
      },
      {
        name: 'pending takeover',
        html: renderStrip({
          control: {
            start: async () => {},
            stop: () => {},
            pending: true,
            notice: '',
            label: 'Close this chat in Codex to continue',
            writerStatus: 'Close this chat in Codex. Osmat will retry control every 5 seconds.',
            released: false,
            stopLabel: 'Stop waiting',
            takeoverLabel: 'Take over',
          },
        }),
        expectedStatus: 'Close this chat in Codex to continue',
        expectedAlert: '',
      },
      {
        name: 'timeout error',
        html: renderStrip({
          control: {
            start: async () => {},
            stop: () => {},
            pending: false,
            notice: 'Timed out. Check control before retrying.',
            label: null,
            writerStatus: '',
            released: false,
            stopLabel: 'Stop waiting',
            takeoverLabel: 'Take over',
          },
        }),
        expectedStatus: '',
        expectedAlert: 'Timed out. Check control before retrying.',
      },
      {
        name: 'released',
        html: renderStrip({
          control: {
            start: async () => {},
            stop: () => {},
            pending: false,
            notice: '',
            label: null,
            writerStatus: 'Control released. Message unsent.',
            released: true,
            stopLabel: 'Stop waiting',
            takeoverLabel: 'Take over',
          },
        }),
        expectedStatus: '',
        expectedAlert: '',
      },
    ];

    for (const scenario of scenarios) {
      const statusRegions = Array.from(scenario.html.matchAll(/role="status"/g));
      const alertRegions = Array.from(scenario.html.matchAll(/role="alert"/g));
      expect(statusRegions.length, `${scenario.name}: exactly one role="status"`).toBe(1);
      expect(alertRegions.length, `${scenario.name}: exactly one role="alert"`).toBe(1);

      expect(scenario.html).toContain(
        `<span role="status" aria-live="polite" aria-atomic="true" class="visually-hidden">${scenario.expectedStatus}</span>`,
      );
      expect(scenario.html).toContain(
        `<span role="alert" aria-atomic="true" class="visually-hidden">${scenario.expectedAlert}</span>`,
      );
    }
  });

  it('marks decorative remote-status-dot as aria-hidden="true" in both online and offline idle renders', () => {
    const onlineHtml = renderStrip({ connected: true });
    const offlineHtml = renderStrip({ connected: false, statusNote: 'Offline', offline: true });

    expect(onlineHtml).toContain('<span class="remote-status-dot online" aria-hidden="true"></span>');
    expect(offlineHtml).toContain('<span class="remote-status-dot " aria-hidden="true"></span>');
  });

  it('excludes .ah-strip-action-btn from glass button overrides in light, dark, and hover rules', () => {
    const stylesDir = resolve(process.cwd(), 'apps/web/src/styles');
    const glassCss = readFileSync(resolve(stylesDir, 'mchose-glass.css'), 'utf8');

    const glassBtnRules = Array.from(
      glassCss.matchAll(/:root\[data-glass-active="true"\][^{]*\{[^}]*\}/g),
    )
      .map((m) => m[0])
      .filter((rule) => rule.includes('.btn:not(.btn-primary):not(.btn-danger)'));

    expect(glassBtnRules.length).toBe(3);
    for (const rule of glassBtnRules) {
      expect(rule).toContain('.btn:not(.btn-primary):not(.btn-danger):not(.ah-strip-action-btn)');
    }
  });

  it('provides light and dark custom-wallpaper scrims meeting >= 4.5:1 WCAG AA contrast and uses --osmat-target-coarse', () => {
    const stylesDir = resolve(process.cwd(), 'apps/web/src/styles');
    const tokensCss = readFileSync(resolve(stylesDir, 'cds-tokens.css'), 'utf8');
    const uxCss = readFileSync(resolve(stylesDir, 'ux-v269.css'), 'utf8');
    const composerCss = readFileSync(resolve(stylesDir, 'remote-timeline-composer.css'), 'utf8');

    const darkIdx = tokensCss.indexOf(':root[data-theme="dark"]');
    expect(darkIdx).toBeGreaterThan(0);
    const lightTokens = tokensCss.slice(0, darkIdx);
    const darkTokens = tokensCss.slice(darkIdx);

    const lightScrimMatch = uxCss.match(
      /:root\[data-has-backdrop="true"\]\s+\.ah-context-strip\.is-unified\s*\{([^}]+)\}/,
    );
    const darkScrimMatch = uxCss.match(
      /:root\[data-has-backdrop="true"\]\[data-theme="dark"\]\s+\.ah-context-strip\.is-unified[^{]*\{([^}]+)\}/,
    );
    expect(lightScrimMatch, 'Missing light backdrop scrim for .ah-context-strip.is-unified').not.toBeNull();
    expect(darkScrimMatch, 'Missing dark backdrop scrim for .ah-context-strip.is-unified').not.toBeNull();

    const lightScrim = parseRgbaColor(
      lightScrimMatch![1]!.match(/background\s*:\s*([^;]+);/)?.[1] ?? '',
    );
    const darkScrim = parseRgbaColor(
      darkScrimMatch![1]!.match(/background\s*:\s*([^;]+);/)?.[1] ?? '',
    );

    const blackWallpaper: Rgb = [0, 0, 0];
    const whiteWallpaper: Rgb = [255, 255, 255];

    const lightBgWorst = compositeOver(lightScrim, blackWallpaper);
    const lightDangerTint = parseRgbaColor(extractCssVar(lightTokens, '--danger-tint'));
    const lightDangerPillBg = compositeOver(lightDangerTint, lightBgWorst);
    for (const token of ['--cds-clay-ink', '--remote-secondary', '--remote-green', '--remote-red']) {
      const fg = parseHexColor(extractCssVar(lightTokens, token));
      expect(contrastRatio(fg, lightBgWorst), `Light scrim ${token} on #000`).toBeGreaterThanOrEqual(4.5);
    }
    expect(
      contrastRatio(parseHexColor(extractCssVar(lightTokens, '--remote-red')), lightDangerPillBg),
      'Light scrim danger pill on #000',
    ).toBeGreaterThanOrEqual(4.5);

    const darkBgWorst = compositeOver(darkScrim, whiteWallpaper);
    const darkDangerTint = parseRgbaColor(extractCssVar(darkTokens, '--danger-tint'));
    const darkDangerPillBg = compositeOver(darkDangerTint, darkBgWorst);
    for (const token of ['--cds-clay-ink', '--remote-secondary', '--remote-green', '--remote-red']) {
      const fg = parseHexColor(extractCssVar(darkTokens, token));
      expect(contrastRatio(fg, darkBgWorst), `Dark scrim ${token} on #fff`).toBeGreaterThanOrEqual(4.5);
    }
    expect(
      contrastRatio(parseHexColor(extractCssVar(darkTokens, '--remote-red')), darkDangerPillBg),
      'Dark scrim danger pill on #fff',
    ).toBeGreaterThanOrEqual(4.5);

    // Coarse-pointer target uses --osmat-target-coarse (44px) and floating-window compact spacing stays intact
    expect(extractCssVar(lightTokens, '--osmat-target-coarse')).toBe('44px');
    expect(uxCss).toMatch(
      /@media\s*\(pointer:\s*coarse\)\s*\{[^}]*\.ah-context-strip\s+\.btn\.ah-strip-action-btn[^}]*min-block-size:\s*var\(--osmat-target-coarse,\s*44px\)/,
    );
    expect(composerCss).toMatch(
      /:root\[data-osmat-floating\]\s+\.ah-context-strip\.is-unified\s*\{\s*padding-block:\s*1px;\s*min-height:\s*26px;\s*\}/,
    );
  });

  it('uses dark smoked-glass scrim in light + default wallpaper + ultra-glass mode with >= 4.5:1 WCAG AA contrast', () => {
    const stylesDir = resolve(process.cwd(), 'apps/web/src/styles');
    const glassCss = readFileSync(resolve(stylesDir, 'mchose-glass.css'), 'utf8');
    const uxCss = readFileSync(resolve(stylesDir, 'ux-v269.css'), 'utf8');

    const smokedGlassRootSelector =
      ':root[data-glass-active="true"][data-backdrop-kind="default"][data-ultra-glass="true"]:not([data-theme="dark"])';
    const smokedGlassBlockMatch = glassCss.match(
      /:root\[data-glass-active="true"\]\[data-theme="dark"\],\s*:root\[data-glass-active="true"\]\[data-backdrop-kind="default"\]\[data-ultra-glass="true"\]:not\(\[data-theme="dark"\]\)\s*\{([^}]+)\}/,
    );
    expect(smokedGlassBlockMatch, 'Missing smoked-glass token block in mchose-glass.css').not.toBeNull();
    const smokedTokens = smokedGlassBlockMatch![1]!;

    const darkScrimRuleMatch = uxCss.match(
      /(:root\[data-has-backdrop="true"\]\[data-theme="dark"\][^{]*)\{([^}]+)\}/,
    );
    expect(darkScrimRuleMatch, 'Missing dark scrim rule in ux-v269.css').not.toBeNull();
    expect(
      darkScrimRuleMatch![1]!,
      'Dark scrim rule must cover light + default wallpaper + ultra-glass smoked-glass selector',
    ).toContain(
      `:root[data-has-backdrop="true"]${smokedGlassRootSelector.slice(':root'.length)} .ah-context-strip.is-unified`,
    );

    const smokedScrim = parseRgbaColor(
      darkScrimRuleMatch![2]!.match(/background\s*:\s*([^;]+);/)?.[1] ?? '',
    );
    const dangerTint = parseRgbaColor(extractCssVar(smokedTokens, '--danger-tint'));

    for (const [label, wallpaper] of [
      ['#000', [0, 0, 0] as Rgb],
      ['#fff', [255, 255, 255] as Rgb],
    ] as const) {
      const bg = compositeOver(smokedScrim, wallpaper);
      const dangerPillBg = compositeOver(dangerTint, bg);

      for (const token of ['--remote-ink', '--remote-secondary', '--remote-green', '--remote-red']) {
        const fg = parseHexColor(extractCssVar(smokedTokens, token));
        expect(
          contrastRatio(fg, bg),
          `Light ultra-glass scrim ${token} on ${label}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrastRatio(parseHexColor(extractCssVar(smokedTokens, '--remote-red')), dangerPillBg),
        `Light ultra-glass scrim danger pill on ${label}`,
      ).toBeGreaterThanOrEqual(4.5);

      // applyAccentTokensToStyle switches --cds-clay-ink to darkInk when isUltraGlass is true
      for (const [accentId, palette] of Object.entries(ACCENT_PALETTES)) {
        expect(
          contrastRatio(parseHexColor(palette.darkInk), bg),
          `Light ultra-glass scrim ${accentId} darkInk on ${label}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

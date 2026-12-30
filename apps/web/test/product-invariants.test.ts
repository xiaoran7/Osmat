/**
 * Osmat Product Invariants & Anti-Regression Suite (`product-invariants.test.ts`).
 * Permanently locks settled product decisions (WeChat-style non-persistent alerts,
 * CSS conflict hygiene, dual-track Osmat/AgentHub parity, and Android WebView cache
 * invalidation) so subsequent feature commits cannot silently flip them back.
 *
 * Author: Tanner
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CURRENT_NOTIF_SCHEMA_VER,
  DEFAULT_UI_PREFS,
  readStoredUiPrefs,
  type AccentPresetId,
} from '../src/state/uiPreferences';
import {
  ACCENT_PALETTES,
  applyUiPrefsToDom,
  isDefaultBackdropDarkInk,
} from '../src/state/uiPrefsAppearance';
import { applyOsmatTheme } from '../src/utils/osmatTheme';

const REPO_ROOT = resolve(__dirname, '../../..');

function readRepoFile(rel: string): string {
  return readFileSync(resolve(REPO_ROOT, rel), 'utf8');
}

describe('Osmat Product Invariants & Anti-Regression Guardrails', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('defaults notifications to WeChat-style enabled alerts and migrates legacy notifyReplies=false installs', () => {
    expect(DEFAULT_UI_PREFS.notifications.enabled).toBe(true);
    expect(DEFAULT_UI_PREFS.notifications.notifyApprovals).toBe(true);
    expect(DEFAULT_UI_PREFS.notifications.notifyReplies).toBe(true);
    expect(DEFAULT_UI_PREFS.notifications.notifSchemaVer).toBe(CURRENT_NOTIF_SCHEMA_VER);

    // Legacy v2.6.8 localStorage payload without notifSchemaVer had notifyReplies=false
    const legacyPayload = JSON.stringify({
      notifications: { enabled: true, notifyApprovals: true, notifyReplies: false },
    });
    const store = new Map<string, string>([['osmat.v24.ui-prefs', legacyPayload]]);
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
    };
    const migrated = readStoredUiPrefs();
    expect(migrated.notifications.notifyReplies).toBe(true);
    expect(migrated.notifications.notifSchemaVer).toBe(CURRENT_NOTIF_SCHEMA_VER);

    // Explicit opt-out on v2+ schema MUST be preserved
    store.set(
      'osmat.v24.ui-prefs',
      JSON.stringify({
        notifications: {
          enabled: true,
          notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
          notifyReplies: false,
        },
      }),
    );
    expect(readStoredUiPrefs().notifications.notifyReplies).toBe(false);

    // Explicit master opt-out MUST NOT force notifyReplies back on
    store.set(
      'osmat.v24.ui-prefs',
      JSON.stringify({ notifications: { enabled: false, notifyReplies: false } }),
    );
    expect(readStoredUiPrefs().notifications.notifyReplies).toBe(false);
  });

  it('locks Android non-persistent WeChat-style alerts and build-hash WebView cache invalidation', () => {
    const notifHelper = readRepoFile(
      'apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/keepalive/OsmatNotificationHelper.kt',
    );
    expect(notifHelper).toContain('const val DEFAULT_PERSISTENT_KEEPALIVE = false');
    expect(notifHelper).toContain('const val ALERT_CHANNEL_ID = "osmat_alerts_v3"');

    const keepAliveSubPanel = readRepoFile('apps/web/src/components/SettingsKeepAliveSubPanel.tsx');
    expect(keepAliveSubPanel).not.toContain('defaulting silent ForegroundService keep-alive ON');

    const mainActivity = readRepoFile('apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/MainActivity.kt');
    expect(mainActivity).toContain('BuildConfig.VERSION_CODE');
    expect(mainActivity).toContain('BuildConfig.WEB_ASSET_STAMP');

    const gradle = readRepoFile('apps/android-edge/app/build.gradle.kts');
    expect(gradle).toContain('WEB_ASSET_STAMP');
    expect(gradle).toContain('Stale apps/web/dist/index.html');
  });

  it('prevents glass CSS layers from clobbering minimalist chat cards, compact tool rows, and header button scale', () => {
    const mchose = readRepoFile('apps/web/src/styles/mchose-glass.css');
    expect(mchose).toContain('.ah-tool-card:not(.is-compact)');
    expect(mchose).not.toMatch(/\.ah-tool-card\s*,/);
    expect(mchose).not.toContain('.header-glass-group .remote-icon-btn { width: 25px;');

    const agentHubCss = readRepoFile('apps/web/src/styles/agenthub-hub.css');
    expect(agentHubCss).toContain('.ah-tool-card:not(.is-compact)');

    const acrylicCss = readRepoFile('apps/web/src/styles/acrylic-and-backdrop.css');
    expect(acrylicCss).not.toMatch(/\.remote-message\.assistant\s*\{[^}]*border-left:\s*3px\s+solid/);
    expect(acrylicCss).toMatch(
      /:root\[data-has-backdrop="true"\]\[data-surface="solid"\]\s+:is\(\s*\.welcome-gateway-banner,\s*\.welcome-urgent-inline\s*\)\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--remote-amber\)\s+12%,\s*var\(--remote-surface\)\);[^}]*border-color:\s*var\(--amber-border\);[^}]*color:\s*var\(--remote-ink\);[^}]*text-shadow:\s*none;/s,
    );
    expect(acrylicCss).toContain(':root[data-glass-active="true"][data-has-backdrop="true"] .welcome-gateway-banner');

    const shellSettingsCss = readRepoFile('apps/web/src/styles/shell-settings-v26.css');
    expect(shellSettingsCss).toMatch(
      /\.welcome-urgent-inline-copy\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1;\s*\}/s,
    );
    expect(shellSettingsCss).toMatch(/\.welcome-urgent-inline-copy\s*>\s*svg\s*\{\s*flex-shrink:\s*0;\s*\}/s);
    expect(shellSettingsCss).toMatch(
      /\.welcome-urgent-inline-copy\s*>\s*span\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
    );

    const mainTsx = readRepoFile('apps/web/src/main.tsx');
    const uxPatchImports = mainTsx.match(/ux-v\d+\.css/g) ?? [];
    expect(uxPatchImports.length).toBeLessThanOrEqual(2);

    // Enforce CSS !important ceiling (reduced from 286 -> 81 in v2.7.2; prevents arms-race regressions)
    const stylesDir = resolve(REPO_ROOT, 'apps/web/src/styles');
    let totalImportant = 0;
    for (const file of readdirSync(stylesDir)) {
      if (!file.endsWith('.css')) continue;
      const css = readFileSync(resolve(stylesDir, file), 'utf8');
      totalImportant += (css.match(/!important/g) ?? []).length;
    }
    expect(totalImportant).toBeLessThanOrEqual(90);
  });

  it('enforces dual-track Osmat + AgentHub parity for thinking/tool visibility and bans connected placeholder card', () => {
    const osmatTimeline = readRepoFile('apps/web/src/components/OsmatRemoteTimeline.tsx');
    const agentHubStage = readRepoFile('apps/web/src/components/AgentHubMainStage.tsx');
    for (const key of ['showReasoning', 'showToolActivity', 'mergeAdjacentTools']) {
      expect(osmatTimeline).toContain(key);
      expect(agentHubStage).toContain(key);
    }
    expect(agentHubStage).not.toContain('已连接远端工作站实时流');
  });

  it('clears default-backdrop shimmer gradient and preserves light ink under prefers-reduced-motion', () => {
    const liveProgressCss = readRepoFile('apps/web/src/styles/live-progress.css');
    const reducedMotionIdx = liveProgressCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedMotionIdx).toBeGreaterThan(-1);
    const reducedMotionBlock = liveProgressCss.slice(reducedMotionIdx);

    expect(reducedMotionBlock).toMatch(
      /\.remote-text-shimmer\s*\{[^}]*background-image:\s*none;[^}]*background-clip:\s*border-box;/s,
    );
    expect(reducedMotionBlock).toMatch(
      /:root\[data-backdrop-kind="default"\]:not\(\[data-theme="dark"\]\)\s+\.remote-live-progress\s+\.remote-text-shimmer\s*\{[^}]*background-image:\s*none;[^}]*color:\s*rgba\(232,\s*240,\s*236,\s*0\.84\);/s,
    );
    expect(reducedMotionBlock).not.toContain('!important');
  });

  it('aligns model setup styles to defined semantic tokens and ultra-glass light contrast selectors', () => {
    const settingsCss = readRepoFile('apps/web/src/styles/settings-page.css');
    // Ban undefined tokens previously referenced by model setup controls
    expect(settingsCss).not.toMatch(/var\(\s*--danger(?![a-zA-Z0-9_-])/);
    expect(settingsCss).not.toMatch(/var\(\s*--accent(?![a-zA-Z0-9_-])/);
    expect(settingsCss).not.toContain('--remote-surface-soft');

    // Semantic tokens for delete button and draft tag
    expect(settingsCss).toMatch(/\.model-profile-delete-btn\s*\{[^}]*color:\s*var\(--danger-ink\)/);
    expect(settingsCss).toMatch(/\.model-profile-draft-tag\s*\{[^}]*color:\s*var\(--cds-clay-ink\)/);

    // Ultra-glass light selectors paired with dark-mode overrides for badge & connection banners
    expect(settingsCss).toContain(':root[data-ultra-glass="true"] .model-profile-badge');
    expect(settingsCss).toContain(':root[data-ultra-glass="true"] .model-conn-status.is-ok');
    expect(settingsCss).toContain(':root[data-ultra-glass="true"] .model-conn-status.is-fail');

    // Verify applyUiPrefsToDom adapts --cds-clay-ink for every accent palette in ultra-glass light
    const origDoc = (globalThis as { document?: unknown }).document;
    try {
      for (const accent of Object.keys(ACCENT_PALETTES) as AccentPresetId[]) {
        const pal = ACCENT_PALETTES[accent];
        const vars = new Map<string, string>();
        const dataset: Record<string, string> = { theme: 'light' };
        (globalThis as { document?: unknown }).document = {
          documentElement: {
            lang: 'zh-CN',
            dataset,
            style: { setProperty: (k: string, v: string) => { vars.set(k, v); } },
          },
        };
        applyUiPrefsToDom({
          ...DEFAULT_UI_PREFS,
          accent,
          surfaceStyle: 'acrylic',
          background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.2, veilPct: 8 },
        });
        expect(dataset.ultraGlass).toBe('true');
        expect(vars.get('--cds-clay-ink')).toBe(pal.darkInk);

        applyUiPrefsToDom({
          ...DEFAULT_UI_PREFS,
          accent,
          surfaceStyle: 'solid',
          background: { ...DEFAULT_UI_PREFS.background, mode: 'none', glassAlpha: 0.72, veilPct: 14 },
        });
        expect(dataset.ultraGlass).toBe('false');
        expect(vars.get('--cds-clay-ink')).toBe(pal.lightInk);
      }
    } finally {
      if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDoc;
    }
  });

  it('keeps AgentHub and native timeline typography scaled via rem and wires data-wrap-code="never" to tool pre blocks', () => {
    const origDoc = (globalThis as { document?: unknown }).document;
    try {
      const vars = new Map<string, string>();
      const dataset: Record<string, string> = { theme: 'light' };
      const styleMock = { fontSize: '', setProperty: (k: string, v: string) => { vars.set(k, v); } };
      (globalThis as { document?: unknown }).document = {
        documentElement: { lang: 'zh-CN', dataset, style: styleMock },
      };

      const expectedStops = [
        ['small', 0.875],
        ['default', 1],
        ['large', 1.125],
        ['largest', 1.25],
      ] as const;
      for (const [textSize, ratio] of expectedStops) {
        applyUiPrefsToDom({ ...DEFAULT_UI_PREFS, textSize });
        expect(styleMock.fontSize).toBe('');
        expect(Number(vars.get('--osmat-font-scale'))).toBeCloseTo(ratio, 4);
      }

      for (const wrapCode of ['always', 'auto', 'never'] as const) {
        applyUiPrefsToDom({ ...DEFAULT_UI_PREFS, chat: { ...DEFAULT_UI_PREFS.chat, wrapCode } });
        expect(dataset.wrapCode).toBe(wrapCode);
      }
    } finally {
      if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDoc;
    }

    for (const rel of [
      'apps/web/src/styles/agenthub-stage.css',
      'apps/web/src/styles/agenthub-hub.css',
      'apps/web/src/styles/agenthub-v263.css',
      'apps/web/src/styles/remote-timeline-composer.css',
    ]) {
      const css = readRepoFile(rel);
      expect(css, `${rel} must not hardcode px font-size`).not.toMatch(/font-size\s*:[^;{}]*\dpx\b/);
    }

    const cdsTokens = readRepoFile('apps/web/src/styles/cds-tokens.css');
    const wrapNeverMatch = cdsTokens.match(/:root\[data-wrap-code="never"\][^{]*\{[^}]*\}/s);
    expect(wrapNeverMatch).not.toBeNull();
    const wrapNeverBlock = wrapNeverMatch![0];
    for (const cls of [
      '.ah-code-pre',
      '.ah-output-pre',
      '.remote-code-block',
      '.remote-tool-output',
      '.remote-diff-del',
      '.remote-diff-add',
    ]) {
      expect(wrapNeverBlock).toContain(cls);
    }
    expect(wrapNeverBlock).toContain('white-space: pre;');
    expect(wrapNeverBlock).toContain('overflow-wrap: normal;');
    expect(wrapNeverBlock).toContain('overflow-x: auto;');
    expect(wrapNeverBlock).not.toContain('!important');

    const agentHubCss = readRepoFile('apps/web/src/styles/agenthub-hub.css');
    expect(agentHubCss).toMatch(/\.ah-code-pre,\s*\.ah-output-pre\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/s);

    const timelineCss = readRepoFile('apps/web/src/styles/remote-timeline-composer.css');
    expect(timelineCss).toMatch(/\.remote-code-block,\s*\.remote-tool-output\s*\{[^}]*white-space:\s*pre-wrap;\s*overflow-wrap:\s*anywhere;/s);
    expect(timelineCss).toMatch(/\.remote-diff-del,\s*\.remote-diff-add\s*\{[^}]*white-space:\s*pre-wrap;\s*overflow-wrap:\s*anywhere;/s);
  });

  it('switches default-backdrop heading ink to dark under high light veil and restores light ink in dark or ultra-glass modes', () => {
    expect(isDefaultBackdropDarkInk(false, 'default', 34)).toBe(false);
    expect(isDefaultBackdropDarkInk(false, 'default', 35)).toBe(true);
    expect(isDefaultBackdropDarkInk(false, 'default', 75)).toBe(true);
    expect(isDefaultBackdropDarkInk(true, 'default', 75)).toBe(false);
    expect(isDefaultBackdropDarkInk(false, 'none', 75)).toBe(false);
    expect(isDefaultBackdropDarkInk(false, 'media', 75)).toBe(false);

    const origDoc = (globalThis as { document?: unknown }).document;
    try {
      const vars = new Map<string, string>();
      const dataset: Record<string, string> = { theme: 'light' };
      const styleMock = {
        setProperty: (k: string, v: string) => { vars.set(k, v); },
        getPropertyValue: (k: string) => vars.get(k) ?? '',
      };
      (globalThis as { document?: unknown }).document = {
        documentElement: { lang: 'zh-CN', dataset, style: styleMock },
        querySelector: () => null,
      };
      (globalThis as { window?: unknown }).window = {
        matchMedia: () => ({ matches: false }),
      };

      // High-veil light mode with default backdrop -> dark ink
      applyUiPrefsToDom({
        ...DEFAULT_UI_PREFS,
        surfaceStyle: 'acrylic',
        background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.72, veilPct: 75 },
      });
      expect(dataset.backdropKind).toBe('default');
      expect(dataset.backdropInk).toBe('dark');
      expect(dataset.ultraGlass).toBe('false');

      // Live toggle from high-veil light -> dark -> light recomputes from --backdrop-veil-alpha
      applyOsmatTheme('dark', { persist: false });
      expect(dataset.backdropInk).toBe('light');
      applyOsmatTheme('light', { persist: false });
      expect(dataset.backdropInk).toBe('dark');

      // Light ultra-glass (veilPct < 35) stays light ink
      applyUiPrefsToDom({
        ...DEFAULT_UI_PREFS,
        surfaceStyle: 'acrylic',
        background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.2, veilPct: 14 },
      });
      expect(dataset.ultraGlass).toBe('true');
      expect(dataset.backdropInk).toBe('light');

      // Dark mode with high veil stays light ink
      dataset.theme = 'dark';
      applyUiPrefsToDom({
        ...DEFAULT_UI_PREFS,
        surfaceStyle: 'acrylic',
        background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.72, veilPct: 75 },
      });
      expect(dataset.backdropInk).toBe('light');

      // Solid surface with high-veil default backdrop in light mode also gets dark ink
      dataset.theme = 'light';
      applyUiPrefsToDom({
        ...DEFAULT_UI_PREFS,
        surfaceStyle: 'solid',
        background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.72, veilPct: 35 },
      });
      expect(dataset.backdropInk).toBe('dark');
    } finally {
      if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDoc;
    }

    const acrylicCss = readRepoFile('apps/web/src/styles/acrylic-and-backdrop.css');
    const darkInkMatch = acrylicCss.match(
      /:root\[data-backdrop-kind="default"\]\[data-backdrop-ink="dark"\]\s+:is\([^)]+\)\s*\{[^}]*\}/s,
    );
    expect(darkInkMatch).not.toBeNull();
    const darkInkRule = darkInkMatch![0];
    for (const sel of ['.remote-welcome h1', '.remote-welcome h2', '.welcome-minimal-title', '.ht-section-label']) {
      expect(darkInkRule).toContain(sel);
    }
    expect(darkInkRule).toContain('color: var(--remote-ink, #121821);');
    expect(darkInkRule).not.toContain('!important');
  });

  it('keeps header and session actions menu stacked above workspace overlays and below global sheets/modals', () => {
    const extractBlock = (css: string, pattern: RegExp, label: string): string => {
      const m = css.match(pattern);
      expect(m, `missing CSS rule for ${label}`).not.toBeNull();
      return m![1] ?? m![0];
    };
    const parseZIndex = (block: string, label: string): number => {
      expect(block, `${label} must not use !important`).not.toContain('!important');
      const m = block.match(/\bz-index:\s*(\d+)\s*;/);
      expect(m, `missing numeric z-index in ${label}`).not.toBeNull();
      return Number(m![1]);
    };

    const remoteShellCss = readRepoFile('apps/web/src/styles/remote-shell.css');
    const sidechatCss = readRepoFile('apps/web/src/styles/sidechat.css');
    const productV2Css = readRepoFile('apps/web/src/styles/product-v2.css');
    const contextSidebarCss = readRepoFile('apps/web/src/styles/context-sidebar.css');
    const remoteModalsCss = readRepoFile('apps/web/src/styles/remote-modals.css');

    const headerBlock = extractBlock(
      remoteShellCss,
      /\.remote-main\s*>\s*header\s*\{([^}]*)\}/,
      '.remote-main > header',
    );
    expect(headerBlock).toMatch(/\bposition:\s*relative\s*;/);
    const headerZ = parseZIndex(headerBlock, '.remote-main > header');

    const findBarZ = parseZIndex(
      extractBlock(productV2Css, /\.timeline-find-bar-slot\s*\{([^}]*)\}/, '.timeline-find-bar-slot'),
      '.timeline-find-bar-slot',
    );
    const desktopSidebarZ = parseZIndex(
      extractBlock(contextSidebarCss, /\.osmat-context-sidebar\s*\{([^}]*)\}/, 'desktop .osmat-context-sidebar'),
      'desktop .osmat-context-sidebar',
    );
    const resizerZ = parseZIndex(
      extractBlock(contextSidebarCss, /\.context-sidebar-resizer\s*\{([^}]*)\}/, '.context-sidebar-resizer'),
      '.context-sidebar-resizer',
    );
    const tabletMediaBlock = extractBlock(
      contextSidebarCss,
      /@media\s*\(max-width:\s*1120px\)\s*and\s*\(min-width:\s*701px\)\s*\{([\s\S]*?)\n\}/,
      'tablet context-sidebar media query',
    );
    const tabletBackdropZ = parseZIndex(
      extractBlock(
        tabletMediaBlock,
        /\.remote-workspace-split\s*>\s*\.remote-drawer-backdrop\s*\{([^}]*)\}/,
        'tablet .remote-workspace-split > .remote-drawer-backdrop',
      ),
      'tablet .remote-workspace-split > .remote-drawer-backdrop',
    );
    const tabletSidebarZ = parseZIndex(
      extractBlock(tabletMediaBlock, /\.osmat-context-sidebar\s*\{([^}]*)\}/, 'tablet .osmat-context-sidebar'),
      'tablet .osmat-context-sidebar',
    );

    const mobileBackdropZ = parseZIndex(
      extractBlock(remoteShellCss, /\.remote-drawer-backdrop\s*\{([^}]*)\}/, 'mobile .remote-drawer-backdrop'),
      'mobile .remote-drawer-backdrop',
    );
    const mobileSheetZ = parseZIndex(
      extractBlock(
        contextSidebarCss,
        /\.osmat-context-sidebar\.is-mobile-sheet\s*\{([^}]*)\}/,
        '.osmat-context-sidebar.is-mobile-sheet',
      ),
      '.osmat-context-sidebar.is-mobile-sheet',
    );
    const settingsPageZ = parseZIndex(
      extractBlock(remoteModalsCss, /\.settings-page\s*\{([^}]*)\}/, '.settings-page'),
      '.settings-page',
    );
    const sheetBackdropZ = parseZIndex(
      extractBlock(remoteModalsCss, /\.ht-sheet-backdrop\s*\{([^}]*)\}/, '.ht-sheet-backdrop'),
      '.ht-sheet-backdrop',
    );

    expect(headerZ).toBeGreaterThan(findBarZ);
    expect(headerZ).toBeGreaterThan(desktopSidebarZ);
    expect(headerZ).toBeGreaterThan(resizerZ);
    expect(headerZ).toBeGreaterThan(tabletBackdropZ);
    expect(headerZ).toBeGreaterThan(tabletSidebarZ);

    expect(headerZ).toBeLessThan(mobileBackdropZ);
    expect(headerZ).toBeLessThan(mobileSheetZ);
    expect(headerZ).toBeLessThan(settingsPageZ);
    expect(headerZ).toBeLessThan(sheetBackdropZ);

    const actionsMenuBlock = extractBlock(
      sidechatCss,
      /\.session-actions-menu\s*\{([^}]*)\}/,
      '.session-actions-menu',
    );
    const actionsMenuZ = parseZIndex(actionsMenuBlock, '.session-actions-menu');
    expect(actionsMenuZ).toBeGreaterThanOrEqual(80);

    const stylesDir = resolve(REPO_ROOT, 'apps/web/src/styles');
    let totalImportant = 0;
    for (const file of readdirSync(stylesDir)) {
      if (!file.endsWith('.css')) continue;
      totalImportant += (readFileSync(resolve(stylesDir, file), 'utf8').match(/!important/g) ?? []).length;
    }
    expect(totalImportant).toBeLessThanOrEqual(90);
  });

  it('defines all SettingsLoadingShell layout classes in eager workbench stylesheets', () => {
    const shellSource = readRepoFile('apps/web/src/components/SettingsLoadingShell.tsx');
    const renderedLayoutClasses = Array.from(
      new Set(
        Array.from(shellSource.matchAll(/className="([^"]+)"/g))
          .flatMap((m) => m[1]!.split(/\s+/))
          .filter((cls) => cls && cls !== 'osmat-skeleton-card'),
      ),
    );
    expect(renderedLayoutClasses).toEqual(
      expect.arrayContaining([
        'settings-page',
        'ht-settings-header',
        'ht-settings-header-inner',
        'settings-md-body',
        'settings-md-nav',
        'settings-nav-group',
        'settings-md-detail',
        'settings-md-detail-inner',
      ]),
    );

    const workbenchStylesTs = readRepoFile('apps/web/src/styles/workbenchStyles.ts');
    const importedCssFiles = Array.from(workbenchStylesTs.matchAll(/import\s+['"]\.\/([^'"]+\.css)['"]/g)).map(
      (m) => m[1]!,
    );
    expect(importedCssFiles.length).toBeGreaterThan(0);

    const eagerWorkbenchCss = importedCssFiles
      .map((file) => readRepoFile(`apps/web/src/styles/${file}`))
      .join('\n')
      .replace(/\/\*[\s\S]*?\*\//g, '');

    for (const cls of renderedLayoutClasses) {
      const ruleRe = new RegExp(`\\.${cls}(?![a-zA-Z0-9_-])[^{]*\\{`);
      expect(eagerWorkbenchCss, `Class .${cls} must be defined in workbenchStyles.ts CSS`).toMatch(ruleRe);
    }

    const remoteModalsCss = readRepoFile('apps/web/src/styles/remote-modals.css').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(remoteModalsCss).toMatch(/\.settings-md-body\s*\{[^}]*display:\s*flex;/s);
    expect(remoteModalsCss).toMatch(/\.settings-md-nav\s*\{[^}]*width:\s*248px;/s);
    expect(remoteModalsCss).toMatch(/\.settings-md-detail-inner\s*\{[^}]*max-width:\s*688px;[^}]*margin:\s*0 auto;/s);
  });
});

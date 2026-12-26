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
import { ACCENT_PALETTES, applyUiPrefsToDom } from '../src/state/uiPrefsAppearance';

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
});

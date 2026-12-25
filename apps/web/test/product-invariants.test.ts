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
} from '../src/state/uiPreferences';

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
});

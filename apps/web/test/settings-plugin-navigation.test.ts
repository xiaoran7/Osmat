/**
 * Behavioral regression tests for registry-driven Settings plugin subview exit,
 * deferred optional runtime hydration, overlay Escape back-handler cleanup,
 * and Settings search / Usage summary aggregation.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n/messages';
import {
  BUILTIN_PLUGIN_SETTINGS_SUBVIEWS,
  buildPluginsCategoryKeywordsFromRegistry,
  buildSettingsPluginCategoryMeta,
  buildUsageCategoryKeywordsFromRegistry,
  buildUsageCategorySummaryFromRegistry,
  createHostPluginRegistry,
  isBuiltinPluginSettingsSubView,
  resolveActiveSettingsPluginSubView,
  resolveSettingsPluginSubViewFallback,
} from '../src/plugins';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import {
  collectText,
  findElement,
  makeCustomPlugin,
  makeMagpieStore,
  makeProductStore,
  setupHookTestEnv,
} from './helpers/settings-plugin-nav-harness';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('settingsPluginNavigation pure helpers', () => {
  it('recognizes all built-in Settings subviews and resolves plugin subview fallbacks', () => {
    const plugin = makeCustomPlugin({ id: 'acme-radar', enabled: true });
    const registry = createHostPluginRegistry([plugin]);

    for (const builtin of BUILTIN_PLUGIN_SETTINGS_SUBVIEWS) {
      expect(isBuiltinPluginSettingsSubView(builtin)).toBe(true);
      expect(resolveActiveSettingsPluginSubView(registry, builtin)).toBeNull();
      expect(resolveSettingsPluginSubViewFallback(registry, builtin)).toBeNull();
    }

    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar')?.plugin.id).toBe('acme-radar');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBeNull();
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar-audit')?.subView?.id).toBe('acme-radar-audit');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBeNull();

    // Installed but disabled: root config view remains valid, nested view exits to parentId
    registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: false }));
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar')?.plugin.id).toBe('acme-radar');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBeNull();
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar-audit')).toBeNull();
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBe('acme-radar');

    // Nested subview explicitly opting out of requiresEnabled remains accessible while disabled
    registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: false, nestedRequiresEnabled: false }));
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar-audit')?.subView?.id).toBe('acme-radar-audit');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBeNull();

    // Uninstalled or unregistered: both root and nested resolve to null and fall back to root
    registry.register(makeCustomPlugin({ id: 'acme-radar', installed: false, enabled: true }));
    expect(resolveActiveSettingsPluginSubView(registry, 'acme-radar')).toBeNull();
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBe('root');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBe('root');

    registry.unregister('acme-radar');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar')).toBe('root');
    expect(resolveSettingsPluginSubViewFallback(registry, 'acme-radar-audit')).toBe('root');
  });

  it('aggregates Usage summary and Settings search keywords from registered plugin slots', () => {
    const registry = createHostPluginRegistry([
      makeCustomPlugin({
        id: 'acme-radar',
        enabled: true,
        withUsage: true,
        keywords: ['quartz-beacon', 'radar-trace'],
      }),
      makeCustomPlugin({
        id: 'relay-only',
        enabled: false,
        withUsage: false,
        keywords: ['packet-bridge'],
      }),
    ]);

    expect(buildUsageCategorySummaryFromRegistry(registry, true)).toBe('Workstations · Acme Radar · Local');
    expect(buildUsageCategorySummaryFromRegistry(registry, false)).toBe('工作站 · Acme Radar · 本机');

    const usageKeywords = buildUsageCategoryKeywordsFromRegistry(registry).toLowerCase();
    expect(usageKeywords).toContain('quartz-beacon');
    expect(usageKeywords).toContain('acme radar usage');
    expect(usageKeywords).not.toContain('packet-bridge');

    const pluginsKeywords = buildPluginsCategoryKeywordsFromRegistry(registry).toLowerCase();
    expect(pluginsKeywords).toContain('quartz-beacon');
    expect(pluginsKeywords).toContain('packet-bridge');
    expect(pluginsKeywords).toContain('acme radar audit');

    const meta = buildSettingsPluginCategoryMeta(registry, true);
    expect(meta.usageSummary).toBe('Workstations · Acme Radar · Local');
    expect(meta.usageKeywords.toLowerCase()).toContain('radar-trace');
    expect(meta.pluginsKeywords.toLowerCase()).toContain('packet-bridge');
  });
});

describe('SettingsPluginsPanel generic plugin subview exit and Escape back-handler cleanup', () => {
  it('resets active non-Magpie root & nested subviews to root on unregister/uninstall, clears overlay back handler, and stays at root on re-register', async () => {
    const env = await setupHookTestEnv('en');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const { consumeTopOverlayBack, registerOverlayBackHandler } = await import('../src/components/Primitives');
      const store = makeProductStore();
      const registry = createHostPluginRegistry([makeCustomPlugin({ id: 'acme-radar', enabled: true })]);
      const outerEscapeSpy = vi.fn();
      const releaseOuter = registerOverlayBackHandler(outerEscapeSpy);

      try {
        // 1. Open custom plugin root subview
        let tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).toContain('Acme Radar Plugin');
        expect(collectText(tree)).toContain('ACME_ROOT_BODY');

        // 2. Unregister plugin in-place -> exits to root and removes overlay back handler
        registry.unregister('acme-radar');
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).not.toContain('ACME_ROOT_BODY');
        expect(collectText(tree)).toContain('Local MCP');

        // Escape must hit the outer Settings handler, not a stale plugin back handler
        expect(consumeTopOverlayBack()).toBe(true);
        expect(outerEscapeSpy).toHaveBeenCalledTimes(1);

        // 3. Re-register plugin -> panel stays at root instead of reopening stale subview
        registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: true }));
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).not.toContain('ACME_ROOT_BODY');
        expect(collectText(tree)).toContain('Acme Radar Plugin');
        expect(collectText(tree)).toContain('Local MCP');

        // 4. Open nested subview, disable plugin -> exits to parentId (acme-radar), Escape returns to root
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        expect(collectText(tree)).toContain('ACME_NESTED_AUDIT_BODY');

        registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: false }));
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 2,
          }),
        );
        expect(collectText(tree)).toContain('ACME_ROOT_BODY');
        expect(collectText(tree)).not.toContain('ACME_NESTED_AUDIT_BODY');

        // 5. Uninstall plugin while nested subview is active -> resets to root and clears back handler
        registry.register(makeCustomPlugin({ id: 'acme-radar', enabled: true }));
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 3,
          }),
        );
        registry.register(makeCustomPlugin({ id: 'acme-radar', installed: false, enabled: true }));
        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 3,
          }),
        );
        tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            pluginRegistry: registry,
            settingsOpen: true,
            initialSubView: 'acme-radar-audit',
            initialSubViewSeq: 3,
          }),
        );
        expect(collectText(tree)).not.toContain('ACME_NESTED_AUDIT_BODY');
        expect(collectText(tree)).not.toContain('ACME_ROOT_BODY');
        expect(consumeTopOverlayBack()).toBe(true);
        expect(outerEscapeSpy).toHaveBeenCalledTimes(2);
      } finally {
        releaseOuter();
      }
    } finally {
      env.cleanup();
    }
  });

  it('exits magpie-telemetry to magpie when Magpie is disabled and to root when uninstalled', async () => {
    const env = await setupHookTestEnv('zh');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeProductStore();

      let tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: true }),
          magpieAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 配额与用量看板');

      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: true,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 云端网关插件');
      expect(collectText(tree)).not.toContain('Magpie 配额与用量看板');

      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: makeMagpieStore({ enabled: false }),
          magpieAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).not.toContain('Magpie 云端网关插件');
      expect(collectText(tree)).toContain('本地 MCP 服务');
    } finally {
      env.cleanup();
    }
  });
});

describe('OsmatSettingsPage registry-driven search and Usage summary', () => {
  it('matches custom plugin keywords in Plugins & Usage categories and updates when registry changes', async () => {
    const env = await setupHookTestEnv('en');
    try {
      const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
      const store = makeProductStore();
      const registry = createHostPluginRegistry([
        makeCustomPlugin({
          id: 'acme-radar',
          enabled: true,
          withUsage: true,
          keywords: ['quartz-beacon'],
        }),
      ]);

      const renderPage = () =>
        env.renderWithHarness(() =>
          OsmatSettingsPage({
            open: true,
            store,
            pluginRegistry: registry,
            isMobile: true,
            themeMode: 'light',
            onThemeModeChange: () => {},
            prefs: DEFAULT_UI_PREFS,
            updateUiPrefs: () => {},
            resetAppearance: async () => {},
            customMediaObjectUrl: '',
            setCustomMediaObjectUrl: () => {},
          }),
        );

      let tree = renderPage();
      expect(collectText(tree)).toContain('Workstations · Acme Radar · Local');

      const searchInput = findElement(tree, (el) => el.type === 'input' && el.props.type === 'search');
      expect(searchInput).not.toBeNull();
      const onChange = searchInput!.props.onChange as (e: { target: { value: string } }) => void;

      onChange({ target: { value: 'quartz-beacon' } });
      tree = renderPage();
      const matchedText = collectText(tree);
      expect(matchedText).toContain('Plugins & Automation');
      expect(matchedText).toContain('Usage & Insights');
      expect(matchedText).not.toContain(MESSAGES.en.settingsNoMatch);

      // Unregister in-place on the same registry instance -> refreshes memoized summary & search results
      registry.unregister('acme-radar');
      tree = renderPage();
      expect(collectText(tree)).toContain(MESSAGES.en.settingsNoMatch);

      onChange({ target: { value: '' } });
      tree = renderPage();
      expect(collectText(tree)).toContain('Workstations · Local');
      expect(collectText(tree)).not.toContain('Acme Radar');
    } finally {
      env.cleanup();
    }
  });
});

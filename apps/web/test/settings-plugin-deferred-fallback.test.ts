/**
 * Behavioral regression tests for deferred optional plugin runtime hydration
 * and per-target fallback in SettingsPluginsPanel and OsmatSettingsPage
 * (`apps/web/test/settings-plugin-deferred-fallback.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveExternalUsageSubView, shouldResetUsagePluginSubView } from '../src/plugins';
import { createDormantDovetPluginStore, createDormantMagpiePluginStore } from '../src/state/deferredPluginStubs';
import { isOptionalPluginRuntimePending, resolveOptionalPluginAvailability } from '../src/state/pluginAvailability';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import {
  collectText,
  findElement,
  makeCustomPlugin,
  makeDovetStore,
  makeMagpieStore,
  makeProductStore,
  setupHookTestEnv,
} from './helpers/settings-plugin-nav-harness';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Deferred optional plugin runtime cold-boot deep links', () => {
  it('scopes isOptionalPluginRuntimePending strictly to the target plugin and ignores unrelated or invalid routes', () => {
    // Missing or empty target never waits
    expect(isOptionalPluginRuntimePending({ connectionMode: 'server-hub' })).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: false },
      }),
    ).toBe(false);

    // Magpie targets check only magpiePlugin
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: true },
        targetSubView: 'magpie',
        category: 'plugins',
      }),
    ).toBe(true);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: true },
        targetSubView: 'magpie-telemetry',
        category: 'plugins',
      }),
    ).toBe(true);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: true },
        targetSubView: 'magpie',
        category: 'usage',
      }),
    ).toBe(true);

    // Explicitly uninstalled Magpie is terminal even when Dovet stays configLoaded: false (pending/failed)
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false, lifecycle: { installed: false } },
        dovetPlugin: { configLoaded: false },
        targetSubView: 'magpie',
        category: 'usage',
      }),
    ).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false, installed: false },
        dovetPlugin: { configLoaded: false },
        targetSubView: 'magpie',
        category: 'plugins',
      }),
    ).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: true },
        dovetPlugin: { configLoaded: false },
        targetSubView: 'magpie-telemetry',
        category: 'plugins',
      }),
    ).toBe(false);

    // Dovet target checks only dovetPlugin under plugins; usage has no Dovet slot
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: true },
        dovetPlugin: { configLoaded: false },
        targetSubView: 'dovet',
        category: 'plugins',
      }),
    ).toBe(true);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: true },
        targetSubView: 'dovet',
        category: 'plugins',
      }),
    ).toBe(false);
    expect(
      isOptionalPluginRuntimePending({
        connectionMode: 'server-hub',
        magpiePlugin: { configLoaded: false },
        dovetPlugin: { configLoaded: false },
        targetSubView: 'dovet',
        category: 'usage',
      }),
    ).toBe(false);

    // Invalid non-plugin routes and built-in routes never wait even when both plugins are pending
    for (const invalidTarget of ['unknown-route', 'root', 'local-mcp', 'local', 'workstations']) {
      expect(
        isOptionalPluginRuntimePending({
          connectionMode: 'server-hub',
          magpiePlugin: { configLoaded: false },
          dovetPlugin: { configLoaded: false },
          targetSubView: invalidTarget,
          category: 'plugins',
        }),
      ).toBe(false);
      expect(
        isOptionalPluginRuntimePending({
          connectionMode: 'server-hub',
          magpiePlugin: { configLoaded: false },
          dovetPlugin: { configLoaded: false },
          targetSubView: invalidTarget,
          category: 'usage',
        }),
      ).toBe(false);
    }

    // Unsupported hosts never wait
    for (const mode of ['platform-gateway', 'browser-local']) {
      expect(
        isOptionalPluginRuntimePending({
          connectionMode: mode,
          magpiePlugin: { configLoaded: false },
          dovetPlugin: { configLoaded: false },
          targetSubView: 'magpie',
          category: 'plugins',
        }),
      ).toBe(false);
      expect(
        isOptionalPluginRuntimePending({
          connectionMode: mode,
          magpiePlugin: { configLoaded: false },
          dovetPlugin: { configLoaded: false },
          targetSubView: 'magpie',
          category: 'usage',
        }),
      ).toBe(false);
    }

    const enabledMagpie = [makeCustomPlugin({ id: 'magpie', enabled: true })];
    const disabledMagpie = [makeCustomPlugin({ id: 'magpie', enabled: false })];
    expect(resolveExternalUsageSubView('magpie', [], true)).toBe('magpie');
    expect(resolveExternalUsageSubView('magpie', [], false)).toBe('root');
    expect(resolveExternalUsageSubView('magpie', enabledMagpie, false)).toBe('magpie');
    expect(resolveExternalUsageSubView('local', [], false)).toBe('local');
    expect(shouldResetUsagePluginSubView('magpie', [], true)).toBe(false);
    expect(shouldResetUsagePluginSubView('magpie', [], false)).toBe(true);
    expect(shouldResetUsagePluginSubView('magpie', disabledMagpie, false)).toBe(true);
    expect(shouldResetUsagePluginSubView('magpie', enabledMagpie, false)).toBe(false);
    expect(shouldResetUsagePluginSubView('workstations', [], false)).toBe(false);
  });

  it.each([
    { target: 'magpie' as const, expectedText: 'Magpie 云端网关插件' },
    { target: 'dovet' as const, expectedText: 'Dovet' },
    { target: 'magpie-telemetry' as const, expectedText: 'Magpie 配额与用量看板' },
  ])('holds SettingsPluginsPanel cold-boot deep link "$target" until configLoaded transitions to true', async ({ target, expectedText }) => {
    const env = await setupHookTestEnv('zh');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeProductStore('server-hub');
      const dormantMagpie = createDormantMagpiePluginStore('server-hub', () => {});
      const dormantDovet = createDormantDovetPluginStore('server-hub', () => {});
      const pendingAvail = resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: dormantMagpie,
        dovetPlugin: dormantDovet,
      });

      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: dormantDovet,
          magpieAvailable: pendingAvail.magpieAvailable,
          dovetAvailable: pendingAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: target,
          initialSubViewSeq: 1,
        }),
      );

      const liveMagpie = makeMagpieStore({ enabled: true }, { configLoaded: true });
      const liveDovet = makeDovetStore({ enabled: true }, { configLoaded: true });
      const loadedAvail = resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: liveMagpie,
        dovetPlugin: liveDovet,
      });
      const tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: liveMagpie,
          dovetPlugin: liveDovet,
          magpieAvailable: loadedAvail.magpieAvailable,
          dovetAvailable: loadedAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: target,
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain(expectedText);
      expect(collectText(tree)).not.toContain('本地 MCP 服务');
    } finally {
      env.cleanup();
    }
  });

  it('falls back to magpie when disabled and to root when uninstalled even if the sibling plugin remains pending/failed', async () => {
    const env = await setupHookTestEnv('zh');
    try {
      const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
      const store = makeProductStore('server-hub');
      const dormantMagpie = createDormantMagpiePluginStore('server-hub', () => {});
      const stuckPendingDovet = makeDovetStore({ enabled: false }, { configLoaded: false });

      // 1. Cold boot deep link to magpie-telemetry while both pending; Magpie loads disabled while Dovet stays pending/failed
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: false,
          dovetAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );

      const disabledMagpie = makeMagpieStore({ enabled: false }, { configLoaded: true });
      const disabledAvail = resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: disabledMagpie,
        dovetPlugin: stuckPendingDovet,
      });
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: disabledMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: disabledAvail.magpieAvailable,
          dovetAvailable: disabledAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      let tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: disabledMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: disabledAvail.magpieAvailable,
          dovetAvailable: disabledAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: 'magpie-telemetry',
          initialSubViewSeq: 1,
        }),
      );
      expect(collectText(tree)).toContain('Magpie 云端网关插件');
      expect(collectText(tree)).not.toContain('Magpie 配额与用量看板');

      // 2. Cold boot deep link to magpie resolves as uninstalled while Dovet remains configLoaded: false -> falls back to root
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: false,
          dovetAvailable: false,
          settingsOpen: true,
          initialSubView: 'magpie',
          initialSubViewSeq: 2,
        }),
      );
      const uninstalledMagpie = makeMagpieStore(
        { enabled: false },
        { configLoaded: false, lifecycle: { installed: false, enabled: false, source: 'none', configPath: '', hasLegacyConfig: false } },
      );
      const uninstalledAvail = resolveOptionalPluginAvailability({
        connectionMode: 'server-hub',
        magpiePlugin: uninstalledMagpie,
        dovetPlugin: stuckPendingDovet,
      });
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: uninstalledMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: uninstalledAvail.magpieAvailable,
          dovetAvailable: uninstalledAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: 'magpie',
          initialSubViewSeq: 2,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: uninstalledMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: uninstalledAvail.magpieAvailable,
          dovetAvailable: uninstalledAvail.dovetAvailable,
          settingsOpen: true,
          initialSubView: 'magpie',
          initialSubViewSeq: 2,
        }),
      );
      expect(collectText(tree)).toContain('本地 MCP 服务');
      expect(collectText(tree)).not.toContain('Magpie 云端网关插件');

      // 3. Invalid non-plugin route falls back to root immediately even while both plugins are pending
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: false,
          dovetAvailable: false,
          settingsOpen: true,
          initialSubView: 'nonexistent-route',
          initialSubViewSeq: 3,
        }),
      );
      env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: false,
          dovetAvailable: false,
          settingsOpen: true,
          initialSubView: 'nonexistent-route',
          initialSubViewSeq: 3,
        }),
      );
      tree = env.renderWithHarness(() =>
        SettingsPluginsPanel({
          store,
          magpiePlugin: dormantMagpie,
          dovetPlugin: stuckPendingDovet,
          magpieAvailable: false,
          dovetAvailable: false,
          settingsOpen: true,
          initialSubView: 'nonexistent-route',
          initialSubViewSeq: 3,
        }),
      );
      expect(collectText(tree)).toContain('本地 MCP 服务');
    } finally {
      env.cleanup();
    }
  });

  it.each(['platform-gateway', 'browser-local'] as const)(
    'falls back immediately on unsupported host "%s" even when plugin stubs have configLoaded false',
    async (connectionMode) => {
      const env = await setupHookTestEnv('zh');
      try {
        const { SettingsPluginsPanel } = await import('../src/components/SettingsPluginsAndSystemPanels');
        const store = makeProductStore(connectionMode);
        const pendingMagpie = makeMagpieStore({ enabled: false }, { configLoaded: false });
        const pendingDovet = makeDovetStore({ enabled: false }, { configLoaded: false });

        env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store,
            magpiePlugin: pendingMagpie,
            dovetPlugin: pendingDovet,
            magpieAvailable: false,
            dovetAvailable: false,
            settingsOpen: true,
            initialSubView: 'magpie',
            initialSubViewSeq: 1,
          }),
        );
        const tree = env.renderWithHarness(() =>
          SettingsPluginsPanel({
            store: makeProductStore('server-hub'),
            magpiePlugin: makeMagpieStore({ enabled: true }, { configLoaded: true }),
            dovetPlugin: makeDovetStore({ enabled: true }, { configLoaded: true }),
            magpieAvailable: true,
            dovetAvailable: true,
            settingsOpen: true,
            initialSubView: 'magpie',
            initialSubViewSeq: 1,
          }),
        );
        expect(collectText(tree)).toContain('本地 MCP 服务');
      } finally {
        env.cleanup();
      }
    },
  );

  it('preserves OsmatSettingsPage usage/magpie deep link across hydration, ignores sibling pending/failed state, and rejects invalid usage routes', async () => {
    const env = await setupHookTestEnv('zh');
    try {
      const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
      const { SettingsUsagePanel } = await import('../src/components/SettingsUsagePanel');
      const store = makeProductStore('server-hub');
      const dormantMagpie = createDormantMagpiePluginStore('server-hub', () => {});
      const dormantDovet = createDormantDovetPluginStore('server-hub', () => {});
      const stuckPendingDovet = makeDovetStore({ enabled: false }, { configLoaded: false });
      const liveMagpie = makeMagpieStore({ enabled: true }, { configLoaded: true });
      const disabledMagpie = makeMagpieStore({ enabled: false }, { configLoaded: true });
      const liveDovet = makeDovetStore({ enabled: true }, { configLoaded: true });
      const uninstalledMagpie = makeMagpieStore(
        { enabled: false },
        { configLoaded: false, lifecycle: { installed: false, enabled: false, source: 'none', configPath: '', hasLegacyConfig: false } },
      );

      const renderPage = (opts: {
        open?: boolean;
        connectionMode?: 'server-hub' | 'platform-gateway' | 'browser-local';
        magpiePlugin?: typeof dormantMagpie;
        dovetPlugin?: typeof dormantDovet;
        externalNavTarget?: { category: 'usage' | 'plugins'; subView?: string; seq: number } | null;
      }) =>
        env.renderWithHarness(() =>
          OsmatSettingsPage({
            open: opts.open ?? true,
            store: opts.connectionMode ? makeProductStore(opts.connectionMode) : store,
            magpiePlugin: opts.magpiePlugin ?? dormantMagpie,
            dovetPlugin: opts.dovetPlugin ?? dormantDovet,
            isMobile: false,
            themeMode: 'light',
            onThemeModeChange: () => {},
            prefs: DEFAULT_UI_PREFS,
            updateUiPrefs: () => {},
            resetAppearance: async () => {},
            customMediaObjectUrl: '',
            setCustomMediaObjectUrl: () => {},
            externalNavTarget: opts.externalNavTarget,
          }),
        );

      const getUsageSubView = (tree: ReturnType<typeof renderPage>) => {
        const panel = findElement(tree, (el) => el.type === SettingsUsagePanel);
        return panel?.props.subView as string | undefined;
      };

      // 1. Cold boot usage/magpie deep link while configLoaded === false
      const nav1 = { category: 'usage' as const, subView: 'magpie', seq: 1 };
      renderPage({ externalNavTarget: nav1 });
      let tree = renderPage({ externalNavTarget: nav1 });
      expect(getUsageSubView(tree)).toBe('magpie');

      // Hydrate enabled -> stays on usage/magpie even if Dovet is still pending
      tree = renderPage({ magpiePlugin: liveMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav1 });
      expect(getUsageSubView(tree)).toBe('magpie');

      // Hydrate disabled -> resets to root even if Dovet stays pending/failed
      renderPage({ magpiePlugin: disabledMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav1 });
      tree = renderPage({ magpiePlugin: disabledMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav1 });
      expect(getUsageSubView(tree)).toBe('root');

      // 2. Closing Settings while pending clears usage/magpie so it does not reopen when loaded
      const nav2 = { category: 'usage' as const, subView: 'magpie', seq: 2 };
      renderPage({ externalNavTarget: nav2 });
      renderPage({ open: false, externalNavTarget: nav2 });
      tree = renderPage({ open: true, magpiePlugin: liveMagpie, dovetPlugin: liveDovet, externalNavTarget: nav2 });
      expect(getUsageSubView(tree)).toBe('root');

      // 3. Selecting another category while pending clears usage/magpie
      const nav3 = { category: 'usage' as const, subView: 'magpie', seq: 3 };
      renderPage({ externalNavTarget: nav3 });
      tree = renderPage({ externalNavTarget: nav3 });
      const connBtn = findElement(
        tree,
        (el) => el.type === 'button' && collectText(el).includes('账号与模型'),
      );
      expect(connBtn).not.toBeNull();
      (connBtn!.props.onClick as () => void)();
      tree = renderPage({ magpiePlugin: liveMagpie, dovetPlugin: liveDovet, externalNavTarget: nav3 });
      expect(findElement(tree, (el) => el.type === SettingsUsagePanel)).toBeNull();

      // 4. Calling navigateUsage while pending overwrites usage/magpie
      const nav4 = { category: 'usage' as const, subView: 'magpie', seq: 4 };
      renderPage({ externalNavTarget: nav4 });
      tree = renderPage({ externalNavTarget: nav4 });
      const usagePanel = findElement(tree, (el) => el.type === SettingsUsagePanel);
      expect(usagePanel).not.toBeNull();
      (usagePanel!.props.onNavigate as (v: string) => void)('local');
      tree = renderPage({ magpiePlugin: liveMagpie, dovetPlugin: liveDovet, externalNavTarget: nav4 });
      expect(getUsageSubView(tree)).toBe('local');

      // 5. Unsupported host falls back immediately
      const nav5 = { category: 'usage' as const, subView: 'magpie', seq: 5 };
      renderPage({ connectionMode: 'browser-local', externalNavTarget: nav5 });
      tree = renderPage({ connectionMode: 'browser-local', externalNavTarget: nav5 });
      expect(getUsageSubView(tree)).toBe('root');

      // 6. Cold boot usage/magpie resolves as uninstalled while Dovet remains pending/failed -> resets to root
      const nav6 = { category: 'usage' as const, subView: 'magpie', seq: 6 };
      renderPage({ magpiePlugin: dormantMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav6 });
      tree = renderPage({ magpiePlugin: dormantMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav6 });
      expect(getUsageSubView(tree)).toBe('magpie');
      renderPage({ magpiePlugin: uninstalledMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav6 });
      tree = renderPage({ magpiePlugin: uninstalledMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav6 });
      expect(getUsageSubView(tree)).toBe('root');

      // 7. Direct navigation to usage/magpie when Magpie is already uninstalled and Dovet is pending/failed -> immediate root
      const nav7 = { category: 'usage' as const, subView: 'magpie', seq: 7 };
      renderPage({ magpiePlugin: uninstalledMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav7 });
      tree = renderPage({ magpiePlugin: uninstalledMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav7 });
      expect(getUsageSubView(tree)).toBe('root');

      // 8. Invalid non-plugin usage routes (including 'dovet' which has no usage slot) fall back immediately while both pending
      const nav8 = { category: 'usage' as const, subView: 'nonexistent-usage', seq: 8 };
      renderPage({ magpiePlugin: dormantMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav8 });
      tree = renderPage({ magpiePlugin: dormantMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav8 });
      expect(getUsageSubView(tree)).toBe('root');

      const nav9 = { category: 'usage' as const, subView: 'dovet', seq: 9 };
      renderPage({ magpiePlugin: dormantMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav9 });
      tree = renderPage({ magpiePlugin: dormantMagpie, dovetPlugin: stuckPendingDovet, externalNavTarget: nav9 });
      expect(getUsageSubView(tree)).toBe('root');
    } finally {
      env.cleanup();
    }
  });
});

/**
 * Behavioral unit tests for MagpiePluginLifecycleCard cancel focus restoration
 * after trigger remount and SUPERSEDED lifecycle error filtering.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: (() => void) | void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue;
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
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
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

import type { MagpiePluginLifecycleStatus } from '../src/lib/magpieLifecycleClient';
import { MagpiePluginLifecycleCard } from '../src/plugins/MagpiePluginLifecycleCard';
import { createDormantMagpiePluginStore } from '../src/state/deferredPluginStubs';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';

function createHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateIdx: 0, refIdx: 0, effectIdx: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.effectIdx = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (eff && eff.cleanup === undefined && eff.fn) {
      const fn = eff.fn;
      eff.fn = null as unknown as () => void;
      eff.cleanup = fn();
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
}

function makeLifecycle(overrides: Partial<MagpiePluginLifecycleStatus> = {}): MagpiePluginLifecycleStatus {
  const state = overrides.state ?? 'installed_enabled';
  return {
    pluginId: 'magpie',
    state,
    installed: overrides.installed ?? state !== 'not_installed',
    enabled: overrides.enabled ?? state === 'installed_enabled',
    storeInitialized: overrides.storeInitialized ?? state !== 'not_installed',
    hasLegacyConfig: overrides.hasLegacyConfig ?? false,
    migratedFromLegacy: overrides.migratedFromLegacy ?? false,
    updatedAt: overrides.updatedAt ?? '2026-12-28T00:00:00.000Z',
  };
}

function collectElements(
  node: ReactNode,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && 'props' in node) {
    return textOf((node as ReactElement<{ children?: ReactNode }>).props?.children);
  }
  return '';
}

function installRafWindowStub() {
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  const cancelAnimationFrame = vi.fn((id: number) => {
    queue.delete(id);
  });
  vi.stubGlobal('window', { requestAnimationFrame, cancelAnimationFrame });
  return {
    queue,
    requestAnimationFrame,
    cancelAnimationFrame,
    flushAll() {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, cb] of entries) cb(16);
    },
  };
}

function syncMountedRefs(
  h: HookHarness,
  tree: ReactNode,
  triggerFocus: ReturnType<typeof vi.fn>,
  cancelFocus: ReturnType<typeof vi.fn>,
) {
  const buttons = collectElements(tree).filter((el) => el.type === 'button');
  const hasTrigger = buttons.some((b) => textOf(b).includes('卸载插件'));
  const hasCancel = buttons.some((b) => textOf(b).includes('取消'));
  (h.refs[0] as { current: unknown }).current = hasTrigger ? { focus: triggerFocus } : null;
  (h.refs[1] as { current: unknown }).current = hasCancel ? { focus: cancelFocus } : null;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MagpiePluginLifecycleCard cancel focus restoration', () => {
  it('does not focus the uninstall trigger on initial mount', () => {
    const raf = installRafWindowStub();
    const h = createHarness();
    const triggerFocus = vi.fn();
    const cancelFocus = vi.fn();
    const store: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
      lifecycleBusy: false,
    };

    const tree = renderWithHarness(h, () => MagpiePluginLifecycleCard({ magpiePlugin: store }));
    syncMountedRefs(h, tree, triggerFocus, cancelFocus);
    flushEffects(h);
    raf.flushAll();

    expect(triggerFocus).not.toHaveBeenCalled();
    expect(cancelFocus).not.toHaveBeenCalled();
    expect(raf.requestAnimationFrame).not.toHaveBeenCalled();
    unmountHarness(h);
  });

  it('restores focus to the remounted trigger button after Cancel click and Escape via requestAnimationFrame', () => {
    const raf = installRafWindowStub();
    const h = createHarness();
    const triggerFocus = vi.fn();
    const cancelFocus = vi.fn();
    const store: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
      lifecycleBusy: false,
    };

    const renderAndCommit = () => {
      const tree = renderWithHarness(h, () => MagpiePluginLifecycleCard({ magpiePlugin: store }));
      syncMountedRefs(h, tree, triggerFocus, cancelFocus);
      flushEffects(h);
      return tree;
    };

    // Initial mount
    let tree = renderAndCommit();
    const uninstallBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('卸载插件'));
    expect(uninstallBtn).toBeDefined();

    // Open confirmation -> trigger unmounts, cancel button mounts and receives focus on rAF
    (uninstallBtn!.props.onClick as () => void)();
    tree = renderAndCommit();
    expect((h.refs[0] as { current: unknown }).current).toBeNull();
    raf.flushAll();
    expect(cancelFocus).toHaveBeenCalledTimes(1);

    // Click Cancel -> synchronously trigger is still unmounted; focus happens only after remount + rAF
    const cancelBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('取消'));
    expect(cancelBtn).toBeDefined();
    (cancelBtn!.props.onClick as () => void)();
    expect(triggerFocus).not.toHaveBeenCalled();

    tree = renderAndCommit();
    expect((h.refs[0] as { current: unknown }).current).not.toBeNull();
    expect(triggerFocus).not.toHaveBeenCalled();
    raf.flushAll();
    expect(triggerFocus).toHaveBeenCalledTimes(1);

    // Re-open confirmation and press Escape -> restores focus after remount + rAF
    const remountedTrigger = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('卸载插件'));
    (remountedTrigger!.props.onClick as () => void)();
    tree = renderAndCommit();
    raf.flushAll();
    expect(cancelFocus).toHaveBeenCalledTimes(2);

    const confirmRegion = collectElements(tree).find((el) => el.props.role === 'region');
    expect(confirmRegion).toBeDefined();
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    (confirmRegion!.props.onKeyDown as (e: unknown) => void)({
      key: 'Escape',
      preventDefault,
      stopPropagation,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(triggerFocus).toHaveBeenCalledTimes(1);

    tree = renderAndCommit();
    expect(triggerFocus).toHaveBeenCalledTimes(1);
    raf.flushAll();
    expect(triggerFocus).toHaveBeenCalledTimes(2);

    unmountHarness(h);
  });

  it('cancels pending trigger focus when confirmation re-opens or lifecycle transitions to not_installed', () => {
    const raf = installRafWindowStub();
    const h = createHarness();
    const triggerFocus = vi.fn();
    const cancelFocus = vi.fn();
    let store: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
      lifecycleBusy: false,
    };

    const renderAndCommit = () => {
      const tree = renderWithHarness(h, () => MagpiePluginLifecycleCard({ magpiePlugin: store }));
      syncMountedRefs(h, tree, triggerFocus, cancelFocus);
      flushEffects(h);
      return tree;
    };

    // 1) Open -> Cancel -> Re-open BEFORE rAF fires: pending trigger focus must be cancelled
    let tree = renderAndCommit();
    let triggerBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('卸载插件'));
    (triggerBtn!.props.onClick as () => void)();
    tree = renderAndCommit();
    raf.flushAll();

    const cancelBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('取消'));
    (cancelBtn!.props.onClick as () => void)();
    tree = renderAndCommit();
    expect(raf.queue.size).toBe(1);

    triggerBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('卸载插件'));
    (triggerBtn!.props.onClick as () => void)();
    tree = renderAndCommit();
    expect(raf.cancelAnimationFrame).toHaveBeenCalled();
    raf.flushAll();
    expect(triggerFocus).not.toHaveBeenCalled();
    expect(cancelFocus).toHaveBeenCalledTimes(2);

    // 2) Cancel -> lifecycle becomes not_installed BEFORE rAF fires: trigger focus must not fire
    const cancelBtn2 = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('取消'));
    (cancelBtn2!.props.onClick as () => void)();
    tree = renderAndCommit();
    expect(raf.queue.size).toBe(1);

    store = {
      ...store,
      lifecycle: makeLifecycle({ state: 'not_installed' }),
    };
    tree = renderAndCommit();
    raf.flushAll();
    expect(triggerFocus).not.toHaveBeenCalled();

    unmountHarness(h);
  });

  it('preserves pending trigger focus and avoids re-focusing Cancel across installed_enabled <-> installed_disabled updates', () => {
    const raf = installRafWindowStub();
    const h = createHarness();
    const triggerFocus = vi.fn();
    const cancelFocus = vi.fn();
    let store: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
      lifecycleBusy: false,
    };

    const renderAndCommit = () => {
      const tree = renderWithHarness(h, () => MagpiePluginLifecycleCard({ magpiePlugin: store }));
      syncMountedRefs(h, tree, triggerFocus, cancelFocus);
      flushEffects(h);
      return tree;
    };

    // 1) Open confirmation -> Cancel receives initial focus once; installed state update must not re-focus Cancel
    let tree = renderAndCommit();
    const triggerBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('卸载插件'));
    (triggerBtn!.props.onClick as () => void)();
    tree = renderAndCommit();
    raf.flushAll();
    expect(cancelFocus).toHaveBeenCalledTimes(1);

    const rafCallsAfterOpen = raf.requestAnimationFrame.mock.calls.length;
    store = {
      ...store,
      lifecycle: makeLifecycle({ state: 'installed_disabled' }),
    };
    tree = renderAndCommit();
    raf.flushAll();
    expect(cancelFocus).toHaveBeenCalledTimes(1);
    expect(raf.requestAnimationFrame).toHaveBeenCalledTimes(rafCallsAfterOpen);

    // 2) Cancel confirmation, then transition installed_disabled -> installed_enabled BEFORE rAF fires
    const cancelBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('取消'));
    (cancelBtn!.props.onClick as () => void)();
    tree = renderAndCommit();
    expect(raf.queue.size).toBe(1);
    expect(triggerFocus).not.toHaveBeenCalled();

    store = {
      ...store,
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
    };
    tree = renderAndCommit();
    expect(raf.cancelAnimationFrame).toHaveBeenCalled();
    expect(raf.queue.size).toBe(1);
    expect(triggerFocus).not.toHaveBeenCalled();

    raf.flushAll();
    expect(triggerFocus).toHaveBeenCalledTimes(1);

    // 3) Subsequent installed_enabled -> installed_disabled update must not re-focus trigger once consumed
    store = {
      ...store,
      lifecycle: makeLifecycle({ state: 'installed_disabled' }),
    };
    renderAndCommit();
    raf.flushAll();
    expect(triggerFocus).toHaveBeenCalledTimes(1);

    unmountHarness(h);
  });
});

describe('MagpiePluginLifecycleCard SUPERSEDED outcome filtering', () => {
  it('ignores SUPERSEDED outcomes from install, migrate, and uninstall without rendering role="alert" or toasting', async () => {
    const onToast = vi.fn();

    // 1) Install & Migrate SUPERSEDED
    const hInstall = createHarness();
    const installMock = vi.fn().mockResolvedValue({
      ok: false,
      lifecycle: null,
      config: null,
      error: 'SUPERSEDED',
      message: 'Request superseded',
    });
    const migrateMock = vi.fn().mockResolvedValue({
      ok: false,
      lifecycle: null,
      config: null,
      error: 'SUPERSEDED',
      message: 'Request superseded',
    });
    const notInstalledStore: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: true }),
      lifecycleBusy: false,
      installPlugin: installMock,
      migrateLegacyPlugin: migrateMock,
    };

    let tree = renderWithHarness(hInstall, () =>
      MagpiePluginLifecycleCard({ magpiePlugin: notInstalledStore, onToast }),
    );
    const installBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('安装插件'));
    await (installBtn!.props.onClick as () => Promise<void>)();
    tree = renderWithHarness(hInstall, () =>
      MagpiePluginLifecycleCard({ magpiePlugin: notInstalledStore, onToast }),
    );
    expect(collectElements(tree).find((el) => el.props.role === 'alert')).toBeUndefined();

    const migrateBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('迁移旧版配置'));
    await (migrateBtn!.props.onClick as () => Promise<void>)();
    tree = renderWithHarness(hInstall, () =>
      MagpiePluginLifecycleCard({ magpiePlugin: notInstalledStore, onToast }),
    );
    expect(collectElements(tree).find((el) => el.props.role === 'alert')).toBeUndefined();
    expect(onToast).not.toHaveBeenCalled();
    unmountHarness(hInstall);

    // 2) Uninstall SUPERSEDED
    const hUninstall = createHarness();
    const uninstallMock = vi.fn().mockResolvedValue({
      ok: false,
      lifecycle: null,
      config: null,
      error: 'SUPERSEDED',
      message: 'Request superseded',
    });
    const installedStore: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
      lifecycleBusy: false,
      uninstallPlugin: uninstallMock,
    };

    tree = renderWithHarness(hUninstall, () =>
      MagpiePluginLifecycleCard({ magpiePlugin: installedStore, onToast }),
    );
    const triggerBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('卸载插件'));
    (triggerBtn!.props.onClick as () => void)();
    tree = renderWithHarness(hUninstall, () =>
      MagpiePluginLifecycleCard({ magpiePlugin: installedStore, onToast }),
    );
    const confirmBtn = collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('确认卸载'));
    await (confirmBtn!.props.onClick as () => Promise<void>)();
    tree = renderWithHarness(hUninstall, () =>
      MagpiePluginLifecycleCard({ magpiePlugin: installedStore, onToast }),
    );
    expect(collectElements(tree).find((el) => el.props.role === 'alert')).toBeUndefined();
    expect(onToast).not.toHaveBeenCalled();
    unmountHarness(hUninstall);
  });

  it('still renders role="alert" for real errors such as MODE_BLOCKED across install, migrate, and uninstall', async () => {
    const modeBlockedOutcome = {
      ok: false as const,
      lifecycle: null,
      config: null,
      error: 'MODE_BLOCKED',
      message: 'Plugin unavailable in current connection mode',
    };

    // Install MODE_BLOCKED
    const h1 = createHarness();
    const store1: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'not_installed', hasLegacyConfig: true }),
      lifecycleBusy: false,
      installPlugin: vi.fn().mockResolvedValue(modeBlockedOutcome),
      migrateLegacyPlugin: vi.fn().mockResolvedValue(modeBlockedOutcome),
    };
    let tree = renderWithHarness(h1, () => MagpiePluginLifecycleCard({ magpiePlugin: store1 }));
    await (
      collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('安装插件'))!.props
        .onClick as () => Promise<void>
    )();
    tree = renderWithHarness(h1, () => MagpiePluginLifecycleCard({ magpiePlugin: store1 }));
    let alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
    expect(alertEl).toBeDefined();
    expect(textOf(alertEl!)).toContain('MODE_BLOCKED');

    // Migrate MODE_BLOCKED
    await (
      collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('迁移旧版配置'))!.props
        .onClick as () => Promise<void>
    )();
    tree = renderWithHarness(h1, () => MagpiePluginLifecycleCard({ magpiePlugin: store1 }));
    alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
    expect(alertEl).toBeDefined();
    expect(textOf(alertEl!)).toContain('MODE_BLOCKED');
    unmountHarness(h1);

    // Uninstall MODE_BLOCKED
    const h2 = createHarness();
    const store2: MagpiePluginStore = {
      ...createDormantMagpiePluginStore('server-hub', () => {}),
      lifecycle: makeLifecycle({ state: 'installed_enabled' }),
      lifecycleBusy: false,
      uninstallPlugin: vi.fn().mockResolvedValue(modeBlockedOutcome),
    };
    tree = renderWithHarness(h2, () => MagpiePluginLifecycleCard({ magpiePlugin: store2 }));
    (
      collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('卸载插件'))!.props
        .onClick as () => void
    )();
    tree = renderWithHarness(h2, () => MagpiePluginLifecycleCard({ magpiePlugin: store2 }));
    await (
      collectElements(tree).find((b) => b.type === 'button' && textOf(b).includes('确认卸载'))!.props
        .onClick as () => Promise<void>
    )();
    tree = renderWithHarness(h2, () => MagpiePluginLifecycleCard({ magpiePlugin: store2 }));
    alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
    expect(alertEl).toBeDefined();
    expect(textOf(alertEl!)).toContain('MODE_BLOCKED');
    unmountHarness(h2);
  });
});

/**
 * Regression suite for web notification category toggle sync in `server-hub` mode
 * (`notifications-category-sync.test.ts`).
 * Covers:
 * 1. `DEFAULT_PRODUCT_SETTINGS` and `normalizeProductSettings` defaulting `notifyReplies`, `notifyErrors`, `notifyApprovals` to `true`
 * 2. `SettingsNotificationsPanel` syncing `notifyApprovals`, `notifyReplies`, `notifyErrors` (both off and on) to `store.updateSettings` in `server-hub` mode
 * 3. `PlatformNotificationsPanel` syncing `notifyApprovals` and `notifyReplies` to `store.updateSettings` in `server-hub` mode
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';

const hookSlots: unknown[] = [];
const effectCleanups = new Map<number, () => void>();
let hookCursor = 0;

function resetHooks(): void {
  for (const cleanup of effectCleanups.values()) cleanup();
  effectCleanups.clear();
  hookSlots.length = 0;
  hookCursor = 0;
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useId: () => ':cat:',
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const cur = hookSlots[idx] as T;
        hookSlots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(cur) : next;
      };
      return [hookSlots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = { current: initial };
      }
      return hookSlots[idx] as { current: T };
    },
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      const idx = hookCursor++;
      const prev = hookSlots[idx] as { deps?: unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        effectCleanups.get(idx)?.();
        effectCleanups.delete(idx);
        hookSlots[idx] = { deps };
        const cleanup = effect();
        if (typeof cleanup === 'function') effectCleanups.set(idx, cleanup);
      }
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const idx = hookCursor++;
      const prev = hookSlots[idx] as { fn: T; deps?: unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        hookSlots[idx] = { fn, deps };
      }
      return (hookSlots[idx] as { fn: T }).fn;
    },
    useContext: <T,>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
  };
});

vi.mock('../src/i18n/messages', async () => {
  const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
  return {
    ...actual,
    useI18n: () => ({
      locale: 'en' as const,
      t: actual.getMessages('en'),
      setLocale: () => {},
    }),
  };
});

vi.mock('../src/lib/platformGateway', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
  return {
    ...actual,
    usePlatformGateway: () => ({ account: null }),
  };
});

vi.mock('../src/lib/platformPush', () => ({
  inspectPlatformWebPush: vi.fn(async () => 'unsubscribed'),
  enablePlatformWebPush: vi.fn(async () => 'subscribed'),
  disablePlatformWebPush: vi.fn(async () => 'unsubscribed'),
  formatPlatformWebPushToast: vi.fn(() => ''),
}));

import { getMessages } from '../src/i18n/messages';
import { PlatformNotificationsPanel } from '../src/components/PlatformNotificationsPanel';
import { SettingsSwitchRow } from '../src/components/Primitives';
import { SettingsNotificationsPanel } from '../src/components/SettingsNotificationsPanel';
import { DEFAULT_PRODUCT_SETTINGS, normalizeProductSettings } from '../src/state/productSseClient';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

const origWindow = globalThis.window;
const origDocument = globalThis.document;
const origNotification = (globalThis as { Notification?: unknown }).Notification;

function stubGrantedBrowserEnv(): void {
  const notifCtor = Object.assign(vi.fn(), {
    permission: 'granted' as NotificationPermission,
    requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
  });
  (globalThis as { Notification?: unknown }).Notification = notifCtor;
  (globalThis as unknown as { window?: unknown }).window = {
    Notification: notifCtor,
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    focus: () => {},
  };
  (globalThis as unknown as { document?: unknown }).document = {
    hidden: false,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

function findSwitchRows(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if ('type' in cur && 'props' in cur) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (el.type === SettingsSwitchRow) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function makeFakeStore(connectionMode: OsmatProductStore['connectionMode'] = 'server-hub') {
  const updateSettings = vi.fn(async () => true);
  const store = {
    connectionMode,
    hostCapabilities: { platform: 'web' },
    settings: { ...DEFAULT_PRODUCT_SETTINGS },
    pushToast: vi.fn(),
    updateSettings,
  } as unknown as OsmatProductStore;
  return { store, updateSettings };
}

beforeEach(() => {
  resetHooks();
  stubGrantedBrowserEnv();
});

afterEach(() => {
  resetHooks();
  (globalThis as unknown as { window?: unknown }).window = origWindow;
  (globalThis as unknown as { document?: unknown }).document = origDocument;
  if (origNotification === undefined) {
    delete (globalThis as { Notification?: unknown }).Notification;
  } else {
    (globalThis as { Notification?: unknown }).Notification = origNotification;
  }
});

describe('Web notification category defaults & server-hub sync', () => {
  it('defaults notifyReplies, notifyErrors, and notifyApprovals to true in DEFAULT_PRODUCT_SETTINGS and normalizeProductSettings', () => {
    expect(DEFAULT_PRODUCT_SETTINGS.notifyReplies).toBe(true);
    expect(DEFAULT_PRODUCT_SETTINGS.notifyErrors).toBe(true);
    expect(DEFAULT_PRODUCT_SETTINGS.notifyApprovals).toBe(true);

    const normalized = normalizeProductSettings({});
    expect(normalized.notifyReplies).toBe(true);
    expect(normalized.notifyErrors).toBe(true);
    expect(normalized.notifyApprovals).toBe(true);

    const disabled = normalizeProductSettings({
      notifyReplies: false,
      notifyErrors: false,
      notifyApprovals: false,
    });
    expect(disabled.notifyReplies).toBe(false);
    expect(disabled.notifyErrors).toBe(false);
    expect(disabled.notifyApprovals).toBe(false);
  });

  it('syncs notifyApprovals, notifyReplies, and notifyErrors toggles (off & on) to store.updateSettings in SettingsNotificationsPanel during server-hub mode', async () => {
    const { store, updateSettings } = makeFakeStore('server-hub');
    let prefs: OsmatUiPreferences = structuredClone(DEFAULT_UI_PREFS);
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };

    hookCursor = 0;
    const tree = SettingsNotificationsPanel({ store, prefs, updateUiPrefs, settingsOpen: true });
    const rows = findSwitchRows(tree);

    const en = getMessages('en');
    const approvalRow = rows.find((r) => r.props.title === en.rowNotifyApprove);
    const replyRow = rows.find((r) => r.props.title === en.rowNotifyReply);
    const errorRow = rows.find((r) => r.props.title === 'Task Error Alerts');
    expect(approvalRow).toBeDefined();
    expect(replyRow).toBeDefined();
    expect(errorRow).toBeDefined();

    await (approvalRow!.props.onChange as (on: boolean) => Promise<void>)(false);
    await (replyRow!.props.onChange as (on: boolean) => Promise<void>)(false);
    await (errorRow!.props.onChange as (on: boolean) => Promise<void>)(false);
    expect(updateSettings).toHaveBeenNthCalledWith(1, { notifyApprovals: false });
    expect(updateSettings).toHaveBeenNthCalledWith(2, { notifyReplies: false });
    expect(updateSettings).toHaveBeenNthCalledWith(3, { notifyErrors: false });

    await (approvalRow!.props.onChange as (on: boolean) => Promise<void>)(true);
    await (replyRow!.props.onChange as (on: boolean) => Promise<void>)(true);
    await (errorRow!.props.onChange as (on: boolean) => Promise<void>)(true);
    expect(updateSettings).toHaveBeenNthCalledWith(4, { notificationsEnabled: true, notifyApprovals: true });
    expect(updateSettings).toHaveBeenNthCalledWith(5, { notificationsEnabled: true, notifyReplies: true });
    expect(updateSettings).toHaveBeenNthCalledWith(6, { notificationsEnabled: true, notifyErrors: true });
  });

  it('syncs notifyApprovals and notifyReplies toggles to store.updateSettings in PlatformNotificationsPanel only in server-hub mode', () => {
    const hub = makeFakeStore('server-hub');
    let prefs: OsmatUiPreferences = structuredClone(DEFAULT_UI_PREFS);
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };

    hookCursor = 0;
    const hubTree = PlatformNotificationsPanel({ store: hub.store, prefs, updateUiPrefs });
    const hubRows = findSwitchRows(hubTree);
    const hubApproval = hubRows.find((r) => r.props.title === 'Notify on Pending Approvals');
    const hubReply = hubRows.find((r) => r.props.title === 'Notify on Task Completion');
    expect(hubApproval).toBeDefined();
    expect(hubReply).toBeDefined();

    (hubApproval!.props.onChange as (next: boolean) => void)(false);
    (hubReply!.props.onChange as (next: boolean) => void)(false);
    (hubReply!.props.onChange as (next: boolean) => void)(true);
    expect(hub.updateSettings).toHaveBeenNthCalledWith(1, { notifyApprovals: false });
    expect(hub.updateSettings).toHaveBeenNthCalledWith(2, { notifyReplies: false });
    expect(hub.updateSettings).toHaveBeenNthCalledWith(3, { notifyReplies: true });

    // Non-server-hub mode must not call store.updateSettings
    resetHooks();
    const gw = makeFakeStore('platform-gateway');
    hookCursor = 0;
    const gwTree = PlatformNotificationsPanel({ store: gw.store, prefs, updateUiPrefs });
    const gwRows = findSwitchRows(gwTree);
    const gwReply = gwRows.find((r) => r.props.title === 'Notify on Task Completion');
    (gwReply!.props.onChange as (next: boolean) => void)(false);
    expect(gw.updateSettings).not.toHaveBeenCalled();
  });
});

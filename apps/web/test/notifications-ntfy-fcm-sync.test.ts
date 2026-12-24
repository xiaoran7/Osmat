/**
 * Regression suite for ntfy validation, Test Alert gating, master badge gating, and server-hub settings sync:
 * - Rejects non-HTTP(S) ntfy server URLs in both `validateNtfyServerUrl` / `handleSaveNtfy` and `dispatchOsmatNotification`
 * - Honors `prefs.notifications.ntfyEnabled: false` in `handleSendTestPush` (zero outbound ntfy requests)
 * - Blocks enabling ntfy switch when topic is empty; matches save toast to actual `ntfyEnabled`
 * - Gates ntfy and FCM status badges on master `enabled !== false`
 * - Syncs `fcmEnabled` and `notificationsEnabled` to `store.updateSettings` in `server-hub` mode
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FormEvent, ReactElement, ReactNode } from 'react';

const hookSlots: unknown[] = [];
let hookCursor = 0;

function resetHooks(): void {
  hookSlots.length = 0;
  hookCursor = 0;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useId: () => ':r1:',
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
    useEffect: () => {},
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useContext: <T,>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
  };
});

import {
  resolveNotificationChannelStatus,
  resolveNtfySaveToast,
  resolveTestAlertFallbackToast,
  validateNtfyServerUrl,
} from '../src/state/notificationValidation';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { SettingsNotificationsPanel } from '../src/components/SettingsNotificationsPanel';
import { SettingsNtfySubPanel } from '../src/components/SettingsNtfySubPanel';
import { SettingsFcmPushPanel } from '../src/components/SettingsFcmPushPanel';
import { SettingsNavRow, SettingsSwitchRow } from '../src/components/Primitives';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if ('type' in cur && 'props' in cur) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function makeFakeStore(overrides: Partial<OsmatProductStore> = {}) {
  const toasts: string[] = [];
  const updateSettings = vi.fn(async () => true);
  const store = {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows' },
    settings: { smartPcActiveMute: true, fcmEnabled: true, notificationsEnabled: true },
    pushToast: (msg: string) => { toasts.push(msg); },
    updateSettings,
    ...overrides,
  } as unknown as OsmatProductStore;
  return { store, toasts, updateSettings };
}

describe('ntfy URL validation, test alert gating, badge gating, and server-hub FCM sync', () => {
  beforeEach(() => {
    resetHooks();
  });

  afterEach(() => {
    resetHooks();
    globalThis.fetch = origFetch;
    (globalThis as unknown as { window?: unknown }).window = origWindow;
    vi.restoreAllMocks();
  });

  it('validates ntfy server URLs and rejects non-HTTP(S) schemes without making fetch calls', async () => {
    expect(validateNtfyServerUrl('')).toEqual({ ok: true, normalizedUrl: 'https://ntfy.sh' });
    expect(validateNtfyServerUrl('http://127.0.0.1:8080/')).toEqual({ ok: true, normalizedUrl: 'http://127.0.0.1:8080' });
    expect(validateNtfyServerUrl('https://ntfy.local/sub///')).toEqual({ ok: true, normalizedUrl: 'https://ntfy.local/sub' });
    expect(validateNtfyServerUrl('javascript:alert(1)')).toEqual({ ok: false, error: 'INVALID_NTFY_URL_SCHEME' });
    expect(validateNtfyServerUrl('ftp://ntfy.local')).toEqual({ ok: false, error: 'INVALID_NTFY_URL_SCHEME' });
    expect(validateNtfyServerUrl('file:///etc/passwd')).toEqual({ ok: false, error: 'INVALID_NTFY_URL_SCHEME' });
    expect(validateNtfyServerUrl('not a url')).toEqual({ ok: false, error: 'INVALID_NTFY_URL' });

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    (globalThis as unknown as { window?: unknown }).window = {};

    const res = await dispatchOsmatNotification(
      'Test',
      'Body',
      {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: false,
        ntfyEnabled: true,
        ntfyServer: 'javascript:alert(1)',
        ntfyTopic: 'demo-topic',
      },
      true,
    );
    expect(res.ntfySent).toBe(false);
    expect(res.ntfyError).toContain('http://');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('gates channel badge status on master enabled and returns host-appropriate fallback copy', () => {
    const muted = resolveNotificationChannelStatus(
      { enabled: false, ntfyEnabled: true, ntfyTopic: 'alerts', fcmEnabled: true },
      { notificationsEnabled: true, fcmEnabled: true },
      true,
    );
    expect(muted.masterEnabled).toBe(false);
    expect(muted.ntfyActive).toBe(false);
    expect(muted.fcmActive).toBe(false);
    expect(muted.ntfyConfigured).toBe(true);
    expect(muted.fcmConfigured).toBe(true);

    expect(resolveNtfySaveToast({ cleanTopic: 'alerts', nextEnabled: false, isEn: true })).toContain('remains off');
    expect(resolveNtfySaveToast({ cleanTopic: 'alerts', nextEnabled: true, isEn: true })).toContain('enabled');
    expect(resolveTestAlertFallbackToast({ inTauriDesktop: true, showMobileOnly: false, isEn: true })).not.toContain('browser');
    expect(resolveTestAlertFallbackToast({ inTauriDesktop: false, showMobileOnly: true, isEn: true })).toContain('Android');
    expect(resolveTestAlertFallbackToast({ inTauriDesktop: false, showMobileOnly: false, isEn: true })).toContain('browser');
  });

  it('honors ntfyEnabled: false in handleSendTestPush, rejects invalid URL in handleSaveNtfy, and blocks empty-topic enable', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    (globalThis as unknown as { window?: unknown }).window = {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => false) },
    };

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: false,
        ntfyEnabled: false,
        ntfyServer: 'http://127.0.0.1:9999',
        ntfyTopic: 'existing-topic',
      },
    };
    const { store, toasts } = makeFakeStore();
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };

    const render = () => {
      hookCursor = 0;
      return SettingsNotificationsPanel({ store, prefs, updateUiPrefs, settingsOpen: true, isMobile: false });
    };

    // Navigate into ntfy sub-view
    let tree = render();
    const ntfyNav = findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!;
    (ntfyNav.props.onClick as () => void)();

    tree = render();
    const subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;

    // 1. Test Alert with ntfyEnabled=false must send ZERO ntfy fetch calls and show desktop-appropriate fallback
    (subPanel.props.onSendTest as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(toasts.at(-1)).toBeTruthy();
    expect(toasts.at(-1)).not.toContain('浏览器');

    // 2. Saving while ntfyEnabled stays false must NOT claim "已保存并开启"
    (subPanel.props.onSave as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: () => {} } as FormEvent<HTMLFormElement>);
    expect(prefs.notifications.ntfyEnabled).toBe(false);
    expect(toasts.at(-1)).toContain('关闭状态');

    // 3. Invalid URL is rejected before saving
    (subPanel.props.onChangeServer as (v: string) => void)('ftp://bad.example');
    tree = render();
    const subAfterBadUrl = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subAfterBadUrl.props.onSave as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: () => {} } as FormEvent<HTMLFormElement>);
    expect(prefs.notifications.ntfyServer).toBe('http://127.0.0.1:9999');
    expect(toasts.at(-1)).toContain('http://');

    // 4. Clearing topic & trying to toggle ntfyEnabled on is blocked
    prefs = { ...prefs, notifications: { ...prefs.notifications, ntfyTopic: '', ntfyEnabled: false } };
    (subAfterBadUrl.props.onChangeTopic as (v: string) => void)('');
    tree = render();
    const subEmpty = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subEmpty.props.onToggleEnabled as (v: boolean) => void)(true);
    expect(prefs.notifications.ntfyEnabled).toBe(false);
    expect(toasts.at(-1)).toContain('Topic');
  });

  it('gates FCM and ntfy badges when master alerts are off and syncs notificationsEnabled & fcmEnabled in server-hub mode', async () => {
    (globalThis as unknown as { window?: unknown }).window = {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => true) },
    };

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: false,
        fcmEnabled: true,
        ntfyEnabled: true,
        ntfyTopic: 'my-alerts',
      },
    };
    const { store, updateSettings } = makeFakeStore({
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'android' } as OsmatProductStore['hostCapabilities'],
    });
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };

    // Main panel with master enabled=false -> both FCM and ntfy badges are muted ("已暂停"), never tone "ok"
    hookCursor = 0;
    const tree = SettingsNotificationsPanel({ store, prefs, updateUiPrefs, settingsOpen: true, isMobile: true });
    const navRows = findElements(tree, (el) => el.type === SettingsNavRow);
    const fcmRow = navRows.find((r) => String(r.props.title).includes('FCM'))!;
    const ntfyRow = navRows.at(-1)!;
    expect(fcmRow.props.badgeTone).toBe('muted');
    expect(fcmRow.props.value).toBe('已暂停');
    expect(ntfyRow.props.badgeTone).toBe('muted');
    expect(ntfyRow.props.value).toBe('已暂停');

    // Toggling master off syncs notificationsEnabled: false to server
    const masterSwitch = findElements(tree, (el) => el.type === SettingsSwitchRow)[0]!;
    await (masterSwitch.props.onChange as (on: boolean) => Promise<void>)(false);
    expect(updateSettings).toHaveBeenCalledWith({ notificationsEnabled: false });

    // Toggling FCM in SettingsFcmPushPanel syncs fcmEnabled: false to server
    resetHooks();
    hookCursor = 0;
    const fcmTree = SettingsFcmPushPanel({ store, prefs, updateUiPrefs, onBack: () => {} });
    const fcmSwitch = findElements(fcmTree, (el) => el.type === SettingsSwitchRow)[0]!;
    (fcmSwitch.props.onChange as (on: boolean) => void)(false);
    expect(prefs.notifications.fcmEnabled).toBe(false);
    expect(updateSettings).toHaveBeenCalledWith({ fcmEnabled: false });
  });
});

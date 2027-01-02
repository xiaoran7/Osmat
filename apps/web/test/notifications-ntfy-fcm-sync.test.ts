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
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useContext: <T,>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
  };
});

import {
  prepareTestPushNotification,
  resolveNotificationChannelStatus,
  resolveNtfySaveToast,
  resolveTestAlertFallbackToast,
  resolveTestPushToast,
  validateNtfyServerUrl,
} from '../src/state/notificationValidation';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { SettingsNotificationsPanel } from '../src/components/SettingsNotificationsPanel';
import { SettingsNtfySubPanel } from '../src/components/SettingsNtfySubPanel';
import { SettingsFcmPushPanel } from '../src/components/SettingsFcmPushPanel';
import { SettingsNavRow, SettingsSwitchRow } from '../src/components/Primitives';
import { consumeTopOverlayBack, hasActiveOverlayBack } from '../src/utils/overlayBackStack';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origDocument = globalThis.document;

function stubWindowAndDocument(extraWindow: Record<string, unknown> = {}): void {
  (globalThis as unknown as { window?: unknown }).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    ...extraWindow,
  };
  (globalThis as unknown as { document?: unknown }).document = {
    hidden: false,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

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
    while (hasActiveOverlayBack()) consumeTopOverlayBack();
    globalThis.fetch = origFetch;
    (globalThis as unknown as { window?: unknown }).window = origWindow;
    (globalThis as unknown as { document?: unknown }).document = origDocument;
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
    stubWindowAndDocument();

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

    const preparedMain = prepareTestPushNotification({
      mode: 'main',
      savedNotif: { ntfyEnabled: false, ntfyServer: 'http://127.0.0.1:9100', ntfyTopic: 'saved', ntfyToken: 'tk_s' },
      drafts: { ntfyServer: 'http://127.0.0.1:9999', ntfyTopic: 'draft', ntfyToken: 'tk_d' },
      isEn: true,
    });
    expect(preparedMain.ok).toBe(true);
    if (preparedMain.ok) {
      expect(preparedMain.nextNotif.ntfyEnabled).toBe(false);
      expect(preparedMain.nextNotif.ntfyServer).toBe('http://127.0.0.1:9100');
    }

    expect(
      resolveTestPushToast({
        mode: 'ntfy',
        res: { localShown: true, ntfySent: false, ntfyError: 'HTTP 502' },
        inTauriDesktop: true,
        showMobileOnly: false,
        isEn: true,
      }),
    ).toBe('ntfy failed: HTTP 502');
  });

  it('honors ntfyEnabled: false in main Test Alert, rejects invalid URL in handleSaveNtfy, and blocks empty-topic enable', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    stubWindowAndDocument({
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => false) },
    });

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

    // 1. Main-panel Test Alert with ntfyEnabled=false must send ZERO ntfy fetch calls and show desktop-appropriate fallback
    let tree = render();
    const mainTestBtn = findElements(tree, (el) => el.type === 'button')[0]!;
    (mainTestBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(toasts.at(-1)).toBeTruthy();
    expect(toasts.at(-1)).not.toContain('浏览器');

    // Navigate into ntfy sub-view
    const ntfyNav = findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!;
    (ntfyNav.props.onClick as () => void)();
    tree = render();
    const subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;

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

  it('validates and dispatches sub-panel ntfy Send Test honestly even when saved ntfyEnabled is false', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    stubWindowAndDocument({
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => true) },
    });

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: false,
        ntfyEnabled: false,
        ntfyServer: 'http://127.0.0.1:9100',
        ntfyTopic: '',
        ntfyToken: '',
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

    let tree = render();
    const ntfyNav = findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!;
    (ntfyNav.props.onClick as () => void)();
    tree = render();
    let subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;

    // 1. Empty topic on sub-panel Send Test -> validation toast, zero fetch calls
    (subPanel.props.onChangeTopic as (v: string) => void)('   ');
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onSendTest as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(toasts.at(-1)).toContain('Topic');

    // 2. Disabled/unsaved sub-panel Send Test with invalid URL (ftp://...) -> URL error toast, zero fetch calls
    (subPanel.props.onChangeTopic as (v: string) => void)('draft-alerts');
    (subPanel.props.onChangeServer as (v: string) => void)('ftp://invalid.local');
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onSendTest as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(toasts.at(-1)).toContain('http://');

    // 3. Disabled/unsaved sub-panel Send Test with valid local stubbed URL -> dispatches with ntfyEnabled: true
    (subPanel.props.onChangeServer as (v: string) => void)('http://127.0.0.1:9456/');
    (subPanel.props.onChangeToken as (v: string) => void)('tk_draft_test');
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onSendTest as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [targetUrl, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(targetUrl).toBe('http://127.0.0.1:9456');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tk_draft_test');
    expect(JSON.parse(String(init.body)).topic).toBe('draft-alerts');
    expect(toasts.at(-1)).toContain('ntfy 远程推送已送达');

    // 4. Failed stubbed ntfy push reports ntfy failure explicitly even when local alert succeeds
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 503 });
    (subPanel.props.onSendTest as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(toasts.at(-1)).toContain('HTTP 503');
    expect(toasts.at(-1)).not.toBe('已发送测试提醒');
  });

  it('resets dirty ntfy drafts on Back and Escape/overlay-back so main Test Alert never leaks saved Bearer tokens', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    stubWindowAndDocument({
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => true) },
    });

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: false,
        ntfyEnabled: true,
        ntfyServer: 'http://127.0.0.1:9100',
        ntfyTopic: 'saved-topic',
        ntfyToken: 'tk_saved_secret',
      },
    };
    const { store } = makeFakeStore();
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };

    const render = () => {
      hookCursor = 0;
      return SettingsNotificationsPanel({ store, prefs, updateUiPrefs, settingsOpen: true, isMobile: false });
    };

    // Case A: Click Back after typing an abandoned untrusted server draft
    let tree = render();
    (findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!.props.onClick as () => void)();
    tree = render();
    let subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onChangeServer as (v: string) => void)('http://127.0.0.1:9999');
    (subPanel.props.onChangeTopic as (v: string) => void)('abandoned-topic');
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onBack as () => void)();

    // Main-panel Test Alert must hit ONLY the saved host with the saved token
    tree = render();
    const mainTestBtn = findElements(tree, (el) => el.type === 'button')[0]!;
    (mainTestBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [urlAfterBack, initAfterBack] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(urlAfterBack).toBe('http://127.0.0.1:9100');
    expect((initAfterBack.headers as Record<string, string>).Authorization).toBe('Bearer tk_saved_secret');
    expect(JSON.parse(String(initAfterBack.body)).topic).toBe('saved-topic');

    // Re-entering ntfy sub-panel confirms drafts were restored from saved prefs
    (findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!.props.onClick as () => void)();
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.ntfyServerDraft).toBe('http://127.0.0.1:9100');
    expect(subPanel.props.ntfyTopicDraft).toBe('saved-topic');

    // Case B: Escape / hardware back via registerOverlayBackHandler also resets dirty drafts
    (subPanel.props.onChangeServer as (v: string) => void)('http://127.0.0.1:9888');
    (subPanel.props.onChangeToken as (v: string) => void)('tk_other');
    tree = render();
    expect(consumeTopOverlayBack()).toBe(true);

    tree = render();
    const mainTestBtnAfterEsc = findElements(tree, (el) => el.type === 'button')[0]!;
    (mainTestBtnAfterEsc.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [urlAfterEsc, initAfterEsc] = fetchSpy.mock.calls[1] as unknown as [string, RequestInit];
    expect(urlAfterEsc).toBe('http://127.0.0.1:9100');
    expect((initAfterEsc.headers as Record<string, string>).Authorization).toBe('Bearer tk_saved_secret');

    // Re-entering ntfy sub-panel confirms Escape restored saved drafts
    (findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!.props.onClick as () => void)();
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.ntfyServerDraft).toBe('http://127.0.0.1:9100');
    expect(subPanel.props.ntfyTokenDraft).toBe('tk_saved_secret');
  });

  it('renders SettingsNtfySubPanel form with noValidate so handleSaveNtfy controls validation feedback', () => {
    const tree = SettingsNtfySubPanel({
      baseId: 'ntfy-test',
      ntfyEnabled: false,
      ntfyServerDraft: 'ftp://bad.example',
      ntfyTopicDraft: 'demo-topic',
      ntfyTokenDraft: '',
      busy: false,
      onBack: () => {},
      onToggleEnabled: () => {},
      onChangeServer: () => {},
      onChangeTopic: () => {},
      onChangeToken: () => {},
      onSave: () => {},
      onSendTest: () => {},
    });
    const forms = findElements(tree, (el) => el.type === 'form');
    expect(forms).toHaveLength(1);
    expect(forms[0]!.props.noValidate).toBe(true);
  });

  it('gates FCM and ntfy badges when master alerts are off and syncs notificationsEnabled & fcmEnabled in server-hub mode', async () => {
    stubWindowAndDocument({
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => true) },
    });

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

  it('recovers master & sub-toggles under unsupported (HTTP LAN) and blocked browser states and resumes stubbed ntfy dispatch', async () => {
    const origNotification = (globalThis as unknown as { Notification?: unknown }).Notification;
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      for (const mode of ['unsupported', 'blocked'] as const) {
        resetHooks();
        const notifCtorSpy = vi.fn();
        if (mode === 'unsupported') {
          delete (globalThis as unknown as { Notification?: unknown }).Notification;
          stubWindowAndDocument();
        } else {
          const fakeNotif = Object.assign(notifCtorSpy, {
            permission: 'denied',
            requestPermission: vi.fn(async () => 'denied'),
          });
          (globalThis as unknown as { Notification?: unknown }).Notification = fakeNotif;
          stubWindowAndDocument({ Notification: fakeNotif });
        }

        let prefs: OsmatUiPreferences = {
          ...DEFAULT_UI_PREFS,
          notifications: {
            ...DEFAULT_UI_PREFS.notifications,
            enabled: true,
            notifyApprovals: false,
            fcmEnabled: false,
            ntfyEnabled: true,
            ntfyServer: 'http://127.0.0.1:9123',
            ntfyTopic: 'lan-alerts',
          },
        };
        const { store, toasts, updateSettings } = makeFakeStore({
          connectionMode: 'server-hub',
          hostCapabilities: { platform: 'windows' } as OsmatProductStore['hostCapabilities'],
        });
        const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
          prefs = fn(prefs);
        };
        const render = () => {
          hookCursor = 0;
          return SettingsNotificationsPanel({ store, prefs, updateUiPrefs, settingsOpen: true, isMobile: false });
        };

        // Initially enabled -> master switch reflects masterEnabled=true
        let tree = render();
        let switches = findElements(tree, (el) => el.type === SettingsSwitchRow);
        expect(switches[0]!.props.checked).toBe(true);

        // Turn master OFF -> prefs.enabled=false, server synced, switch reflects false
        await (switches[0]!.props.onChange as (on: boolean) => Promise<void>)(false);
        expect(prefs.notifications.enabled).toBe(false);
        expect(updateSettings).toHaveBeenLastCalledWith({ notificationsEnabled: false });
        tree = render();
        switches = findElements(tree, (el) => el.type === SettingsSwitchRow);
        expect(switches[0]!.props.checked).toBe(false);

        // Turn master back ON -> recovers enabled=true, syncs notificationsEnabled=true, shows accurate toast
        await (switches[0]!.props.onChange as (on: boolean) => Promise<void>)(true);
        expect(prefs.notifications.enabled).toBe(true);
        expect(updateSettings).toHaveBeenLastCalledWith({ notificationsEnabled: true });
        expect(toasts.at(-1)).toContain('远程推送已开启');
        tree = render();
        switches = findElements(tree, (el) => el.type === SettingsSwitchRow);
        expect(switches[0]!.props.checked).toBe(true);

        // Sub-toggle also recovers enabled=true & sets field=true
        prefs = { ...prefs, notifications: { ...prefs.notifications, enabled: false, notifyApprovals: false } };
        tree = render();
        switches = findElements(tree, (el) => el.type === SettingsSwitchRow);
        await (switches[1]!.props.onChange as (on: boolean) => Promise<void>)(true);
        expect(prefs.notifications.enabled).toBe(true);
        expect(prefs.notifications.notifyApprovals).toBe(true);
        expect(updateSettings).toHaveBeenLastCalledWith({ notificationsEnabled: true, notifyApprovals: true });

        // Local-stub ntfy dispatch resumes when enabled=true while browser Notification stays gated
        fetchSpy.mockClear();
        const res = await dispatchOsmatNotification('Reply', 'Done', prefs.notifications, false);
        expect(res.localShown).toBe(false);
        expect(res.ntfySent).toBe(true);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(notifCtorSpy).not.toHaveBeenCalled();
      }
    } finally {
      (globalThis as unknown as { Notification?: unknown }).Notification = origNotification;
    }
  });

  it('rejects empty or whitespace ntfy topic draft on toggle even when a saved topic exists without committing edits or snapping back', () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    stubWindowAndDocument();

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        fcmEnabled: false,
        ntfyEnabled: false,
        ntfyServer: 'http://127.0.0.1:9100',
        ntfyTopic: 'saved-topic',
        ntfyToken: 'tk_saved',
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

    // Open ntfy sub-panel
    let tree = render();
    (findElements(tree, (el) => el.type === SettingsNavRow).at(-1)!.props.onClick as () => void)();
    tree = render();
    let subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.ntfyTopicDraft).toBe('saved-topic');

    // 1. Clear topic to empty string and edit server/token drafts, then toggle on -> blocked
    (subPanel.props.onChangeTopic as (v: string) => void)('');
    (subPanel.props.onChangeServer as (v: string) => void)('http://127.0.0.1:9200');
    (subPanel.props.onChangeToken as (v: string) => void)('tk_unsaved');
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onToggleEnabled as (v: boolean) => void)(true);

    expect(prefs.notifications.ntfyEnabled).toBe(false);
    expect(prefs.notifications.ntfyTopic).toBe('saved-topic');
    expect(prefs.notifications.ntfyServer).toBe('http://127.0.0.1:9100');
    expect(prefs.notifications.ntfyToken).toBe('tk_saved');
    expect(toasts.at(-1)).toContain('Topic');

    // Re-rendering must preserve the emptied topic draft and unsaved server/token edits instead of snapping back
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.ntfyTopicDraft).toBe('');
    expect(subPanel.props.ntfyServerDraft).toBe('http://127.0.0.1:9200');
    expect(subPanel.props.ntfyTokenDraft).toBe('tk_unsaved');

    // 2. Whitespace-only topic draft is also blocked without mutating prefs or snapping back
    const toastCountBeforeWhitespace = toasts.length;
    (subPanel.props.onChangeTopic as (v: string) => void)('   ');
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onToggleEnabled as (v: boolean) => void)(true);

    expect(prefs.notifications.ntfyEnabled).toBe(false);
    expect(prefs.notifications.ntfyTopic).toBe('saved-topic');
    expect(prefs.notifications.ntfyServer).toBe('http://127.0.0.1:9100');
    expect(prefs.notifications.ntfyToken).toBe('tk_saved');
    expect(toasts.length).toBe(toastCountBeforeWhitespace + 1);
    expect(toasts.at(-1)).toContain('Topic');

    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.ntfyTopicDraft).toBe('   ');
    expect(subPanel.props.ntfyServerDraft).toBe('http://127.0.0.1:9200');
    expect(subPanel.props.ntfyTokenDraft).toBe('tk_unsaved');

    // 3. Valid topic draft enables ntfy and commits trimmed drafts; toggling off disables ntfy
    (subPanel.props.onChangeTopic as (v: string) => void)('  next-topic  ');
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onToggleEnabled as (v: boolean) => void)(true);

    expect(prefs.notifications.ntfyEnabled).toBe(true);
    expect(prefs.notifications.ntfyTopic).toBe('next-topic');
    expect(prefs.notifications.ntfyServer).toBe('http://127.0.0.1:9200');
    expect(prefs.notifications.ntfyToken).toBe('tk_unsaved');

    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    (subPanel.props.onToggleEnabled as (v: boolean) => void)(false);
    expect(prefs.notifications.ntfyEnabled).toBe(false);

    // 4. Re-enabling without editing a saved topic still succeeds
    tree = render();
    subPanel = findElements(tree, (el) => el.type === SettingsNtfySubPanel)[0]!;
    expect(subPanel.props.ntfyTopicDraft).toBe('next-topic');
    (subPanel.props.onToggleEnabled as (v: boolean) => void)(true);
    expect(prefs.notifications.ntfyEnabled).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

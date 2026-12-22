import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAndroidDeepLinkSessionKey } from '../src/state/androidPushSync';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { resolveLocalNotificationPrefs } from '../src/state/useAppNotifications';
import { reportDesktopActivitySignal } from '../src/state/useDesktopActivityReporter';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import * as productConfigActions from '../src/state/productConfigActions';

describe('androidPushSync deep-link parser', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses AgentHub runner + hub session deep-link keys', () => {
    expect(parseAndroidDeepLinkSessionKey('ah:pc-win-1::hub-99')).toEqual({
      kind: 'agenthub',
      runnerId: 'pc-win-1',
      hubSessionId: 'hub-99',
    });
  });

  it('parses AgentHub hub-session-only keys without runner id', () => {
    expect(parseAndroidDeepLinkSessionKey('ah::hub-42')).toEqual({
      kind: 'agenthub',
      runnerId: '',
      hubSessionId: 'hub-42',
    });
  });

  it('parses Osmat native local session ids', () => {
    expect(parseAndroidDeepLinkSessionKey('sess_abc_123')).toEqual({
      kind: 'local',
      sessionId: 'sess_abc_123',
    });
  });

  it('rejects blank and malformed AgentHub keys', () => {
    expect(parseAndroidDeepLinkSessionKey('')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('   ')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey(null)).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('ah:missing-separator')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('ah:pc-1::   ')).toBeNull();
  });

  it('forwards sessionId, approvalId, and type metadata to FCM and suppresses duplicate web FCM on server-hub (S2)', async () => {
    const fcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      pruned: 0,
      message: 'ok',
    });
    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('window', {});

    // 1. Direct dispatch forwards sessionId, approvalId, and type metadata to sendFcmPushNotification
    await dispatchOsmatNotification(
      '等待确认：exec_shell',
      '需要确认高风险命令',
      { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: true, ntfyEnabled: false },
      false,
      undefined,
      false,
      { type: 'approval', sessionId: 'sess_42', approvalId: 'appr_99' },
    );
    expect(fcmSpy).toHaveBeenCalledWith(expect.objectContaining({
      title: '等待确认：exec_shell',
      body: '需要确认高风险命令',
      type: 'approval',
      sessionId: 'sess_42',
      approvalId: 'appr_99',
      suppressWhenPcActive: true,
    }));

    // 2. On server-hub, local reply/approval notifications suppress duplicate web FCM while preserving ntfy
    fcmSpy.mockClear();
    const serverOwnedPrefs = resolveLocalNotificationPrefs('server-hub', {
      ...DEFAULT_UI_PREFS.notifications,
      fcmEnabled: true,
      ntfyEnabled: true,
      ntfyServer: 'https://ntfy.example.test',
      ntfyTopic: 'osmat-s2',
    });
    expect(serverOwnedPrefs.fcmEnabled).toBe(false);
    expect(serverOwnedPrefs.ntfyEnabled).toBe(true);

    const out = await dispatchOsmatNotification(
      'Osmat · 本地会话',
      '智能体已完成本轮任务回复。',
      serverOwnedPrefs,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: 'sess_42' },
    );
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(out.ntfySent).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports desktop UI activity for non-Android clients and skips Android clients', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('document', { hidden: false, hasFocus: () => true });
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36' });
    vi.stubGlobal('window', {
      location: { origin: 'http://127.0.0.1:4390', href: 'http://127.0.0.1:4390/', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/' },
      localStorage: { getItem: () => null },
    });

    const sentDesktop = await reportDesktopActivitySignal({
      active: true,
      clientId: 'linux-1',
      focused: true,
      visible: true,
    });
    expect(sentDesktop).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body).toMatchObject({ active: true, clientId: 'linux-1', platform: 'desktop-web', focused: true, visible: true });

    // Android client must never emit desktop activity signals
    fetchSpy.mockClear();
    vi.stubGlobal('window', {
      OsmatAndroidBridge: { requestNotificationPermission: () => true },
      location: { origin: 'http://127.0.0.1:4391', href: 'http://127.0.0.1:4391/' },
    });
    const sentAndroid = await reportDesktopActivitySignal({
      active: true,
      clientId: 'android-1',
      focused: true,
      visible: true,
    });
    expect(sentAndroid).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

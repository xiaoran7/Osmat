import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';

const LOCAL_ONLY_PREFS = {
  ...DEFAULT_UI_PREFS.notifications,
  enabled: true,
  fcmEnabled: false,
  ntfyEnabled: false,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Android WebView session-scoped notification delegation', () => {
  it('delegates foreground session-scoped approval and reply alerts to native postAlertNotification', async () => {
    const activeSessionId = 'sess_foreground_A';
    const backgroundSessionId = 'sess_background_B';
    const postedBanners: Array<{ title: string; body: string; sessionId?: string }> = [];
    let soundOnlyCount = 0;

    const postAlertNotification = vi.fn((title: string, body: string, sessionId?: string) => {
      const cleanSessionId = sessionId?.trim() || undefined;
      // Mirror OsmatNotificationHelper.postAlertNotification per-session foreground gating.
      if (cleanSessionId && cleanSessionId === activeSessionId) {
        soundOnlyCount += 1;
        return true;
      }
      postedBanners.push({ title, body, sessionId: cleanSessionId });
      return true;
    });
    const playAlertSound = vi.fn(() => {
      soundOnlyCount += 1;
      return true;
    });

    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => true,
        postAlertNotification,
        playAlertSound,
      },
    });

    const approvalRes = await dispatchOsmatNotification(
      '等待确认：exec_shell',
      '后台会话 B 需要确认命令',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'approval', sessionId: `  ${backgroundSessionId}  `, approvalId: 'appr_bg_1' },
    );
    const replyRes = await dispatchOsmatNotification(
      'Osmat · 会话 B',
      '智能体已完成本轮任务回复。',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: backgroundSessionId },
    );
    const activeRes = await dispatchOsmatNotification(
      'Osmat · 会话 A',
      '当前前台会话完成回复。',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: activeSessionId },
    );

    expect(approvalRes.localShown).toBe(true);
    expect(replyRes.localShown).toBe(true);
    expect(activeRes.localShown).toBe(true);
    expect(playAlertSound).not.toHaveBeenCalled();
    expect(postAlertNotification).toHaveBeenCalledTimes(3);
    expect(postAlertNotification).toHaveBeenNthCalledWith(
      1,
      '等待确认：exec_shell',
      '后台会话 B 需要确认命令',
      backgroundSessionId,
    );
    expect(postAlertNotification).toHaveBeenNthCalledWith(
      2,
      'Osmat · 会话 B',
      '智能体已完成本轮任务回复。',
      backgroundSessionId,
    );
    expect(postAlertNotification).toHaveBeenNthCalledWith(
      3,
      'Osmat · 会话 A',
      '当前前台会话完成回复。',
      activeSessionId,
    );
    expect(postedBanners).toEqual([
      { title: '等待确认：exec_shell', body: '后台会话 B 需要确认命令', sessionId: backgroundSessionId },
      { title: 'Osmat · 会话 B', body: '智能体已完成本轮任务回复。', sessionId: backgroundSessionId },
    ]);
    expect(soundOnlyCount).toBe(1);
  });

  it('keeps whole-app foreground sound-only gating when meta.sessionId is absent or blank', async () => {
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => true,
        postAlertNotification,
        playAlertSound,
      },
    });

    const missingMetaRes = await dispatchOsmatNotification('Dovet · Tanner', '新消息', LOCAL_ONLY_PREFS);
    const blankSessionRes = await dispatchOsmatNotification(
      'Osmat',
      '无会话提醒',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'alert', sessionId: '   ' },
    );

    expect(missingMetaRes.localShown).toBe(false);
    expect(blankSessionRes.localShown).toBe(false);
    expect(postAlertNotification).not.toHaveBeenCalled();
    expect(playAlertSound).toHaveBeenCalledTimes(2);
  });

  it('skips both postAlertNotification and playAlertSound when nativeAlreadyHandlesAlert is true', async () => {
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => true,
        postAlertNotification,
        playAlertSound,
      },
    });

    const res = await dispatchOsmatNotification(
      '需要确认 · exec_shell',
      '原生 FCM/保活已接管',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      true,
      { type: 'approval', sessionId: 'ah:pc-1::hub-2', approvalId: 'appr_native_1' },
    );

    expect(res.localShown).toBe(false);
    expect(postAlertNotification).not.toHaveBeenCalled();
    expect(playAlertSound).not.toHaveBeenCalled();
  });

  it('falls back safely when legacy 2-argument Android bridge rejects 3-argument postAlertNotification', async () => {
    const calls: unknown[][] = [];
    const postAlertNotification = vi.fn((...args: unknown[]) => {
      calls.push(args);
      if (args.length === 3) throw new Error('wrong number of arguments');
      return true;
    });
    const playAlertSound = vi.fn(() => true);
    let inForeground = true;

    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => inForeground,
        postAlertNotification,
        playAlertSound,
      },
    });

    // Foreground + non-forced: fall back to playAlertSound instead of posting a sessionless banner.
    const fgRes = await dispatchOsmatNotification(
      'Osmat · 会话 B',
      '旧版 APK 前台回退',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: 'sess_legacy_fg' },
    );
    expect(fgRes.localShown).toBe(false);
    expect(playAlertSound).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([['Osmat · 会话 B', '旧版 APK 前台回退', 'sess_legacy_fg']]);

    // Foreground + forceEvenIfFocused: fall back to 2-argument postAlertNotification.
    const forcedRes = await dispatchOsmatNotification(
      'Osmat · 测试提醒',
      '强制测试通知',
      LOCAL_ONLY_PREFS,
      true,
      undefined,
      false,
      { type: 'test', sessionId: 'sess_legacy_force' },
    );
    expect(forcedRes.localShown).toBe(true);
    expect(playAlertSound).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      ['Osmat · 会话 B', '旧版 APK 前台回退', 'sess_legacy_fg'],
      ['Osmat · 测试提醒', '强制测试通知', 'sess_legacy_force'],
      ['Osmat · 测试提醒', '强制测试通知'],
    ]);

    // Background: fall back to 2-argument postAlertNotification.
    inForeground = false;
    const bgRes = await dispatchOsmatNotification(
      'Osmat · 会话 B',
      '旧版 APK 后台回退',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: 'sess_legacy_bg' },
    );
    expect(bgRes.localShown).toBe(true);
    expect(playAlertSound).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      ['Osmat · 会话 B', '旧版 APK 前台回退', 'sess_legacy_fg'],
      ['Osmat · 测试提醒', '强制测试通知', 'sess_legacy_force'],
      ['Osmat · 测试提醒', '强制测试通知'],
      ['Osmat · 会话 B', '旧版 APK 后台回退', 'sess_legacy_bg'],
      ['Osmat · 会话 B', '旧版 APK 后台回退'],
    ]);
  });

  it('preserves whole-app focus gating for Tauri desktop and Web Browser Notification even with meta.sessionId', async () => {
    const desktopInvoke = vi.fn(async () => true);
    const browserNotif = vi.fn();
    Object.assign(browserNotif, { permission: 'granted' });
    vi.stubGlobal('document', { hidden: false, hasFocus: () => true });
    vi.stubGlobal('Notification', browserNotif);

    vi.stubGlobal('window', {
      Notification: browserNotif,
      __TAURI_INTERNALS__: { invoke: desktopInvoke },
    });
    const tauriRes = await dispatchOsmatNotification(
      'Osmat · 会话 B',
      '桌面端保持整窗焦点门控',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: 'sess_bg_desktop' },
    );
    expect(tauriRes.localShown).toBe(false);
    expect(desktopInvoke).not.toHaveBeenCalled();

    vi.stubGlobal('window', { Notification: browserNotif });
    const webRes = await dispatchOsmatNotification(
      'Osmat · 会话 B',
      '浏览器保持整页焦点门控',
      LOCAL_ONLY_PREFS,
      false,
      undefined,
      false,
      { type: 'reply', sessionId: 'sess_bg_web' },
    );
    expect(webRes.localShown).toBe(false);
    expect(browserNotif).not.toHaveBeenCalled();
  });
});

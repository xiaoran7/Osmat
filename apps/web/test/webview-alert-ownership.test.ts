import { describe, expect, it, vi } from 'vitest';
import { makeBaseParams, renderNotificationsHook } from './webview-alert-harness';
import { getServerHubFcmReadyKey, syncAndroidFcmToHub } from '../src/state/androidPushSync';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import * as productConfigActions from '../src/state/productConfigActions';
import { resolveWebViewAlertOwnership } from '../src/state/useAppNotifications';

describe('resolveWebViewAlertOwnership', () => {
  it('suppresses local alerts in server-hub mode on Android only when serverHubFcmReady is verified true', () => {
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
        serverHubFcmReady: true,
      }),
    ).toEqual({ localAlreadyHandled: true, agentHubRemoteAlreadyHandled: false });

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
        serverHubFcmReady: false,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });

  it('preserves android-standalone native alert ownership regardless of fcmEnabled', () => {
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: true,
      }),
    ).toEqual({ localAlreadyHandled: true, agentHubRemoteAlreadyHandled: false });

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasNativeTaskAlerts: false,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });

  it('suppresses AgentHub remote alerts on Android whenever agentHubFcmEnabled is true across all modes', () => {
    for (const connectionMode of ['server-hub', 'android-standalone', 'browser-local', 'platform-gateway'] as const) {
      expect(
        resolveWebViewAlertOwnership({
          connectionMode,
          notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
          hasAndroidBridge: true,
          hasNativeTaskAlerts: false,
        }).agentHubRemoteAlreadyHandled,
      ).toBe(true);
    }

    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        hasAndroidBridge: false,
        hasNativeTaskAlerts: false,
      }),
    ).toEqual({ localAlreadyHandled: false, agentHubRemoteAlreadyHandled: false });
  });

  it('gates hasSyncRemoteWork suppression on per-session native coverage when agentHubFcmEnabled is false', () => {
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasSyncRemoteWork: true,
      }).agentHubRemoteAlreadyHandled,
    ).toBe(false);
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        hasAndroidBridge: true,
        hasSyncRemoteWork: true,
        nativeRemoteSessionCovered: true,
      }).agentHubRemoteAlreadyHandled,
    ).toBe(true);
    expect(
      resolveWebViewAlertOwnership({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
        hasAndroidBridge: true,
        hasSyncRemoteWork: true,
        nativeRemoteSessionCovered: false,
      }).agentHubRemoteAlreadyHandled,
    ).toBe(true);
  });
});

describe('useAppNotifications WebView alert gating', () => {
  function stubAndroidBridge(
    withSetTaskAlerts = true,
    fcmStatus: { configured: boolean; available?: boolean; hasToken: boolean; token: string } = {
      configured: false,
      available: false,
      hasToken: false,
      token: '',
    },
  ) {
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    const setTaskAlerts = vi.fn();
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
        playAlertSound,
        getFcmStatusJson: () =>
          JSON.stringify({
            configured: fcmStatus.configured,
            available: fcmStatus.available ?? fcmStatus.configured,
            hasToken: fcmStatus.hasToken,
            token: fcmStatus.token,
            deviceName: 'Pixel-Test',
          }),
        ...(withSetTaskAlerts ? { setTaskAlerts } : {}),
      },
    });
    return { postAlertNotification, playAlertSound, setTaskAlerts };
  }

  const configuredHubStatus = {
    configured: true,
    serviceAccountSource: 'file' as const,
    deviceCount: 1,
    devices: [],
    channelId: 'osmat_alerts_v3',
  };

  it('makes zero postAlertNotification calls in server-hub mode when FCM is configured, enabled, and confirmed registered (0 duplicates)', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    const { postAlertNotification } = stubAndroidBridge(true, {
      configured: true,
      hasToken: true,
      token: 'fcm-tok-active',
    });
    vi.spyOn(productConfigActions, 'registerFcmDeviceToken').mockResolvedValueOnce({
      ok: true,
      status: configuredHubStatus,
    });
    const sendFcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification');
    expect(await syncAndroidFcmToHub(false)).toBe(true);

    // Start a run, then finish it + raise local approval + remote approval + remote question
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        streamingRun: { runId: 'run_1', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_1', approvalId: 'ap_loc_1', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'npm test', title: 'Run test' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-1', approvalId: 'ap_rem_1', toolName: 'bash', description: 'Run build' },
        ],
        allPendingQuestions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-1', questionId: 'q_rem_1', header: 'Deploy', prompt: 'Proceed?' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
    expect(sendFcmSpy).not.toHaveBeenCalled();
  });

  it('falls back to local Android bridge alerts in server-hub mode when Android APK lacks Firebase config/token', () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    const { postAlertNotification } = stubAndroidBridge(true, {
      configured: false,
      hasToken: false,
      token: '',
    });
    const sendFcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification');

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_unconf_apk', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_apk', approvalId: 'ap_apk', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'git status', title: 'Check git' },
        ],
      }),
    );

    expect(postAlertNotification).toHaveBeenCalledTimes(2);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('exec_shell'), 'git status', 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Server Hub Chat'), expect.any(String), 'sess_1');
    expect(sendFcmSpy).not.toHaveBeenCalled();
  });

  it('falls back to local Android bridge alerts in server-hub mode when self-hosted hub reports status.configured=false', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    const { postAlertNotification } = stubAndroidBridge(true, {
      configured: true,
      hasToken: true,
      token: 'fcm-tok-hub-unconf',
    });
    vi.spyOn(productConfigActions, 'registerFcmDeviceToken').mockResolvedValueOnce({
      ok: true,
      status: { ...configuredHubStatus, configured: false, serviceAccountSource: 'none' },
    });
    const sendFcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification');
    expect(await syncAndroidFcmToHub(false)).toBe(true);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_unconf_hub', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_hub', approvalId: 'ap_hub', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'npm run build', title: 'Build' },
        ],
      }),
    );

    expect(postAlertNotification).toHaveBeenCalledTimes(2);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('exec_shell'), 'npm run build', 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Server Hub Chat'), expect.any(String), 'sess_1');
    expect(sendFcmSpy).not.toHaveBeenCalled();
  });

  it('falls back to local Android bridge alerts when desktop disables store.settings.fcmEnabled even if local fcmEnabled=true', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    const { postAlertNotification } = stubAndroidBridge(true, {
      configured: true,
      hasToken: true,
      token: 'fcm-tok-disabled',
    });
    vi.spyOn(productConfigActions, 'registerFcmDeviceToken').mockResolvedValueOnce({
      ok: true,
      status: configuredHubStatus,
    });
    const sendFcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification');
    expect(await syncAndroidFcmToHub(false)).toBe(true);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: false },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_desktop_off', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: false },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_off', approvalId: 'ap_off', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'echo ok', title: 'Echo' },
        ],
      }),
    );

    expect(postAlertNotification).toHaveBeenCalledTimes(2);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('exec_shell'), 'echo ok', 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Server Hub Chat'), expect.any(String), 'sess_1');
    expect(sendFcmSpy).not.toHaveBeenCalled();
  });

  it('posts local Android bridge alerts in server-hub mode when fcmEnabled=false and agentHubFcmEnabled=false', () => {
    const { postAlertNotification } = stubAndroidBridge();

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_2', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_2', approvalId: 'ap_loc_2', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'ls', title: 'List files' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-2', approvalId: 'ap_rem_2', toolName: 'bash', description: 'Run test' },
        ],
        allPendingQuestions: [
          { runnerId: 'pc-1', hubSessionId: 'hub-2', questionId: 'q_rem_2', header: 'Confirm', prompt: 'Continue?' },
        ],
      }),
    );

    expect(postAlertNotification).toHaveBeenCalledTimes(4);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('exec_shell'), 'ls', 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Server Hub Chat'), expect.any(String), 'sess_1');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('bash'), 'Run test', 'ah:pc-1::hub-2');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Confirm'), 'Continue?', 'ah:pc-1::hub-2');
  });

  it('preserves android-standalone native local suppression even when fcmEnabled=false', () => {
    const { postAlertNotification } = stubAndroidBridge(true);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
        streamingRun: { runId: 'run_3', sessionId: 'sess_1' },
      }),
    );

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'android-standalone',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: true },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_loc_3', approvalId: 'ap_loc_3', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'pwd', title: 'Pwd' },
        ],
        allPendingApprovals: [
          { runnerId: 'pc-1', hubSessionId: 'hub-3', approvalId: 'ap_rem_3', toolName: 'bash', description: 'Build' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('re-registers and suppresses duplicate local alerts after same-origin disconnect/reconnect and fences stale completions', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    const { postAlertNotification } = stubAndroidBridge(true, {
      configured: true,
      hasToken: true,
      token: 'fcm-tok-reconnect',
    });

    let resolveStaleFetch!: (res: Response) => void;
    const staleFetchPromise = new Promise<Response>((r) => {
      resolveStaleFetch = r;
    });
    const makeOkResponse = () =>
      new Response(JSON.stringify({ ok: true, status: configuredHubStatus }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    let registerCalls = 0;
    const fetchSpy = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/notifications/fcm/register') && init?.method === 'POST') {
        registerCalls += 1;
        if (registerCalls === 2) return staleFetchPromise;
        return Promise.resolve(makeOkResponse());
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    // Initial registration succeeds
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Start a forced registration on the old connection, then disconnect before it settles
    const staleSync = syncAndroidFcmToHub(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    resetActiveConnectionInfo();

    // Reconnect to the same hubOrigin; stale completion from old connection arrives late and must be ignored
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    resolveStaleFetch(makeOkResponse());
    expect(await staleSync).toBe(true);
    expect(getServerHubFcmReadyKey()).toBe('');

    // Normal sync after reconnect must re-register rather than hitting stale dedup cache
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(getServerHubFcmReadyKey()).toBe('http://hub.local:4390|fcm-tok-reconnect');

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_reconnect', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_reconnect', approvalId: 'ap_reconnect', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'uptime', title: 'Uptime' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('re-registers and suppresses duplicate local alerts when Android FCM token is temporarily lost and recovers', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    let bridgeStatus = { configured: true, available: true, hasToken: true, token: 'fcm-tok-transient', deviceName: 'Pixel-Test' };
    const postAlertNotification = vi.fn(() => true);
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
        playAlertSound: vi.fn(() => true),
        setTaskAlerts: vi.fn(),
        refreshFcmToken: vi.fn(() => true),
        getFcmStatusJson: () => JSON.stringify(bridgeStatus),
      },
    });

    const regSpy = vi
      .spyOn(productConfigActions, 'registerFcmDeviceToken')
      .mockResolvedValueOnce({ ok: true, status: configuredHubStatus })
      .mockResolvedValueOnce({ ok: true, status: configuredHubStatus });

    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(regSpy).toHaveBeenCalledTimes(1);

    // Token temporarily disappears
    bridgeStatus = { ...bridgeStatus, hasToken: false, token: '' };
    expect(await syncAndroidFcmToHub(false)).toBe(false);

    // Same token recovers; normal sync must re-register and restore readiness
    bridgeStatus = { ...bridgeStatus, hasToken: true, token: 'fcm-tok-transient' };
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(regSpy).toHaveBeenCalledTimes(2);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_tok_recover', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_tok_recover', approvalId: 'ap_tok_recover', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'ls', title: 'List' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('falls back to local alerts after removing current device, avoids auto re-register, and restores dedup on manual re-sync', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    const { postAlertNotification } = stubAndroidBridge(true, {
      configured: true,
      hasToken: true,
      token: 'fcm-tok-self-device',
    });
    const selfDevice = {
      id: 'dev_self_1',
      deviceName: 'Pixel-Test',
      platform: 'android',
      tokenPreview: 'fcm-tok...vice',
      updatedAt: '2026-12-26T00:00:00Z',
    };
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/notifications/fcm/register') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            device: selfDevice,
            status: { ...configuredHubStatus, deviceCount: 1, devices: [selfDevice] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/notifications/fcm/devices/dev_self_1') && init?.method === 'DELETE') {
        return new Response(
          JSON.stringify({
            ok: true,
            removed: true,
            status: { ...configuredHubStatus, deviceCount: 0, devices: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Remove this device via real removeFcmDeviceToken
    const removed = await productConfigActions.removeFcmDeviceToken('dev_self_1');
    expect(removed.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Automatic sync must NOT silently re-register the user-removed device
    expect(await syncAndroidFcmToHub(false)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Next approval + reply completion must fall back to local Android bridge alerts
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_after_remove', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_removed', approvalId: 'ap_removed', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'whoami', title: 'Whoami' },
        ],
      }),
    );
    expect(postAlertNotification).toHaveBeenCalledTimes(2);

    // Manual re-sync via registerFcmDeviceToken restores readiness and suppresses duplicate local alerts again
    postAlertNotification.mockClear();
    const resynced = await productConfigActions.registerFcmDeviceToken({
      token: 'fcm-tok-self-device',
      deviceName: 'Pixel-Test',
      platform: 'android',
    });
    expect(resynced.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_after_resync', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_resynced', approvalId: 'ap_resynced', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'date', title: 'Date' },
        ],
      }),
    );
    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('keeps local alert suppression intact when removing a different device from the hub', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://hub.local:4390', androidOrigin: null });
    const { postAlertNotification } = stubAndroidBridge(true, {
      configured: true,
      hasToken: true,
      token: 'fcm-tok-keep-self',
    });
    const selfDevice = {
      id: 'dev_self_2',
      deviceName: 'Pixel-Test',
      platform: 'android',
      tokenPreview: 'fcm-tok...self',
      updatedAt: '2026-12-26T00:00:00Z',
    };
    const otherDevice = {
      id: 'dev_other_9',
      deviceName: 'Tablet-Other',
      platform: 'android',
      tokenPreview: 'fcm-tok...othr',
      updatedAt: '2026-12-26T00:00:00Z',
    };
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/notifications/fcm/register') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            device: selfDevice,
            status: { ...configuredHubStatus, deviceCount: 2, devices: [selfDevice, otherDevice] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/notifications/fcm/devices/dev_other_9') && init?.method === 'DELETE') {
        return new Response(
          JSON.stringify({
            ok: true,
            removed: true,
            status: { ...configuredHubStatus, deviceCount: 1, devices: [selfDevice] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    expect(await syncAndroidFcmToHub(false)).toBe(true);
    const removedOther = await productConfigActions.removeFcmDeviceToken('dev_other_9');
    expect(removedOther.ok).toBe(true);

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: { runId: 'run_other_removed', sessionId: 'sess_1' },
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        settings: { fcmEnabled: true },
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        streamingRun: null,
        pendingApprovals: [
          { id: 'ap_other_removed', approvalId: 'ap_other_removed', sessionId: 'sess_1', toolName: 'exec_shell', detail: 'pwd', title: 'Pwd' },
        ],
      }),
    );

    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('delivers unselected remote failure/completion alerts when syncRemoteWork exists and agentHubFcmEnabled=false, while suppressing selected and FCM-enabled sessions', () => {
    const syncPayloads: Array<Record<string, unknown>> = [];
    const postAlertNotification = vi.fn(() => true);
    let overlayEnabled = false;
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        isAppInForeground: () => false,
        postAlertNotification,
        playAlertSound: vi.fn(() => true),
        setTaskAlerts: vi.fn(),
        syncRemoteWork: (payload: string) => syncPayloads.push(JSON.parse(payload)),
        isWorkOverlayEnabled: () => overlayEnabled,
      },
    });
    const makeRemote = (hubSessionId: string, title: string, executionState: string) => ({
      runnerId: 'pc-1', hubSessionId, title, agent: 'codex', workspacePath: '.',
      online: true, controlConnected: true, executionState, currentTurnId: `turn-${hubSessionId}`, hostGeneration: 'gen-1',
    });
    const runners = [{ id: 'pc-1', deviceName: 'Workstation', online: true }];

    // 1) workOverlayEnabled=false, agentHubFcmEnabled=false: selected fails (suppressed), unselected fails & completes (delivered)
    const sel1 = makeRemote('hub-sel', 'Selected Task', 'running');
    const unselFail = makeRemote('hub-unsel-fail', 'Unselected Fail', 'running');
    const unselDone = makeRemote('hub-unsel-done', 'Unselected Done', 'running');
    renderNotificationsHook(makeBaseParams({
      connectionMode: 'android-standalone',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false, notifyReplies: true, notifyErrors: true },
      agentHubSessions: [sel1, unselFail, unselDone],
      agentHubActiveSession: sel1,
      agentHubRunners: runners,
    }));
    renderNotificationsHook(makeBaseParams({
      connectionMode: 'android-standalone',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false, notifyReplies: true, notifyErrors: true },
      agentHubSessions: [
        { ...sel1, executionState: 'failed' },
        { ...unselFail, executionState: 'failed' },
        { ...unselDone, executionState: 'completed' },
      ],
      agentHubActiveSession: { ...sel1, executionState: 'failed' },
      agentHubRunners: runners,
    }));
    expect(postAlertNotification).toHaveBeenCalledTimes(2);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Unselected Fail'), expect.any(String), 'ah:pc-1::hub-unsel-fail');
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Unselected Done'), expect.any(String), 'ah:pc-1::hub-unsel-done');
    expect(syncPayloads.some((p) => p.hubSessionId === 'hub-sel' && p.notifyOnFinish === true)).toBe(true);

    // 2) workOverlayEnabled=true (notifyOnFinish=false for unselected) still delivers unselected failure
    postAlertNotification.mockClear();
    overlayEnabled = true;
    const unselOverlay = makeRemote('hub-unsel-ov', 'Overlay Unselected', 'running');
    renderNotificationsHook(makeBaseParams({
      connectionMode: 'android-standalone',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false, notifyErrors: true },
      agentHubSessions: [sel1, unselOverlay],
      agentHubActiveSession: sel1,
      agentHubRunners: runners,
    }));
    renderNotificationsHook(makeBaseParams({
      connectionMode: 'android-standalone',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: false, notifyErrors: true },
      agentHubSessions: [sel1, { ...unselOverlay, executionState: 'failed' }],
      agentHubActiveSession: sel1,
      agentHubRunners: runners,
    }));
    expect(postAlertNotification).toHaveBeenCalledTimes(1);
    expect(postAlertNotification).toHaveBeenCalledWith(expect.stringContaining('Overlay Unselected'), expect.any(String), 'ah:pc-1::hub-unsel-ov');

    // 3) agentHubFcmEnabled=true suppresses unselected remote alerts (0 duplicates)
    postAlertNotification.mockClear();
    const unselFcm = makeRemote('hub-unsel-fcm', 'FCM Unselected', 'running');
    renderNotificationsHook(makeBaseParams({
      connectionMode: 'android-standalone',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: true, notifyErrors: true },
      agentHubSessions: [sel1, unselFcm],
      agentHubActiveSession: sel1,
      agentHubRunners: runners,
    }));
    renderNotificationsHook(makeBaseParams({
      connectionMode: 'android-standalone',
      notifications: { fcmEnabled: false, agentHubFcmEnabled: true, notifyErrors: true },
      agentHubSessions: [sel1, { ...unselFcm, executionState: 'failed' }],
      agentHubActiveSession: sel1,
      agentHubRunners: runners,
    }));
    expect(postAlertNotification).not.toHaveBeenCalled();
  });

  it('syncs notifyErrors via optional setTaskErrorAlerts on mount and transitions while staying safe on older APKs', () => {
    const setTaskAlerts = vi.fn();
    const setTaskErrorAlerts = vi.fn();
    vi.stubGlobal('window', {
      OsmatAndroidBridge: { isAppInForeground: () => false, postAlertNotification: vi.fn(() => true), setTaskAlerts, setTaskErrorAlerts },
    });
    renderNotificationsHook(makeBaseParams({ connectionMode: 'android-standalone', notifications: { notifyReplies: true, notifyErrors: true } }));
    expect(setTaskAlerts).toHaveBeenLastCalledWith(true, true, true);
    expect(setTaskErrorAlerts).toHaveBeenLastCalledWith(true);

    renderNotificationsHook(makeBaseParams({ connectionMode: 'android-standalone', notifications: { notifyReplies: false, notifyErrors: true } }));
    expect(setTaskAlerts).toHaveBeenLastCalledWith(true, false, true);
    expect(setTaskErrorAlerts).toHaveBeenLastCalledWith(true);

    renderNotificationsHook(makeBaseParams({ connectionMode: 'android-standalone', notifications: { notifyReplies: true, notifyErrors: false } }));
    expect(setTaskAlerts).toHaveBeenLastCalledWith(true, true, true);
    expect(setTaskErrorAlerts).toHaveBeenLastCalledWith(false);

    setTaskErrorAlerts.mockClear();
    renderNotificationsHook(makeBaseParams({ connectionMode: 'android-standalone', notifications: { notifyReplies: true, notifyErrors: true } }));
    expect(setTaskErrorAlerts).toHaveBeenCalledTimes(1);
    expect(setTaskErrorAlerts).toHaveBeenLastCalledWith(true);

    const legacySetTaskAlerts = vi.fn();
    vi.stubGlobal('window', { OsmatAndroidBridge: { isAppInForeground: () => false, setTaskAlerts: legacySetTaskAlerts } });
    expect(() => renderNotificationsHook(makeBaseParams({ connectionMode: 'android-standalone', notifications: { notifyErrors: false } }))).not.toThrow();
    expect(legacySetTaskAlerts).toHaveBeenCalledWith(true, true, true);
  });
});

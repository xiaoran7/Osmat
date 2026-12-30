/**
 * Osmat — Web Remote Question & Cancel-Question FCM Relay Regression Suite (`remote-question-fcm.test.ts`).
 * Covers:
 * 1. `dispatchOsmatNotification` forwards `type: 'question'`, `questionId`, and `turnId` to `sendFcmPushNotification`.
 * 2. `useAppNotifications` dispatches pending AgentHub remote questions with `type: 'question'` + `questionId` + `turnId`,
 *    and emits silent `cancel_question` when a server-hub-relayed question clears from `allPendingQuestions`.
 * 3. `cancel_question` is NOT emitted when direct `agentHubFcmEnabled` is active, `fcmEnabled` is false,
 *    connectionMode is not `server-hub`, or an Android WebView bridge is present.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import * as productConfigActions from '../src/state/productConfigActions';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { makeBaseParams, renderNotificationsHook } from './webview-alert-harness';

describe('web remote question & cancel_question FCM relay', () => {
  it('forwards type="question", questionId, and turnId in dispatchOsmatNotification and suppresses local alerts on cancel_question', async () => {
    const fcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      pruned: 0,
      message: 'ok',
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('window', {});

    await dispatchOsmatNotification(
      '等待回答 · 部署确认',
      '是否继续发布？',
      { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: true, ntfyEnabled: false, smartPcActiveMute: true },
      false,
      undefined,
      false,
      {
        type: 'question',
        sessionId: ' ah:pc-win-1::hub-7 ',
        questionId: ' q-deploy-7 ',
        turnId: ' turn-7 ',
      },
    );

    expect(fcmSpy).toHaveBeenCalledWith({
      title: '等待回答 · 部署确认',
      body: '是否继续发布？',
      type: 'question',
      sessionId: 'ah:pc-win-1::hub-7',
      questionId: 'q-deploy-7',
      turnId: 'turn-7',
      suppressWhenPcActive: true,
    });

    fcmSpy.mockClear();
    const cancelRes = await dispatchOsmatNotification(
      '',
      '',
      { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: true, ntfyEnabled: false, smartPcActiveMute: true },
      false,
      undefined,
      false,
      {
        type: 'cancel_question',
        sessionId: 'ah:pc-win-1::hub-7',
        questionId: 'q-deploy-7',
        turnId: 'turn-7',
      },
    );
    expect(cancelRes.localShown).toBe(false);
    expect(fcmSpy).toHaveBeenCalledWith({
      title: '',
      body: '',
      type: 'cancel_question',
      sessionId: 'ah:pc-win-1::hub-7',
      questionId: 'q-deploy-7',
      turnId: 'turn-7',
      suppressWhenPcActive: false,
    });
  });

  it('dispatches remote questions as type="question" with questionId/turnId and emits cancel_question when cleared on server-hub', async () => {
    const fcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      pruned: 0,
      message: 'ok',
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('window', {});

    const question = {
      runnerId: 'pc-win-1',
      hubSessionId: 'hub-42',
      questionId: 'q-remote-42',
      turnId: 'turn-42',
      hostGeneration: 'gen-1',
      header: 'Deploy',
      prompt: 'Proceed with release?',
      sessionTitle: 'Release Session',
    };

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false, smartPcActiveMute: true },
        allPendingQuestions: [question],
      }),
    );

    await Promise.resolve();
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(fcmSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'question',
        sessionId: 'ah:pc-win-1::hub-42',
        questionId: 'q-remote-42',
        turnId: 'turn-42',
        suppressWhenPcActive: true,
      }),
    );

    // Clearing the pending question emits silent cancel_question bypassing pc_active mute
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false, smartPcActiveMute: true },
        allPendingQuestions: [],
      }),
    );

    await Promise.resolve();
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(fcmSpy).toHaveBeenCalledWith({
      type: 'cancel_question',
      sessionId: 'ah:pc-win-1::hub-42',
      questionId: 'q-remote-42',
      turnId: 'turn-42',
      suppressWhenPcActive: false,
    });

    // Re-rendering with empty list does not emit duplicate cancel_question
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false, smartPcActiveMute: true },
        allPendingQuestions: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();
  });

  it('skips server-hub cancel_question when direct agentHubFcmEnabled is true, fcmEnabled is false, non-server-hub, or Android bridge is present', async () => {
    const fcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      pruned: 0,
      message: 'ok',
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('window', {});

    const question = {
      runnerId: 'pc-win-2',
      hubSessionId: 'hub-99',
      questionId: 'q-skip-99',
      turnId: 'turn-99',
      header: 'Confirm',
      prompt: 'Continue?',
    };

    // Case 1: agentHubFcmEnabled=true -> direct AgentHub FCM owns it
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        allPendingQuestions: [question],
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        allPendingQuestions: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 2: browser-local mode -> not server-hub
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'browser-local',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingQuestions: [question],
      }),
    );
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'browser-local',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingQuestions: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 3: Android WebView bridge present -> native side handles alerts, no server-hub relay
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        postAlertNotification: vi.fn(() => true),
        setTaskAlerts: vi.fn(),
        isAppInForeground: () => false,
      },
    });
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingQuestions: [question],
      }),
    );
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingQuestions: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();
  });
});

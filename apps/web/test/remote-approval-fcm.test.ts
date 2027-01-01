/**
 * Osmat — Web Remote Approval & Cancel-Approval FCM Relay Regression Suite (`remote-approval-fcm.test.ts`).
 * Covers:
 * 1. `dispatchOsmatNotification` forwards `type: 'approval'`, `approvalId`, and `turnId` to `sendFcmPushNotification`
 *    and suppresses local alerts on `cancel_approval`.
 * 2. `useAppNotifications` dispatches pending AgentHub remote approvals with `type: 'approval'` + `approvalId` + `turnId`,
 *    and emits silent `cancel_approval` when a server-hub-relayed approval clears from `allPendingApprovals`.
 * 3. `cancel_approval` is NOT emitted on duplicate empty renders, when `fcmEnabled` is turned off after relay,
 *    when `agentHubFcmEnabled` is true, when `fcmEnabled` is false, when `connectionMode` is not `server-hub`,
 *    when an Android WebView bridge is present, when `approvalId` is blank, or when `decision.status === 'pending'`.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import * as productConfigActions from '../src/state/productConfigActions';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { makeBaseParams, renderNotificationsHook, resetHookState } from './webview-alert-harness';

describe('web remote approval & cancel_approval FCM relay', () => {
  it('forwards type="approval", approvalId, and turnId in dispatchOsmatNotification and suppresses local alerts on cancel_approval', async () => {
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
      '需要确认 · exec_shell',
      'npm run deploy',
      { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: true, ntfyEnabled: false, smartPcActiveMute: true },
      false,
      undefined,
      false,
      {
        type: 'approval',
        sessionId: ' ah:pc-win-1::hub-7 ',
        approvalId: ' ap-deploy-7 ',
        turnId: ' turn-7 ',
      },
    );

    expect(fcmSpy).toHaveBeenCalledWith({
      title: '需要确认 · exec_shell',
      body: 'npm run deploy',
      type: 'approval',
      sessionId: 'ah:pc-win-1::hub-7',
      approvalId: 'ap-deploy-7',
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
        type: 'cancel_approval',
        sessionId: 'ah:pc-win-1::hub-7',
        approvalId: 'ap-deploy-7',
        turnId: 'turn-7',
      },
    );
    expect(cancelRes.localShown).toBe(false);
    expect(fcmSpy).toHaveBeenCalledWith({
      title: '',
      body: '',
      type: 'cancel_approval',
      sessionId: 'ah:pc-win-1::hub-7',
      approvalId: 'ap-deploy-7',
      turnId: 'turn-7',
      suppressWhenPcActive: false,
    });
  });

  it('dispatches remote approvals with turnId and emits silent cancel_approval when cleared on server-hub', async () => {
    const fcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      pruned: 0,
      message: 'ok',
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('window', {});

    const approval = {
      runnerId: 'pc-win-1',
      hubSessionId: 'hub-42',
      approvalId: 'ap-remote-42',
      turnId: 'turn-42',
      hostGeneration: 'gen-1',
      toolName: 'exec_shell',
      description: 'Run deployment script',
      sessionTitle: 'Release Session',
    };

    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false, smartPcActiveMute: true },
        allPendingApprovals: [approval],
      }),
    );

    await Promise.resolve();
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(fcmSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'approval',
        sessionId: 'ah:pc-win-1::hub-42',
        approvalId: 'ap-remote-42',
        turnId: 'turn-42',
        suppressWhenPcActive: true,
      }),
    );

    // Clearing the pending approval emits silent cancel_approval bypassing pc_active mute
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false, smartPcActiveMute: true },
        allPendingApprovals: [],
      }),
    );

    await Promise.resolve();
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(fcmSpy).toHaveBeenCalledWith({
      type: 'cancel_approval',
      sessionId: 'ah:pc-win-1::hub-42',
      approvalId: 'ap-remote-42',
      turnId: 'turn-42',
      suppressWhenPcActive: false,
    });

    // Re-rendering with empty list does not emit duplicate cancel_approval
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false, smartPcActiveMute: true },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();
  });

  it('skips server-hub cancel_approval when gated off, blank approvalId, pending decision, or fcmEnabled turned off after relay', async () => {
    const fcmSpy = vi.spyOn(productConfigActions, 'sendFcmPushNotification').mockResolvedValue({
      ok: true,
      sent: 1,
      failed: 0,
      pruned: 0,
      message: 'ok',
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('window', {});

    const approval = {
      runnerId: 'pc-win-2',
      hubSessionId: 'hub-99',
      approvalId: 'ap-skip-99',
      turnId: 'turn-99',
      toolName: 'exec_shell',
      description: 'Run command',
    };

    // Case 1: agentHubFcmEnabled=true -> direct AgentHub FCM owns it
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        allPendingApprovals: [approval],
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: true },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 2: fcmEnabled=false from the start
    resetHookState();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        allPendingApprovals: [approval],
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 3: fcmEnabled turned off after relay -> clears tracking without emitting cancel_approval
    resetHookState();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [approval],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: false, agentHubFcmEnabled: false },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 4: browser-local mode -> not server-hub
    resetHookState();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'browser-local',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [approval],
      }),
    );
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'browser-local',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 5: blank approvalId -> never records or emits cancel_approval
    resetHookState();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [{ ...approval, approvalId: '   ' }],
      }),
    );
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 6: decision.status === 'pending' -> initial dispatch skipped, no cancel_approval on clear
    resetHookState();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [{ ...approval, decision: { status: 'pending' } }],
      }),
    );
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();

    // Case 7: Android WebView bridge present -> native side handles alerts, no server-hub relay
    resetHookState();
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
        allPendingApprovals: [approval],
      }),
    );
    fcmSpy.mockClear();
    renderNotificationsHook(
      makeBaseParams({
        connectionMode: 'server-hub',
        notifications: { fcmEnabled: true, agentHubFcmEnabled: false },
        allPendingApprovals: [],
      }),
    );
    await Promise.resolve();
    expect(fcmSpy).not.toHaveBeenCalled();
  });
});

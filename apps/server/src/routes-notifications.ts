/**
 * Osmat FCM Notification HTTP Routes (`routes-notifications.ts`):
 * - `GET    /v1/notifications/fcm/status`
 * - `POST   /v1/notifications/fcm/register`
 * - `DELETE /v1/notifications/fcm/devices/:id`
 * - `POST   /v1/notifications/fcm/test`
 * - `POST   /v1/notifications/fcm/send`
 *
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OSMAT_FCM_CHANNEL_ID, type FcmPushService } from './fcm-push.js';
import { readJsonBody, sendJson } from './routes-v2.js';

export async function handleNotificationsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  fcmPush: FcmPushService | undefined,
): Promise<boolean> {
  if (!pathname.startsWith('/v1/notifications/fcm/')) return false;

  if (method === 'GET' && pathname === '/v1/notifications/fcm/status') {
    if (!fcmPush) {
      sendJson(res, 200, { ok: true, configured: false, serviceAccountSource: 'none', deviceCount: 0, devices: [], channelId: OSMAT_FCM_CHANNEL_ID });
      return true;
    }
    sendJson(res, 200, fcmPush.getPublicStatus());
    return true;
  }

  if (method === 'POST' && pathname === '/v1/notifications/fcm/register') {
    if (!fcmPush) {
      sendJson(res, 503, { ok: false, error: 'fcm_unavailable', message: 'FCM push service is not initialized.' });
      return true;
    }
    const body = await readJsonBody(req);
    const token = typeof body.token === 'string' ? body.token : '';
    const reg = fcmPush.registerDevice({
      token,
      deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
      platform: typeof body.platform === 'string' ? body.platform : undefined,
      appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
    });
    if (!reg.ok) {
      sendJson(res, 400, { ok: false, error: reg.error ?? 'invalid_fcm_token', message: '无效的 Firebase 设备推送令牌。' });
      return true;
    }
    sendJson(res, 200, { ok: true, device: reg.device, status: fcmPush.getPublicStatus() });
    return true;
  }

  const fcmDevDeleteMatch = method === 'DELETE' ? /^\/v1\/notifications\/fcm\/devices\/([^/]+)$/.exec(pathname) : null;
  if (fcmDevDeleteMatch) {
    if (!fcmPush) {
      sendJson(res, 503, { ok: false, error: 'fcm_unavailable', message: 'FCM push service is not initialized.' });
      return true;
    }
    const deviceId = decodeURIComponent(fcmDevDeleteMatch[1]!);
    const removed = fcmPush.removeDevice(deviceId);
    sendJson(res, removed ? 200 : 404, { ok: removed, removed, status: fcmPush.getPublicStatus() });
    return true;
  }

  if (method === 'POST' && (pathname === '/v1/notifications/fcm/test' || pathname === '/v1/notifications/fcm/send')) {
    if (!fcmPush) {
      sendJson(res, 503, { ok: false, error: 'fcm_unavailable', message: 'FCM push service is not initialized.' });
      return true;
    }
    const body = await readJsonBody(req);
    const isTest = pathname.endsWith('/test');
    const title = typeof body.title === 'string' && body.title.trim()
      ? body.title.trim()
      : (isTest ? 'Osmat 推送测试' : 'Osmat');
    const msgBody = typeof body.body === 'string' && body.body.trim()
      ? body.body.trim()
      : (isTest ? 'Firebase Cloud Messaging 推送通道已就绪（非驻留微信式提醒）。' : '');
    const type =
      body.type === 'reply' ||
      body.type === 'approval' ||
      body.type === 'cancel_approval' ||
      body.type === 'question' ||
      body.type === 'cancel_question' ||
      body.type === 'error' ||
      body.type === 'test' ||
      body.type === 'alert'
        ? body.type
        : (isTest ? 'test' : 'alert');
    const outcome = await fcmPush.sendNotification({
      title,
      body: msgBody,
      type,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      runId: typeof body.runId === 'string' ? body.runId : undefined,
      turnId: typeof body.turnId === 'string' ? body.turnId : undefined,
      approvalId: typeof body.approvalId === 'string' ? body.approvalId : undefined,
      questionId: typeof body.questionId === 'string' ? body.questionId : undefined,
      deviceId: typeof body.deviceId === 'string' ? body.deviceId : undefined,
      suppressWhenPcActive: !isTest && body.suppressWhenPcActive === true,
    });
    sendJson(res, outcome.ok ? 200 : 400, outcome);
    return true;
  }

  return false;
}

/**
 * Osmat v2.6.0 — Firebase Cloud Messaging (FCM HTTP v1) Push Regression Suite (`fcm-push.test.ts`).
 * Covers:
 * 1. Real RS256 JWT assertion signing & cryptographic verification (ephemeral RSA keypair, zero static secrets)
 * 2. OAuth2 access token exchange & in-memory caching across sends
 * 3. FCM HTTP v1 `osmat_alerts_v3` data-only high-priority Android payload + UNREGISTERED token pruning
 * 4. HTTP routes (`/v1/notifications/fcm/{status,register,test,send,devices/:id}`) with zero secret leakage
 * Author: Tanner
 */
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHardwareApprovalRequest } from '@osmat/mobile-bridge';
import {
  OSMAT_FCM_CHANNEL_ID,
  buildSignedGoogleJwtAssertion,
  createOsmatServer,
  type OsmatServerHandle,
} from '../src/index.js';
import { createDetachedRunEventSink } from '../src/product-run-stream.js';

describe('Osmat v2.6.0 Firebase Cloud Messaging (FCM HTTP v1) push engine & routes', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function writeMockServiceAccount(secDir: string, projectId: string, keyId: string): string {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const saPath = join(secDir, 'fcm-service-account.json');
    writeFileSync(
      saPath,
      JSON.stringify({
        type: 'service_account',
        project_id: projectId,
        private_key_id: keyId,
        private_key: privateKey,
        client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );
    return saPath;
  }

  it('signs verifiable RS256 OAuth2 JWT assertions for firebase.messaging scope', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const jwt = buildSignedGoogleJwtAssertion(
      {
        clientEmail: 'fcm-test@demo-proj.iam.gserviceaccount.com',
        privateKey,
        tokenUri: 'https://oauth2.googleapis.com/token',
      },
      1_700_000_000,
    );
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const sigBuf = Buffer.from(parts[2]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    expect(verifier.verify(publicKey, sigBuf)).toBe(true);

    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(payload.iss).toBe('fcm-test@demo-proj.iam.gserviceaccount.com');
    expect(payload.scope).toBe('https://www.googleapis.com/auth/firebase.messaging');
    expect(payload.aud).toBe('https://oauth2.googleapis.com/token');
    expect(payload.exp).toBe(1_700_003_600);
  });

  it('registers devices, sends data-only FCM HTTP v1 targeting osmat_alerts_v3, caches OAuth token, prunes UNREGISTERED, and never leaks secrets', async () => {
    const dataDir = makeTemp('osmat-fcm-data-');
    const wsDir = makeTemp('osmat-fcm-ws-');
    const secDir = makeTemp('osmat-fcm-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-demo-proj', 'key-id-999');

    let oauthCalls = 0;
    const sentPayloads: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1;
        return new Response(JSON.stringify({ access_token: 'ya29.mock-access-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://fcm.googleapis.com/v1/projects/osmat-demo-proj/messages:send') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { message?: { token?: string } };
        sentPayloads.push(body as Record<string, unknown>);
        if (body.message?.token === 'stale-token-that-was-uninstalled-123456') {
          return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ name: 'projects/osmat-demo-proj/messages/msg-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      fcmServiceAccountPath: saPath,
      fetchImpl: mockFetch,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1. Public status must report configured project without exposing private key
    const st1 = (await (await fetch(`${url}/v1/notifications/fcm/status`)).json()) as {
      ok: boolean;
      configured: boolean;
      projectId: string;
      deviceCount: number;
      channelId: string;
    };
    expect(st1.ok).toBe(true);
    expect(st1.configured).toBe(true);
    expect(st1.projectId).toBe('osmat-demo-proj');
    expect(st1.channelId).toBe(OSMAT_FCM_CHANNEL_ID);
    expect(JSON.stringify(st1)).not.toContain('BEGIN PRIVATE KEY');
    expect(JSON.stringify(st1)).not.toContain('key-id-999');

    // 2. Reject invalid short token
    const badReg = await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'short' }),
    });
    expect(badReg.status).toBe(400);

    // 3. Register active & stale device tokens
    const validToken = 'valid-android-fcm-device-token-abcdef1234567890';
    const staleToken = 'stale-token-that-was-uninstalled-123456';
    const reg1 = (await (
      await fetch(`${url}/v1/notifications/fcm/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: validToken, deviceName: 'Pixel 9', platform: 'android', appVersion: '2.6.0' }),
      })
    ).json()) as { ok: boolean; device: { id: string; tokenPreview: string } };
    expect(reg1.ok).toBe(true);
    expect(reg1.device.tokenPreview).toContain('…');
    expect(JSON.stringify(reg1)).not.toContain(validToken);

    await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: staleToken, deviceName: 'Old Phone', platform: 'android' }),
    });

    // 4. Send test push -> delivers to valid device and prunes UNREGISTERED stale token
    const testRes = (await (
      await fetch(`${url}/v1/notifications/fcm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Osmat 审批', body: '需要确认操作', sessionId: 'sess_42' }),
      })
    ).json()) as { ok: boolean; sent: number; failed: number; pruned: number };
    expect(testRes.ok).toBe(true);
    expect(testRes.sent).toBe(1);
    expect(testRes.failed).toBe(1);
    expect(testRes.pruned).toBe(1);
    expect(oauthCalls).toBe(1);

    const validMsg = (sentPayloads[0] as {
      message: {
        notification?: unknown;
        android: { priority: string; ttl: string; notification?: unknown };
        data: Record<string, string>;
      };
    }).message;
    expect(validMsg.android.priority).toBe('HIGH');
    expect(validMsg.android.ttl).toBe('3600s');
    expect(validMsg.notification).toBeUndefined();
    expect(validMsg.android.notification).toBeUndefined();
    expect(validMsg.data.channelId).toBe('osmat_alerts_v3');
    expect(validMsg.data.title).toBe('Osmat 审批');
    expect(validMsg.data.body).toBe('需要确认操作');
    expect(validMsg.data.sessionId).toBe('sess_42');

    // 5. Second push reuses cached OAuth token (oauthCalls stays 1) and hits only remaining 1 device
    const send2 = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Osmat 回复完成', body: '任务已完成' }),
      })
    ).json()) as { ok: boolean; sent: number; failed: number };
    expect(send2.ok).toBe(true);
    expect(send2.sent).toBe(1);
    expect(send2.failed).toBe(0);
    expect(oauthCalls).toBe(1);

    // 6. Delete remaining device cleanly
    const delRes = await fetch(`${url}/v1/notifications/fcm/devices/${encodeURIComponent(reg1.device.id)}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    const stAfter = (await (await fetch(`${url}/v1/notifications/fcm/status`)).json()) as { deviceCount: number };
    expect(stAfter.deviceCount).toBe(0);
  });

  it('retries OAuth once on transient socket error, blocks redirects, surfaces err.cause, and evicts cached token on FCM 401', async () => {
    const dataDir = makeTemp('osmat-fcm-r2-data-');
    const wsDir = makeTemp('osmat-fcm-r2-ws-');
    const secDir = makeTemp('osmat-fcm-r2-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-demo-proj', 'key-id-r2');

    let oauthCalls = 0;
    let fcmCalls = 0;
    let mode: 'transient-oauth-then-401' | 'fcm-redirect' | 'fcm-net-error' = 'transient-oauth-then-401';
    const mockFetch: typeof fetch = async (input) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1;
        if (oauthCalls === 1) {
          throw Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
          });
        }
        return new Response(JSON.stringify({ access_token: `ya29.tok-${oauthCalls}`, expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      fcmCalls += 1;
      if (mode === 'transient-oauth-then-401') {
        if (fcmCalls === 1) return new Response('Unauthorized', { status: 401 });
        return new Response(JSON.stringify({ name: 'projects/osmat-demo-proj/messages/m2' }), { status: 200 });
      }
      if (mode === 'fcm-redirect') {
        return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
      }
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
      });
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      fcmServiceAccountPath: saPath,
      fetchImpl: mockFetch,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-r2-1234567890' }),
    });

    // 1. OAuth recovers from transient UND_ERR_SOCKET; FCM 401 evicts token, refreshes once, and retries
    const send1 = (await (
      await fetch(`${url}/v1/notifications/fcm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'T1', body: 'B1' }),
      })
    ).json()) as { ok: boolean; sent: number; failed: number };
    expect(send1.ok).toBe(true);
    expect(send1.sent).toBe(1);
    expect(send1.failed).toBe(0);
    expect(oauthCalls).toBe(3);

    // 2. Next push reuses the refreshed OAuth token without another exchange
    const send2 = (await (
      await fetch(`${url}/v1/notifications/fcm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'T2', body: 'B2' }),
      })
    ).json()) as { ok: boolean; sent: number };
    expect(send2.ok).toBe(true);
    expect(send2.sent).toBe(1);
    expect(oauthCalls).toBe(3);

    // 3. 3xx redirect blocked without retrying FCM send
    mode = 'fcm-redirect';
    const sendRedir = (await (
      await fetch(`${url}/v1/notifications/fcm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'T3', body: 'B3' }),
      })
    ).json()) as { ok: boolean; error?: string };
    expect(sendRedir.ok).toBe(false);
    expect(sendRedir.error).toContain('redirect blocked');

    // 4. Network error surfaces ECONNREFUSED instead of opaque "fetch failed"
    mode = 'fcm-net-error';
    const sendNetErr = (await (
      await fetch(`${url}/v1/notifications/fcm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'T4', body: 'B4' }),
      })
    ).json()) as { ok: boolean; error?: string; message: string };
    expect(sendNetErr.ok).toBe(false);
    expect(sendNetErr.error).toContain('ECONNREFUSED');
    expect(sendNetErr.message).not.toContain('fetch failed');
  });

  it('delivers distinct rapid replies within 15s (S1), deduplicates identical retries, and honors smartPcActiveMute with non-Windows desktop UI activity (S3)', async () => {
    const dataDir = makeTemp('osmat-fcm-s13-data-');
    const wsDir = makeTemp('osmat-fcm-s13-ws-');
    const secDir = makeTemp('osmat-fcm-s13-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-s13-proj', 'key-id-s13');

    const sentPayloads: Array<{ message: { data: Record<string, string> } }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.s13-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-s13-proj/messages:send') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { message: { data: Record<string, string> } });
        return new Response(JSON.stringify({ name: `projects/osmat-s13-proj/messages/m-${sentPayloads.length}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      fcmServiceAccountPath: saPath,
      winDriverBin: join(secDir, 'no-win-driver-for-test.exe'),
      fetchImpl: mockFetch,
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-s13-1234567890' }),
    });

    // S1: Two distinct follow-up replies in the same session within 15s both deliver
    const r1 = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Osmat · 项目讨论',
          body: '第一轮回复已完成',
          type: 'reply',
          sessionId: 'sess_rapid',
          runId: 'run_1',
        }),
      })
    ).json()) as { ok: boolean; sent: number; skippedReason?: string };
    const r2 = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Osmat · 项目讨论',
          body: '第二轮跟进回复已完成',
          type: 'reply',
          sessionId: 'sess_rapid',
          runId: 'run_2',
        }),
      })
    ).json()) as { ok: boolean; sent: number; skippedReason?: string };
    expect(r1.ok).toBe(true);
    expect(r1.sent).toBe(1);
    expect(r2.ok).toBe(true);
    expect(r2.sent).toBe(1);
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]!.message.data.sessionId).toBe('sess_rapid');
    expect(sentPayloads[1]!.message.data.sessionId).toBe('sess_rapid');
    expect(sentPayloads[0]!.message.data.turn_id).toBe('run_1');
    expect(sentPayloads[1]!.message.data.turn_id).toBe('run_2');
    expect(sentPayloads[0]!.message.data.event_id).toBeTruthy();
    expect(sentPayloads[1]!.message.data.event_id).toBeTruthy();
    expect(sentPayloads[0]!.message.data.event_id).not.toBe(sentPayloads[1]!.message.data.event_id);

    // Identical retry within 15s is still deduplicated
    const r2Dup = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Osmat · 项目讨论',
          body: '第二轮跟进回复已完成',
          type: 'reply',
          sessionId: 'sess_rapid',
          runId: 'run_2',
        }),
      })
    ).json()) as { ok: boolean; sent: number; skippedReason?: string };
    expect(r2Dup.ok).toBe(true);
    expect(r2Dup.sent).toBe(0);
    expect(r2Dup.skippedReason).toBe('deduplicated');

    // S3: Android presence report is rejected and never mutes pushes
    const androidPresence = (await (
      await fetch(`${url}/v1/desktop/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: true, clientId: 'phone-1', platform: 'android', focused: true, visible: true }),
      })
    ).json()) as { ok: boolean; accepted: boolean };
    expect(androidPresence.accepted).toBe(false);

    // Focused non-Android desktop client activates suppression fallback when native telemetry is unknown
    const desktopActive = (await (
      await fetch(`${url}/v1/desktop/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: true, clientId: 'linux-desktop-1', platform: 'desktop-web', focused: true, visible: true }),
      })
    ).json()) as { ok: boolean; accepted: boolean; activityState: string };
    expect(desktopActive.accepted).toBe(true);
    expect(desktopActive.activityState).toBe('active');

    const presenceOn = (await (await fetch(`${url}/v1/desktop/presence`)).json()) as {
      activityState: string;
      shouldSuppressMobilePush: boolean;
    };
    expect(presenceOn.activityState).toBe('active');
    expect(presenceOn.shouldSuppressMobilePush).toBe(true);

    const mutedSend = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Osmat · 静默测试',
          body: '桌面活跃时应静默',
          type: 'reply',
          sessionId: 'sess_mute',
          runId: 'run_mute_1',
          suppressWhenPcActive: true,
        }),
      })
    ).json()) as { ok: boolean; sent: number; suppressedByPcActive?: boolean; skippedReason?: string };
    expect(mutedSend.ok).toBe(true);
    expect(mutedSend.sent).toBe(0);
    expect(mutedSend.suppressedByPcActive).toBe(true);
    expect(mutedSend.skippedReason).toBe('pc_active');

    // Toggling smartPcActiveMute off persists to server settings and disables presence mute
    const settingsOff = (await (
      await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ smartPcActiveMute: false }),
      })
    ).json()) as { ok: boolean; settings: { smartPcActiveMute: boolean } };
    expect(settingsOff.ok).toBe(true);
    expect(settingsOff.settings.smartPcActiveMute).toBe(false);

    const presenceMutedOff = (await (await fetch(`${url}/v1/desktop/presence`)).json()) as {
      activityState: string;
      shouldSuppressMobilePush: boolean;
    };
    expect(presenceMutedOff.activityState).toBe('active');
    expect(presenceMutedOff.shouldSuppressMobilePush).toBe(false);

    // Blurring desktop UI clears desktop-active suppression immediately
    await fetch(`${url}/v1/desktop/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false, clientId: 'linux-desktop-1', platform: 'desktop-web', focused: false, visible: false }),
    });
    const afterBlurSend = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Osmat · 静默测试',
          body: '离开桌面后恢复推送',
          type: 'reply',
          sessionId: 'sess_mute',
          runId: 'run_mute_2',
          suppressWhenPcActive: true,
        }),
      })
    ).json()) as { ok: boolean; sent: number; suppressedByPcActive?: boolean };
    expect(afterBlurSend.ok).toBe(true);
    expect(afterBlurSend.sent).toBe(1);
    expect(afterBlurSend.suppressedByPcActive).toBeUndefined();
  });

  it('honors smartPcActiveMute on/off and passes distinct runIds across rapid /v1/runs/stream completions', async () => {
    const dataDir = makeTemp('osmat-fcm-run-data-');
    const wsDir = makeTemp('osmat-fcm-run-ws-');
    const secDir = makeTemp('osmat-fcm-run-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-run-proj', 'key-id-run');

    const sentPayloads: Array<{ message: { data: Record<string, string> } }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.run-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-run-proj/messages:send') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { message: { data: Record<string, string> } });
        return new Response(JSON.stringify({ name: `projects/osmat-run-proj/messages/m-${sentPayloads.length}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    let runSeq = 0;
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      fcmServiceAccountPath: saPath,
      winDriverBin: join(secDir, 'no-win-driver-for-test.exe'),
      fetchImpl: mockFetch,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride: async (req) => {
        runSeq += 1;
        const text = `第 ${runSeq} 次服务端回复结果`;
        req.onEvent?.({ type: 'text_delta', delta: text });
        return {
          ok: true,
          protocolUsed: 'openai-chat-completions',
          stopReason: 'end_turn',
          thinking: '',
          text,
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'openai',
          ttftMs: 2,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-run-1234567890' }),
    });
    const created = (await (
      await fetch(`${url}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '本地会话' }),
      })
    ).json()) as { session: { sessionId: string } };
    const sessionId = created.session.sessionId;

    const triggerRun = async (prompt: string): Promise<void> => {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, prompt, modelId: 'openai/gpt-4o', disableApprovals: true }),
      });
      await res.text();
      await new Promise((r) => setTimeout(r, 40));
    };

    // 1. Desktop active + smartPcActiveMute=true (default) -> suppresses server reply push
    await fetch(`${url}/v1/desktop/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true, clientId: 'desktop-1', platform: 'desktop-web', focused: true, visible: true }),
    });
    await triggerRun('第一轮提问');
    expect(sentPayloads).toHaveLength(0);

    // 2. Disable smartPcActiveMute -> two rapid runs in same session within 15s both deliver with sessionId
    await fetch(`${url}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ smartPcActiveMute: false }),
    });
    await triggerRun('第二轮提问');
    await triggerRun('第三轮提问');
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]!.message.data).toMatchObject({
      type: 'reply',
      sessionId,
      channelId: OSMAT_FCM_CHANNEL_ID,
      body: '第 2 次服务端回复结果',
    });
    expect(sentPayloads[1]!.message.data).toMatchObject({
      type: 'reply',
      sessionId,
      channelId: OSMAT_FCM_CHANNEL_ID,
      body: '第 3 次服务端回复结果',
    });
    expect(sentPayloads[0]!.message.data.turn_id).toBeTruthy();
    expect(sentPayloads[1]!.message.data.turn_id).toBeTruthy();
    expect(sentPayloads[0]!.message.data.turn_id).not.toBe(sentPayloads[1]!.message.data.turn_id);
    expect(sentPayloads[0]!.message.data.event_id).toBeTruthy();
    expect(sentPayloads[1]!.message.data.event_id).toBeTruthy();
    expect(sentPayloads[0]!.message.data.event_id).not.toBe(sentPayloads[1]!.message.data.event_id);
  });

  it('emits dual approval_id/approvalId + event_id + turn_id, and dispatches cancel_approval on resolution and abort even when PC is active', async () => {
    const dataDir = makeTemp('osmat-fcm-appr-data-');
    const wsDir = makeTemp('osmat-fcm-appr-ws-');
    const secDir = makeTemp('osmat-fcm-appr-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-appr-proj', 'key-id-appr');
    const sentPayloads: Array<{ message: { data: Record<string, string> } }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.appr-tok', expires_in: 3600 }), { status: 200 });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-appr-proj/messages:send') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { message: { data: Record<string, string> } });
        return new Response(JSON.stringify({ name: `projects/osmat-appr-proj/messages/a-${sentPayloads.length}` }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      fcmServiceAccountPath: saPath,
      winDriverBin: join(secDir, 'no-win-driver-for-test.exe'),
      fetchImpl: mockFetch,
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-appr-1234567890' }),
    });
    await fetch(`${url}/v1/desktop/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true, clientId: 'desktop-appr', platform: 'desktop-web', focused: true, visible: true }),
    });

    // 1. Concurrent approvals emit approval_id + approvalId + unique event_id + turn_id
    for (const [approvalId, runId] of [['appr-101', 'run-101'], ['appr-102', 'run-102']] as const) {
      const r = await srv.fcmPush.sendNotification({
        title: '等待确认：exec_shell',
        body: `Approval ${approvalId}`,
        type: 'approval',
        sessionId: 'sess_appr',
        runId,
        approvalId,
      });
      expect(r.ok).toBe(true);
    }
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]!.message.data).toMatchObject({
      type: 'approval',
      sessionId: 'sess_appr',
      approvalId: 'appr-101',
      approval_id: 'appr-101',
      turn_id: 'run-101',
    });
    expect(sentPayloads[1]!.message.data).toMatchObject({
      type: 'approval',
      sessionId: 'sess_appr',
      approvalId: 'appr-102',
      approval_id: 'appr-102',
      turn_id: 'run-102',
    });
    expect(sentPayloads[0]!.message.data.event_id).not.toBe(sentPayloads[1]!.message.data.event_id);

    // 2. cancel_approval requires approvalId, allows empty body, and bypasses suppressWhenPcActive
    const missingId = await srv.fcmPush.sendNotification({ type: 'cancel_approval', body: '' });
    expect(missingId.ok).toBe(false);
    expect(missingId.error).toBe('MISSING_APPROVAL_ID');
    const manualCancel = await srv.fcmPush.sendNotification({
      type: 'cancel_approval',
      body: '',
      approvalId: 'appr-101',
      sessionId: 'sess_appr',
      suppressWhenPcActive: true,
    });
    expect(manualCancel.ok).toBe(true);
    expect(sentPayloads[2]!.message.data).toMatchObject({
      type: 'cancel_approval',
      approval_id: 'appr-101',
      approvalId: 'appr-101',
      sessionId: 'sess_appr',
    });

    // 3. POST /v1/approvals/:id resolves live + hardware approvals and emits cancel_approval despite active PC
    const ctrl = srv.productStore.registerRun('run_live', 'sess_appr');
    srv.productStore.setPendingApproval('run_live', {
      approvalId: 'appr-live-1',
      toolCallId: 'tc_live_1',
      toolName: 'exec_shell',
      input: { command: 'ls' },
      code: 'POLICY',
      reason: 'Confirm',
      risk: 'high',
      createdAt: new Date().toISOString(),
      resolve: () => {},
    });
    const liveRes = await fetch(`${url}/v1/approvals/appr-live-1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(liveRes.status).toBe(200);
    const hwAppr = createHardwareApprovalRequest({
      runId: 'run_hw',
      action: 'pay_confirm',
      detail: 'CASHIER: confirm',
      risk: 'critical',
      signer: 'StrongBox_EC_P256',
      nonce: 'nonce-hw-1',
      createdAt: new Date().toISOString(),
    });
    srv.store.upsertApproval(hwAppr);
    const hwRes = await fetch(`${url}/v1/approvals/${encodeURIComponent(hwAppr.approvalId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: false }),
    });
    expect(hwRes.status).toBe(200);

    // 4. Aborting an active approval waiter also emits cancel_approval
    const fakeRes = { writableEnded: false, write: () => true, end: () => {}, on: () => {}, off: () => {} } as unknown as import('node:http').ServerResponse;
    const abortCtrl = srv.productStore.registerRun('run_abort', 'sess_appr');
    const sink = createDetachedRunEventSink({
      runId: 'run_abort',
      sessionId: 'sess_appr',
      res: fakeRes,
      store: srv.store,
      options: { productStore: srv.productStore, workspaceDir: wsDir, fcmPush: srv.fcmPush },
    });
    const waiter = sink.createApprovalWaiter(() => 1, abortCtrl.abortController.signal);
    const decisionPromise = waiter({ toolCallId: 'tc_abort', toolName: 'exec_shell', input: {}, code: 'POLICY', reason: 'wait', risk: 'high' });
    await new Promise((r) => setTimeout(r, 20));
    const abortedApprovalId = srv.productStore.getActiveRun('run_abort')!.pendingApproval!.approvalId;
    abortCtrl.abortController.abort();
    expect((await decisionPromise).approved).toBe(false);
    sink.cleanup();
    srv.productStore.finishRun('run_live', ctrl);
    srv.productStore.finishRun('run_abort', abortCtrl);
    await new Promise((r) => setTimeout(r, 40));

    const cancelIds = sentPayloads
      .filter((p) => p.message.data.type === 'cancel_approval')
      .map((p) => p.message.data.approval_id);
    expect(cancelIds).toContain('appr-live-1');
    expect(cancelIds).toContain(hwAppr.approvalId);
    expect(cancelIds).toContain(abortedApprovalId);
  });
});

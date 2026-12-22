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
import {
  OSMAT_FCM_CHANNEL_ID,
  buildSignedGoogleJwtAssertion,
  createOsmatServer,
  type OsmatServerHandle,
} from '../src/index.js';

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

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const saPath = join(secDir, 'fcm-service-account.json');
    writeFileSync(
      saPath,
      JSON.stringify({
        type: 'service_account',
        project_id: 'osmat-demo-proj',
        private_key_id: 'key-id-999',
        private_key: privateKey,
        client_email: 'firebase-adminsdk@osmat-demo-proj.iam.gserviceaccount.com',
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );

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

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const saPath = join(secDir, 'fcm-service-account.json');
    writeFileSync(
      saPath,
      JSON.stringify({
        type: 'service_account',
        project_id: 'osmat-demo-proj',
        private_key_id: 'key-id-r2',
        private_key: privateKey,
        client_email: 'firebase-adminsdk@osmat-demo-proj.iam.gserviceaccount.com',
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );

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

    // 1. OAuth recovers from transient UND_ERR_SOCKET on retry; FCM 401 evicts cached token
    const send1 = (await (
      await fetch(`${url}/v1/notifications/fcm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'T1', body: 'B1' }),
      })
    ).json()) as { ok: boolean; error?: string };
    expect(send1.ok).toBe(false);
    expect(send1.error).toBe('HTTP 401');
    expect(oauthCalls).toBe(2);

    // 2. Next push re-exchanges OAuth token (evicted after 401) and succeeds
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

  it('includes normalized deep-link runnerId/sessionId/url metadata and rejects cross-origin push urls', async () => {
    const dataDir = makeTemp('osmat-fcm-dl-data-');
    const wsDir = makeTemp('osmat-fcm-dl-ws-');
    const secDir = makeTemp('osmat-fcm-dl-sec-');

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const saPath = join(secDir, 'fcm-service-account.json');
    writeFileSync(
      saPath,
      JSON.stringify({
        type: 'service_account',
        project_id: 'osmat-demo-proj',
        private_key_id: 'key-id-dl',
        private_key: privateKey,
        client_email: 'firebase-adminsdk@osmat-demo-proj.iam.gserviceaccount.com',
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );

    const sentData: Array<Record<string, string>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.dl-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { message?: { data?: Record<string, string> } };
      if (body.message?.data) sentData.push(body.message.data);
      return new Response(JSON.stringify({ name: 'projects/osmat-demo-proj/messages/dl-1' }), { status: 200 });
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
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-dl-1234567890' }),
    });

    // 1. Synthesizes /?runner=...&session=... when runnerId + sessionId are provided without url
    const res1 = await fetch(`${url}/v1/notifications/fcm/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Approval needed',
        body: 'Confirm command',
        runnerId: 'runner-alpha-1',
        sessionId: 'sess-alpha-001',
      }),
    });
    expect(res1.status).toBe(200);
    expect(sentData[0]?.runnerId).toBe('runner-alpha-1');
    expect(sentData[0]?.sessionId).toBe('sess-alpha-001');
    expect(sentData[0]?.url).toBe('/?runner=runner-alpha-1&session=sess-alpha-001');

    // 2. Rejects cross-origin url and falls back to synthesized relative deep link
    const res2 = await fetch(`${url}/v1/notifications/fcm/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Reply ready',
        body: 'Done',
        runnerId: 'runner-alpha-1',
        sessionId: 'sess-alpha-002',
        url: 'https://evil.example/phish',
      }),
    });
    expect(res2.status).toBe(200);
    expect(sentData[1]?.url).toBe('/?runner=runner-alpha-1&session=sess-alpha-002');
  });
});

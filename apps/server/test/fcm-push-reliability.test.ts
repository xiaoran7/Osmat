/**
 * Osmat — FCM Push Reliability Regression Suite (`fcm-push-reliability.test.ts`).
 * Covers:
 * 1. Device-scoped deduplication for sequential and concurrent targeted pushes (including cancel_approval)
 * 2. Preserved broadcast deduplication when deviceId is omitted
 * 3. Single-device and multi-device HTTP 401 token eviction, one-shot OAuth2 refresh, and retry
 * 4. Persistent HTTP 401 fail-fast without retry loops and failed OAuth2 refresh after HTTP 401
 * 5. Retain registrations on project/proxy failures and prune invalid device tokens
 * Author: Tanner
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FcmPushService } from '../src/fcm-push.js';

describe('FcmPushService delivery reliability', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function writeMockServiceAccount(secDir: string, projectId = 'osmat-rel-proj'): string {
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
        private_key_id: 'rel-key-1',
        private_key: privateKey,
        client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );
    return saPath;
  }

  it('keeps registered devices across a restart after project and proxy 404s', async () => {
    const dataDir = makeTemp('osmat-fcm-404-');
    const serviceAccountPath = writeMockServiceAccount(dataDir);
    const errors = [
      JSON.stringify({ error: { status: 'NOT_FOUND', message: 'Project not found' } }),
      '<html>Route not found: UNREGISTERED</html>',
    ];
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith('/token')) return Response.json({ access_token: 'test' });
      const error = errors.shift();
      return error ? new Response(error, { status: 404 }) : Response.json({ name: 'sent' });
    };
    const options = { dataDir, serviceAccountPath, fetchImpl };
    const svc = new FcmPushService(options);
    svc.registerDevice({ token: 'a'.repeat(32) });
    svc.registerDevice({ token: 'b'.repeat(32) });
    const payload = { body: 'Reminder' };
    expect(await svc.sendNotification(payload)).toMatchObject({ ok: false, failed: 2, pruned: 0 });
    expect(svc.getPublicStatus().deviceCount).toBe(2);
    expect(await new FcmPushService(options).sendNotification(payload)).toMatchObject({ sent: 2, failed: 0 });
  });

  it('prunes only the device with an explicitly invalid registration token on HTTP 400', async () => {
    const serviceAccountPath = writeMockServiceAccount(makeTemp('osmat-fcm-400-'));
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/token')) return Response.json({ access_token: 'test' });
      const message = JSON.parse(String(init?.body)).message.token === 'a'.repeat(32)
        ? 'The registration token is not a valid FCM registration token'
        : 'Provide either a topic or a registration token';
      return Response.json({ error: { message } }, { status: 400 });
    };
    const svc = new FcmPushService({ serviceAccountPath, fetchImpl });
    svc.registerDevice({ token: 'a'.repeat(32) });
    const keep = svc.registerDevice({ token: 'b'.repeat(32) }).device!;
    expect(await svc.sendNotification({ body: 'Reminder' })).toMatchObject({ failed: 2, pruned: 1 });
    expect(svc.getPublicStatus().devices).toEqual([keep]);
  });

  it('delivers sequential targeted pushes to distinct devices while deduplicating repeats to the same device or broadcast', async () => {
    const secDir = makeTemp('osmat-fcm-dedup-seq-');
    const saPath = writeMockServiceAccount(secDir);
    const deliveredTokens: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.seq-tok', expires_in: 3600 }), { status: 200 });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { message?: { token?: string } };
      deliveredTokens.push(parsed.message?.token ?? '');
      return new Response(JSON.stringify({ name: `projects/osmat-rel-proj/messages/m-${deliveredTokens.length}` }), { status: 200 });
    };

    const svc = new FcmPushService({ serviceAccountPath: saPath, fetchImpl: mockFetch });
    const devA = svc.registerDevice({ token: 'device-a-fcm-token-abcdefghijklmnopqrstuvwxyz', deviceName: 'Phone A' }).device!;
    const devB = svc.registerDevice({ token: 'device-b-fcm-token-abcdefghijklmnopqrstuvwxyz', deviceName: 'Phone B' }).device!;

    const basePayload = {
      title: 'Osmat 审批',
      body: '请确认执行命令',
      type: 'approval' as const,
      sessionId: 'sess_1',
      runId: 'run_1',
      approvalId: 'appr_1',
    };

    const resA1 = await svc.sendNotification({ ...basePayload, deviceId: devA.id });
    const resB1 = await svc.sendNotification({ ...basePayload, deviceId: devB.id });
    const resA2 = await svc.sendNotification({ ...basePayload, deviceId: ` ${devA.id} ` });

    expect(resA1.ok).toBe(true);
    expect(resA1.sent).toBe(1);
    expect(resB1.ok).toBe(true);
    expect(resB1.sent).toBe(1);
    expect(resA2.ok).toBe(true);
    expect(resA2.sent).toBe(0);
    expect(resA2.skippedReason).toBe('deduplicated');
    expect(deliveredTokens).toEqual([
      'device-a-fcm-token-abcdefghijklmnopqrstuvwxyz',
      'device-b-fcm-token-abcdefghijklmnopqrstuvwxyz',
    ]);

    // cancel_approval is also scoped by deviceId
    const cancelA = await svc.sendNotification({ type: 'cancel_approval', approvalId: 'appr_1', deviceId: devA.id });
    const cancelB = await svc.sendNotification({ type: 'cancel_approval', approvalId: 'appr_1', deviceId: devB.id });
    const cancelB2 = await svc.sendNotification({ type: 'cancel_approval', approvalId: 'appr_1', deviceId: devB.id });
    expect(cancelA.sent).toBe(1);
    expect(cancelB.sent).toBe(1);
    expect(cancelB2.skippedReason).toBe('deduplicated');

    // Broadcast deduplication (empty deviceId) stays unchanged
    const bc1 = await svc.sendNotification({ title: 'Broadcast', body: 'Hello all', type: 'alert' });
    const bc2 = await svc.sendNotification({ title: 'Broadcast', body: 'Hello all', type: 'alert' });
    expect(bc1.sent).toBe(2);
    expect(bc2.sent).toBe(0);
    expect(bc2.skippedReason).toBe('deduplicated');
  });

  it('delivers concurrent targeted pushes to distinct devices independently while coalescing concurrent duplicates to the same device', async () => {
    const secDir = makeTemp('osmat-fcm-dedup-conc-');
    const saPath = writeMockServiceAccount(secDir);
    const deliveredTokens: string[] = [];
    let releaseFcm!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFcm = resolve;
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.conc-tok', expires_in: 3600 }), { status: 200 });
      }
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { message?: { token?: string } };
      deliveredTokens.push(parsed.message?.token ?? '');
      await gate;
      return new Response(JSON.stringify({ name: 'projects/osmat-rel-proj/messages/m-conc' }), { status: 200 });
    };

    const svc = new FcmPushService({ serviceAccountPath: saPath, fetchImpl: mockFetch });
    const devA = svc.registerDevice({ token: 'conc-device-a-token-12345678901234567890' }).device!;
    const devB = svc.registerDevice({ token: 'conc-device-b-token-12345678901234567890' }).device!;

    const payload = { title: 'Reply', body: 'Done', type: 'reply' as const, sessionId: 's_c', runId: 'r_c' };
    const pA1 = svc.sendNotification({ ...payload, deviceId: devA.id });
    const pA2 = svc.sendNotification({ ...payload, deviceId: devA.id });
    const pB1 = svc.sendNotification({ ...payload, deviceId: devB.id });

    // Wait a tick for in-flight FCM calls to start, then release
    await new Promise((r) => setTimeout(r, 20));
    releaseFcm();

    const [rA1, rA2, rB1] = await Promise.all([pA1, pA2, pB1]);
    expect(rA1.ok).toBe(true);
    expect(rA1.sent).toBe(1);
    expect(rA2).toEqual(rA1);
    expect(rB1.ok).toBe(true);
    expect(rB1.sent).toBe(1);
    expect(deliveredTokens.sort()).toEqual([
      'conc-device-a-token-12345678901234567890',
      'conc-device-b-token-12345678901234567890',
    ]);
  });

  it('recovers single-device and multi-device batches from HTTP 401 with one OAuth2 refresh', async () => {
    const secDir = makeTemp('osmat-fcm-401-ok-');
    const saPath = writeMockServiceAccount(secDir);
    let oauthCalls = 0;
    const fcmAttempts: Array<{ auth: string; token: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1;
        return new Response(JSON.stringify({ access_token: `ya29.tok-${oauthCalls}`, expires_in: 3600 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization') ?? '';
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { message?: { token?: string } };
      fcmAttempts.push({ auth, token: parsed.message?.token ?? '' });
      if (auth === 'Bearer ya29.tok-1') {
        return new Response('Unauthorized', { status: 401 });
      }
      return new Response(JSON.stringify({ name: 'projects/osmat-rel-proj/messages/m-ok' }), { status: 200 });
    };

    const svc = new FcmPushService({ serviceAccountPath: saPath, fetchImpl: mockFetch });
    const devA = svc.registerDevice({ token: 'multi-401-device-a-token-1234567890123456' }).device!;
    svc.registerDevice({ token: 'multi-401-device-b-token-1234567890123456' });

    // Multi-device batch: devA hits 401 with tok-1, refreshes once to tok-2, retries devA, then sends devB with tok-2
    const res = await svc.sendNotification({ title: 'Batch', body: 'Wake both devices', type: 'alert' });
    expect(res.ok).toBe(true);
    expect(res.sent).toBe(2);
    expect(res.failed).toBe(0);
    expect(oauthCalls).toBe(2);
    expect(fcmAttempts).toEqual([
      { auth: 'Bearer ya29.tok-1', token: 'multi-401-device-a-token-1234567890123456' },
      { auth: 'Bearer ya29.tok-2', token: 'multi-401-device-a-token-1234567890123456' },
      { auth: 'Bearer ya29.tok-2', token: 'multi-401-device-b-token-1234567890123456' },
    ]);

    // Subsequent single-device send reuses cached tok-2
    const res2 = await svc.sendNotification({ title: 'Follow-up', body: 'Reuse fresh token', type: 'alert', deviceId: devA.id });
    expect(res2.ok).toBe(true);
    expect(res2.sent).toBe(1);
    expect(oauthCalls).toBe(2);
  });

  it('fails fast on persistent HTTP 401 after one refresh without retry loops or extra device posts', async () => {
    const secDir = makeTemp('osmat-fcm-401-persist-');
    const saPath = writeMockServiceAccount(secDir);
    let oauthCalls = 0;
    let fcmCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1;
        return new Response(JSON.stringify({ access_token: `ya29.bad-${oauthCalls}`, expires_in: 3600 }), { status: 200 });
      }
      fcmCalls += 1;
      return new Response('Unauthorized', { status: 401 });
    };

    const svc = new FcmPushService({ serviceAccountPath: saPath, fetchImpl: mockFetch });
    svc.registerDevice({ token: 'persist-401-device-a-token-12345678901234' });
    svc.registerDevice({ token: 'persist-401-device-b-token-12345678901234' });
    svc.registerDevice({ token: 'persist-401-device-c-token-12345678901234' });

    const res = await svc.sendNotification({ title: 'Persist401', body: 'Should fail fast', type: 'alert' });
    expect(res.ok).toBe(false);
    expect(res.sent).toBe(0);
    expect(res.failed).toBe(3);
    expect(res.error).toBe('HTTP 401');
    // 1 initial token + 1 refresh after 401; 1 initial FCM post + 1 retry post (no posts for dev B/C)
    expect(oauthCalls).toBe(2);
    expect(fcmCalls).toBe(2);
  });

  it('stops the batch cleanly and counts remaining devices as failed when OAuth2 refresh after HTTP 401 fails', async () => {
    const secDir = makeTemp('osmat-fcm-401-refresh-err-');
    const saPath = writeMockServiceAccount(secDir);
    let oauthCalls = 0;
    let fcmCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1;
        if (oauthCalls === 1) {
          return new Response(JSON.stringify({ access_token: 'ya29.expired-1', expires_in: 3600 }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token revoked' }), { status: 400 });
      }
      fcmCalls += 1;
      return new Response('Unauthorized', { status: 401 });
    };

    const svc = new FcmPushService({ serviceAccountPath: saPath, fetchImpl: mockFetch });
    svc.registerDevice({ token: 'refresh-err-device-a-token-12345678901234' });
    svc.registerDevice({ token: 'refresh-err-device-b-token-12345678901234' });

    const res = await svc.sendNotification({ title: 'RefreshFail', body: 'OAuth down', type: 'alert' });
    expect(res.ok).toBe(false);
    expect(res.sent).toBe(0);
    expect(res.failed).toBe(2);
    expect(res.error).toContain('Token revoked');
    expect(oauthCalls).toBe(2);
    expect(fcmCalls).toBe(1);
  });
});

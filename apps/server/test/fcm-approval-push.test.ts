/**
 * Osmat — Server-Hub Remote Approval Cancel FCM Push Deduplication Regression Suite (`fcm-approval-push.test.ts`).
 * Covers:
 * 1. Silent `type="cancel_approval"` with `sessionId` and `turnId` bypasses `pc_active` suppression and emits
 *    `approval_id`, `approvalId`, `sessionId`, `turn_id`, `event_id`, and `channelId="osmat_alerts_v3"`.
 * 2. Exact duplicate and legacy turn-less retry `cancel_approval` deduplicate cleanly.
 * 3. Reusing the same `approvalId` across different `turnId` or `sessionId` values within the dedup window
 *    does NOT suppress legitimate `cancel_approval` pushes.
 * Author: Tanner
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OSMAT_FCM_CHANNEL_ID, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

describe('Osmat server-hub FCM cancel_approval deduplication & turn scoping', () => {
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

  function writeMockServiceAccount(secDir: string, projectId: string): string {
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
        private_key_id: 'ephemeral-test-key',
        private_key: privateKey,
        client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );
    return saPath;
  }

  async function startMockFcmServer(projectId = 'osmat-ap-proj') {
    const dataDir = makeTemp('osmat-fcm-ap-data-');
    const wsDir = makeTemp('osmat-fcm-ap-ws-');
    const secDir = makeTemp('osmat-fcm-ap-sec-');
    const saPath = writeMockServiceAccount(secDir, projectId);
    const sentPayloads: Array<{ message: { token: string; data: Record<string, string>; android: { priority: string } } }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.ap-test-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`) {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ name: `projects/${projectId}/messages/ap-${sentPayloads.length}` }), {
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
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-approval-1234567890' }),
    });

    return { srv, url, sentPayloads };
  }

  it('bypasses pc_active suppression for cancel_approval with sessionId/turnId and scopes dedup by session and turn', async () => {
    const { url, sentPayloads } = await startMockFcmServer();

    await fetch(`${url}/v1/desktop/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active: true,
        clientId: 'desktop-ap-test',
        platform: 'desktop-web',
        focused: true,
        visible: true,
      }),
    });

    const cancel = async (body: Record<string, unknown>) => {
      const res = await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'cancel_approval', approvalId: 'ap-reused', suppressWhenPcActive: true, ...body }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { ok: boolean; sent: number; skippedReason?: string };
    };

    // 1. First cancel_approval delivers even while PC is active
    const r1 = await cancel({ sessionId: 'ah:pc::s1', turnId: 'turn-1' });
    expect(r1.ok).toBe(true);
    expect(r1.sent).toBe(1);
    expect(sentPayloads[0]!.message.data).toMatchObject({
      type: 'cancel_approval',
      channelId: OSMAT_FCM_CHANNEL_ID,
      approvalId: 'ap-reused',
      approval_id: 'ap-reused',
      sessionId: 'ah:pc::s1',
      turn_id: 'turn-1',
    });

    // 2. Exact duplicate and legacy turn-less retry deduplicate cleanly
    const rDup = await cancel({ sessionId: 'ah:pc::s1', turnId: 'turn-1' });
    expect(rDup.sent).toBe(0);
    expect(rDup.skippedReason).toBe('deduplicated');

    const rLegacy = await cancel({ sessionId: 'ah:pc::s1' });
    expect(rLegacy.sent).toBe(0);
    expect(rLegacy.skippedReason).toBe('deduplicated');

    // 3. Reusing approvalId in a new turn or different session is NOT suppressed
    const rTurn2 = await cancel({ sessionId: 'ah:pc::s1', turnId: 'turn-2' });
    expect(rTurn2.sent).toBe(1);

    const rSess2 = await cancel({ sessionId: 'ah:pc::s2', turnId: 'turn-2' });
    expect(rSess2.sent).toBe(1);

    expect(sentPayloads.map(({ message }) => [message.data.sessionId, message.data.turn_id])).toEqual([
      ['ah:pc::s1', 'turn-1'],
      ['ah:pc::s1', 'turn-2'],
      ['ah:pc::s2', 'turn-2'],
    ]);
  });
});

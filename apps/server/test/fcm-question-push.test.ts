/**
 * Osmat — Server-Hub Remote Question & Cancel-Question FCM Push Regression Suite (`fcm-question-push.test.ts`).
 * Covers:
 * 1. `POST /v1/notifications/fcm/send` with `type="question"`, `questionId`, and `turnId` emits
 *    `type="question"`, `question_id`, `questionId`, `turn_id`, `event_id="osmat:question:<id>"`, `channelId="osmat_alerts_v3"`.
 * 2. Silent `type="cancel_question"` requires non-empty `questionId`, allows empty `body`, emits
 *    `question_id`, `questionId`, `turn_id`, `event_id="osmat:cancel_question:<id>"`, and bypasses `pc_active` suppression.
 * 3. `type="question"` still honors `suppressWhenPcActive` when desktop is active.
 * 4. Distinct `questionId` values in the same session do not collide in server-side dedup, while duplicate
 *    `cancel_question` dispatches for the same `questionId` deduplicate cleanly.
 * Author: Tanner
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OSMAT_FCM_CHANNEL_ID, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

describe('Osmat server-hub FCM question & cancel_question push contract', () => {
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

  async function startMockFcmServer(projectId = 'osmat-q-proj') {
    const dataDir = makeTemp('osmat-fcm-q-data-');
    const wsDir = makeTemp('osmat-fcm-q-ws-');
    const secDir = makeTemp('osmat-fcm-q-sec-');
    const saPath = writeMockServiceAccount(secDir, projectId);
    const sentPayloads: Array<{ message: { token: string; data: Record<string, string>; android: { priority: string } } }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.q-test-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`) {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ name: `projects/${projectId}/messages/q-${sentPayloads.length}` }), {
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
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-question-1234567890' }),
    });

    return { srv, url, sentPayloads };
  }

  it('forwards type="question", question_id/questionId, turn_id, and deterministic event_id via /v1/notifications/fcm/send', async () => {
    const { url, sentPayloads } = await startMockFcmServer();

    const res = await fetch(`${url}/v1/notifications/fcm/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '等待回答 · 部署确认',
        body: '是否继续发布到生产环境？',
        type: 'question',
        sessionId: 'ah:pc-win-1::hub-sess-42',
        questionId: 'q-deploy-101',
        turnId: 'turn-77',
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; sent: number };
    expect(json.ok).toBe(true);
    expect(json.sent).toBe(1);
    expect(sentPayloads).toHaveLength(1);

    const data = sentPayloads[0]!.message.data;
    expect(data).toMatchObject({
      type: 'question',
      title: '等待回答 · 部署确认',
      body: '是否继续发布到生产环境？',
      channelId: OSMAT_FCM_CHANNEL_ID,
      sessionId: 'ah:pc-win-1::hub-sess-42',
      questionId: 'q-deploy-101',
      question_id: 'q-deploy-101',
      turn_id: 'turn-77',
      event_id: 'osmat:question:q-deploy-101',
    });
    expect(sentPayloads[0]!.message.android.priority).toBe('HIGH');
  });

  it('accepts silent cancel_question without body, validates missing questionId, and bypasses pc_active suppression while question still respects it', async () => {
    const { url, sentPayloads } = await startMockFcmServer();

    // Mark desktop as actively in use
    await fetch(`${url}/v1/desktop/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active: true,
        clientId: 'desktop-q-test',
        platform: 'desktop-web',
        focused: true,
        visible: true,
      }),
    });

    // 1. question with suppressWhenPcActive=true is suppressed when PC is active
    const suppressedRes = await fetch(`${url}/v1/notifications/fcm/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '等待回答 · 确认',
        body: '请确认参数',
        type: 'question',
        sessionId: 'ah:pc-win-1::hub-sess-42',
        questionId: 'q-suppressed-1',
        suppressWhenPcActive: true,
      }),
    });
    expect(suppressedRes.status).toBe(200);
    const suppressedJson = (await suppressedRes.json()) as {
      ok: boolean;
      sent: number;
      suppressedByPcActive?: boolean;
      skippedReason?: string;
    };
    expect(suppressedJson.ok).toBe(true);
    expect(suppressedJson.sent).toBe(0);
    expect(suppressedJson.suppressedByPcActive).toBe(true);
    expect(suppressedJson.skippedReason).toBe('pc_active');
    expect(sentPayloads).toHaveLength(0);

    // 2. cancel_question without questionId returns HTTP 400 MISSING_QUESTION_ID
    const missingIdRes = await fetch(`${url}/v1/notifications/fcm/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'cancel_question',
        sessionId: 'ah:pc-win-1::hub-sess-42',
      }),
    });
    expect(missingIdRes.status).toBe(400);
    const missingIdJson = (await missingIdRes.json()) as { ok: boolean; error?: string };
    expect(missingIdJson.ok).toBe(false);
    expect(missingIdJson.error).toBe('MISSING_QUESTION_ID');

    // 3. Silent cancel_question (no body) with questionId succeeds and bypasses pc_active suppression
    const cancelRes = await fetch(`${url}/v1/notifications/fcm/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'cancel_question',
        sessionId: 'ah:pc-win-1::hub-sess-42',
        questionId: 'q-deploy-101',
        turnId: 'turn-77',
        suppressWhenPcActive: true,
      }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as { ok: boolean; sent: number };
    expect(cancelJson.ok).toBe(true);
    expect(cancelJson.sent).toBe(1);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.message.data).toEqual({
      type: 'cancel_question',
      channelId: OSMAT_FCM_CHANNEL_ID,
      questionId: 'q-deploy-101',
      question_id: 'q-deploy-101',
      event_id: 'osmat:cancel_question:q-deploy-101',
      sessionId: 'ah:pc-win-1::hub-sess-42',
      turn_id: 'turn-77',
    });

    // 4. Duplicate cancel_question for the same questionId deduplicates cleanly
    const dupCancelRes = await fetch(`${url}/v1/notifications/fcm/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'cancel_question',
        sessionId: 'ah:pc-win-1::hub-sess-42',
        questionId: 'q-deploy-101',
      }),
    });
    expect(dupCancelRes.status).toBe(200);
    const dupCancelJson = (await dupCancelRes.json()) as { ok: boolean; sent: number; skippedReason?: string };
    expect(dupCancelJson.ok).toBe(true);
    expect(dupCancelJson.sent).toBe(0);
    expect(dupCancelJson.skippedReason).toBe('deduplicated');
    expect(sentPayloads).toHaveLength(1);
  });

  it('keeps cancellation of a reused question ID distinct by session and turn', async () => {
    const { url, sentPayloads } = await startMockFcmServer();
    const cancel = async (sessionId: string, turnId: string) => {
      const res = await fetch(url + '/v1/notifications/fcm/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'cancel_question', questionId: 'q-reused', sessionId, turnId }),
      });
      expect(res.status).toBe(200);
      return (await res.json() as { sent: number }).sent;
    };
    expect(await cancel('ah:pc::s1', 'one')).toBe(1);
    expect(await cancel('ah:pc::s1', 'one')).toBe(0);
    expect(await cancel('ah:pc::s1', 'two')).toBe(1);
    expect(await cancel('ah:pc::s2', 'two')).toBe(1);
    expect(sentPayloads.map(({ message }) => message.data.turn_id)).toEqual(['one', 'two', 'two']);
  });

  it('distinguishes concurrent questions with different questionIds in the same session', async () => {
    const { url, sentPayloads } = await startMockFcmServer();

    for (const qid of ['q-concurrent-1', 'q-concurrent-2']) {
      const res = await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '等待回答 · 工作站',
          body: '请选择执行方案',
          type: 'question',
          sessionId: 'ah:pc-win-1::hub-sess-9',
          questionId: qid,
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; sent: number };
      expect(json.ok).toBe(true);
      expect(json.sent).toBe(1);
    }

    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]!.message.data.question_id).toBe('q-concurrent-1');
    expect(sentPayloads[1]!.message.data.question_id).toBe('q-concurrent-2');
    expect(sentPayloads[0]!.message.data.event_id).toBe('osmat:question:q-concurrent-1');
    expect(sentPayloads[1]!.message.data.event_id).toBe('osmat:question:q-concurrent-2');
  });
});

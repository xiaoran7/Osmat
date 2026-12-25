import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OSMAT_FCM_CHANNEL_ID,
  createOsmatServer,
  type OsmatServerHandle,
} from '../src/index.js';
import { dispatchRunOutcomeFcmPush } from '../src/product-run-stream.js';

describe('FCM canonical error push type', () => {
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
        private_key_id: 'err-key-1',
        private_key: privateKey,
        client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );
    return saPath;
  }

  it('emits type=error with deterministic event_id on osmat_alerts_v3 for run failures and /v1/notifications/fcm/send', async () => {
    const dataDir = makeTemp('osmat-fcm-err-data-');
    const wsDir = makeTemp('osmat-fcm-err-ws-');
    const secDir = makeTemp('osmat-fcm-err-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-err-proj');

    const sentPayloads: Array<{ message: { data: Record<string, string>; android?: { priority?: string } } }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.err-tok', expires_in: 3600 }), { status: 200 });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-err-proj/messages:send') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ name: `projects/osmat-err-proj/messages/e-${sentPayloads.length}` }), { status: 200 });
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

    const regRes = await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-error-1234567890' }),
    });
    expect(regRes.status).toBe(200);

    // 1. dispatchRunOutcomeFcmPush(kind: 'error') emits canonical type: 'error'
    dispatchRunOutcomeFcmPush(
      { productStore: srv.productStore, workspaceDir: wsDir, fcmPush: srv.fcmPush },
      {
        kind: 'error',
        aborted: false,
        sessionId: 'sess_err_1',
        sessionTitle: '构建任务',
        runId: 'run_err_1',
        errMsg: 'Upstream 502 Bad Gateway',
      },
    );
    const deadline = Date.now() + 2_000;
    while (sentPayloads.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.message.android?.priority).toBe('HIGH');
    expect(sentPayloads[0]!.message.data).toMatchObject({
      type: 'error',
      channelId: OSMAT_FCM_CHANNEL_ID,
      sessionId: 'sess_err_1',
      turn_id: 'run_err_1',
      event_id: 'osmat:error:sess_err_1:run_err_1',
      title: 'Osmat · 构建任务 执行异常',
      body: 'Upstream 502 Bad Gateway',
    });

    // 2. POST /v1/notifications/fcm/send accepts type: 'error' without coercing to 'alert'
    const sendRes = await fetch(`${url}/v1/notifications/fcm/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Osmat · 手动错误推送',
        body: 'Tool execution crashed',
        type: 'error',
        sessionId: 'sess_err_2',
        runId: 'run_err_2',
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as { ok: boolean; sent: number };
    expect(sendJson.ok).toBe(true);
    expect(sendJson.sent).toBe(1);

    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[1]!.message.data).toMatchObject({
      type: 'error',
      channelId: OSMAT_FCM_CHANNEL_ID,
      sessionId: 'sess_err_2',
      turn_id: 'run_err_2',
      event_id: 'osmat:error:sess_err_2:run_err_2',
      title: 'Osmat · 手动错误推送',
      body: 'Tool execution crashed',
    });
  });
});
